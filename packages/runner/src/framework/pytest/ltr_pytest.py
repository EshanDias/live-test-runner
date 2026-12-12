"""Live Test Runner -- pytest plugin.

Shipped inside the VS Code extension and loaded only by the extension's own
command line (``python -m pytest -p ltr_pytest ...`` with this file's folder
on PYTHONPATH). Nothing is installed into the project or its environment, and
a plain ``pytest`` in the user's terminal never sees this plugin.

What it does (every output goes to files in the extension's session folder):

* ``$LTR_PYTEST_EVENTS``: one JSON object per line while the run goes --
  ``file-start``, ``test-start``, ``test-end``, ``file-end`` (the file's result),
  ``config``, ``session-end``. The extension reads them live.
* ``--ltr-result=<file>``: the whole run's result (a RunResult) at the end.
* ``$LTR_PYTEST_LIST``: with ``--collect-only``, the collected test files.
* ``$LTR_PYTEST_DESELECT``: tests the user ignored for the session, as JSON
  ``[[test file, "Class::test[param]"], ...]``: deselected by exact name (a
  class or a parametrized function takes everything under it). pytest's own
  ``--deselect`` matches by prefix and would also drop ``test_ab`` for ``test_a``.
* ``$LTR_PYTEST_COVERAGE=<dir>``: measures coverage with the project's own
  coverage.py and its own settings, and writes it istanbul-shaped to
  ``<dir>/coverage-final.json`` (data files stay in ``<dir>``). Each test is
  measured in its own coverage context (its node id), written as the
  extension's trace records to ``<dir>/trace.jsonl``: which lines each test
  ran ("covering tests", precise reruns when a source file is saved), and
  each test file's own coverage to ``<dir>/coverage-per-test-file.json``
  (``{"maps": {file: maps}, "tests": {test file: {file: counters}}, "imports":
  {file: counters}}``: each file's maps once; ``imports`` = lines run
  outside any test: imports, collection, conftest). The extension keeps each
  test file's latest coverage and replaces it when the file runs again.

Result shapes mirror the runner's TypeScript types (FileRunResult,
TestCaseRunResult, ConsoleEntry). Logs: ``[LTR:<level>] message`` on stderr.

Keep it compatible with every pytest >= 7.0 and plain Python syntax (no
``match``), and never import anything from the project.
"""

import json
import operator
import os
import re
import sys
import time

import pytest

EVENTS_ENV = "LTR_PYTEST_EVENTS"
LIST_ENV = "LTR_PYTEST_LIST"
COVERAGE_ENV = "LTR_PYTEST_COVERAGE"
DESELECT_ENV = "LTR_PYTEST_DESELECT"

_PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))


def _dump(obj, fh, **kwargs):
    """``json.dump`` with the C encoder: ``json.dump`` encodes in pure Python
    (a quarter of a 600-file batch went to writing its JSON files)."""
    fh.write(json.dumps(obj, **kwargs))
_CWD = os.getcwd()

# One pytest session per process (inner sessions of pytester never load this
# plugin: it is named only with -p on our own command line).
_config = None
_events = None
_cov = None
_cov_error = None
_contexts = True  # per-test contexts (off when the project's coverage config sets its own dynamic_context)
_pending_logs = []  # (level, message) from before pytest_configure: output capture swallows them there
_nodes = {}  # nodeid -> {"file", "titles", "name", "line"}
_files = {}  # file -> _FileState
_tests = {}  # nodeid -> {"reports": {when: report}}
_collected_files = []
_collect_errors = []


class _FileState(object):
    def __init__(self, path):
        self.path = path
        self.started = False
        self.finished = False
        self.remaining = set()
        self.cases = []
        self.output = []
        self.failure = None
        self.started_at = None
        self.result = None


# -- output ---------------------------------------------------------------------


def _emit(**record):
    global _events
    target = os.environ.get(EVENTS_ENV)
    if not target:
        return
    try:
        if _events is None:
            _events = open(target, "a", encoding="utf-8")
        _events.write(json.dumps(record, default=str) + "\n")
        _events.flush()
    except Exception:  # never break the user's run over our bookkeeping
        pass


def _log(level, message):
    """A structured log line for the extension, past pytest's output capture."""
    if _config is None:
        _pending_logs.append((level, message))  # written in pytest_configure
        return
    line = "[LTR:%s] %s\n" % (level, message)
    capman = _config.pluginmanager.getplugin("capturemanager") if _config else None
    try:
        if capman is not None:
            with capman.global_and_fixture_disabled():
                sys.stderr.write(line)
                sys.stderr.flush()
        else:
            sys.stderr.write(line)
    except Exception:
        pass


# -- options and setup ------------------------------------------------------------


def pytest_addoption(parser):
    group = parser.getgroup("live-test-runner")
    group.addoption("--ltr-result", dest="ltr_result", default=None, help="(Live Test Runner) write the run's result here")


@pytest.hookimpl(tryfirst=True)
def pytest_load_initial_conftests(early_config, parser, args):
    # The moment pytest-cov starts measuring: conftest.py and package
    # __init__ imports count as covered.
    _start_coverage(early_config)


def pytest_configure(config):
    global _config
    _config = config
    _start_coverage(config)
    for level, message in _pending_logs:
        _log(level, message)
    del _pending_logs[:]
    _emit(
        ev="config",
        capture=_option(config, "capture"),
        rootdir=str(config.rootpath),
        inifile=str(config.inipath) if config.inipath else None,
        pytest=pytest.__version__,
        python=sys.version.split()[0],
        coverage=_cov is not None,
        coverageError=_cov_error,
    )
    if _option(config, "capture") == "no":
        _log("debug", "output capturing is off (-s / --capture=no): test output goes to the process output, not to each test")


def _option(config, name):
    try:
        return config.getoption(name)
    except Exception:
        return None


# -- coverage ------------------------------------------------------------------------


def _start_coverage(config):
    global _cov, _cov_error
    directory = os.environ.get(COVERAGE_ENV)
    if not directory or _cov is not None or _cov_error is not None:
        return
    try:
        import coverage
    except ImportError:
        _cov_error = "the coverage package is not installed in this Python environment"
        return
    try:
        os.makedirs(directory, exist_ok=True)
        # Data in memory: per-test contexts flush the data at every switch, and a
        # data file was opened and closed each time (a third of a 278-file batch).
        kwargs = {"data_file": None, "config_file": True}
        # pytest-cov's --cov=<src> (from the project's addopts) names what to
        # measure; our command line adds --no-cov, so pytest-cov itself is idle.
        sources = _cov_sources(config)
        if sources:
            kwargs["source"] = sources
        _cov = coverage.Coverage(**kwargs)
        _choose_core(_cov)
        _cov.start()
        _check_contexts(_cov)
        if _contexts:
            _flush_active_files_only(_cov)
    except Exception as err:  # a broken coverage config must not stop the tests
        _cov = None
        _cov_error = "coverage could not start: %s" % err


def _choose_core(cov):
    """A coverage core that records per-test contexts, unless the project picked one.

    coverage.py's ``sysmon`` core records no dynamic contexts before Python 3.14
    (it warns and puts every line in one context); it is chosen when the compiled
    tracer is missing (e.g. Windows wheels without it). Prefer ``ctrace``, else
    ``pytrace`` below 3.14. Only for this process: the project's settings and
    the user's own runs are untouched.
    """
    if os.environ.get("COVERAGE_CORE") or getattr(cov.config, "core", None):
        return
    try:
        import coverage.tracer  # noqa: F401  (the compiled CTracer)
        core = "ctrace"
    except ImportError:
        core = None if sys.version_info >= (3, 14) else "pytrace"
    if core is None:
        return
    try:
        cov.config.set_option("run:core", core)
    except Exception:  # coverage before the [run] core option: the environment variable it reads
        os.environ["COVERAGE_CORE"] = core


def _check_contexts(cov):
    global _contexts
    core = getattr(cov, "_core", None)
    if core is not None and getattr(core, "supports_dynamic_contexts", True) is False:
        _contexts = False
        _log("info", "covering tests are off for this run: coverage.py's %s core records no per-test contexts"
             % type(core).__name__)


def _cov_sources(config):
    ns = getattr(config, "known_args_namespace", None) or getattr(config, "option", None)
    values = getattr(ns, "cov_source", None) or []
    return [v for v in values if isinstance(v, str) and v]


def _finish_coverage():
    """Stops coverage and writes coverage-final.json; returns its path or None."""
    if _cov is None:
        return None
    directory = os.environ.get(COVERAGE_ENV)
    try:
        _cov.stop()
        _cov.save()
        try:
            report = _json_report_data(directory)
        except Exception as err:  # NoDataError: nothing under the project ran
            _log("debug", "no coverage data: %s" % err)
            return None
        out = os.path.join(directory, "coverage-final.json")
        with open(out, "w", encoding="utf-8") as fh:
            _dump(_istanbul(report), fh)
        if _contexts:
            _write_trace(os.path.join(directory, "trace.jsonl"))
            _write_per_test_file(report, os.path.join(directory, "coverage-per-test-file.json"))
        return out
    except Exception as err:
        _log("warn", "could not write coverage: %s" % err)
        return None


def _json_report_data(directory):
    """coverage.py's JSON report as data. Its ``json_report`` encodes it with
    the pure-Python ``json.dump`` (seconds on a large batch) only for us to read
    it back: the report module's ``json.dump`` is swapped for one that keeps the
    data, for this call only. Any other coverage.py: the file, as before."""
    try:
        from coverage import jsonreport
        real = jsonreport.json
        captured = []

        class _Keep(object):
            def __getattr__(self, name):
                return getattr(real, name)

            @staticmethod
            def dump(obj, fp, **kwargs):
                captured.append(obj)

        jsonreport.json = _Keep()
        try:
            _cov.json_report(outfile=os.devnull)
        finally:
            jsonreport.json = real
        if len(captured) == 1 and isinstance(captured[0], dict) and "files" in captured[0]:
            return captured[0]
    except ImportError:
        pass
    raw = os.path.join(directory, "coverage.json")
    _cov.json_report(outfile=raw)
    with open(raw, encoding="utf-8") as fh:
        return json.load(fh)


_has_lines = operator.itemgetter(1)  # (file, lines) -> lines: truthy when the file has new data


def _flush_active_files_only(cov):
    """Each per-test context switch flushes coverage's collected data, and
    coverage.py walks every file measured so far (copy, hash, clear), not only
    the ones the last test ran: the cost grows with the run (2,500 test files in
    one process: 250 s against 50 s for ``coverage run``). During the flush the
    collector sees only the files with new data, the same set objects; the
    tracers keep writing into the full dict. Data, contexts and output are the
    same."""
    collector = getattr(cov, "_collector", None)
    data = getattr(collector, "data", None)
    original = getattr(collector, "flush_data", None)
    if not isinstance(data, dict) or original is None:
        return

    def flush_data():
        full = collector.data
        try:
            collector.data = dict(filter(_has_lines, full.items()))
            return original()
        finally:
            collector.data = full

    collector.flush_data = flush_data


def _write_trace(target):
    """Per-test coverage contexts as the extension's trace records (traceRecords.ts):

    ``T`` {tf: test file, tn: full name, fh: {source: [lines]}} for each test,
    ``H`` {tf, hk: "file", fh} for lines run outside any test (imports, collection).
    Read straight from the coverage data — coverage's own JSON report with
    contexts is far too large (1.2 GB on httpx).
    """
    data = _cov.get_data()
    per_test = {}  # nodeid -> {source: [lines]}
    outside = {}
    for measured in data.measured_files():
        path = os.path.normpath(measured)
        if not _keep_coverage_file(path):
            continue
        try:
            by_line = data.contexts_by_lineno(measured)
        except Exception:
            continue
        for line, labels in by_line.items():
            for label in labels:
                bucket = per_test.setdefault(label, {}) if label else outside
                bucket.setdefault(path, []).append(line)
    unknown = [label for label in per_test if label not in _nodes]
    try:
        recorded = len(data.measured_contexts())
    except Exception:
        recorded = -1
    core = getattr(_cov, "_core", None)
    _log("debug", "covering tests: %d measured file(s), %d test context(s), %d recorded context(s), %d switch(es)%s, core %s%s" % (
        len(data.measured_files()), len(per_test) - len(unknown), recorded, _switches["ok"],
        (", switch error %s" % _switches["error"]) if _switches["error"] else "",
        type(core).__name__ if core is not None else "?",
        (", %d unknown label(s) e.g. %r" % (len(unknown), unknown[0])) if unknown else ""))
    with open(target, "w", encoding="utf-8") as fh:
        for nodeid, hits in per_test.items():
            node = _nodes.get(nodeid)
            if node is None:
                continue
            record = {"type": "T", "tf": node["file"], "tn": " ".join(node["titles"] + [node["name"]]), "fh": {f: sorted(set(ls)) for f, ls in hits.items()}}
            fh.write(json.dumps(record) + "\n")
        if outside:
            for test_file in sorted({n["file"] for n in _nodes.values()}):
                fh.write(json.dumps({"type": "H", "tf": test_file, "hk": "file", "fh": {f: sorted(set(ls)) for f, ls in outside.items()}}) + "\n")
                break  # coverage only: one record is enough


def _write_per_test_file(report, target):
    """Each test file's coverage on its own, from the per-test contexts.

    A test file's contexts are its tests' node ids (``<file>::...``); lines
    run outside any test (context "") go to ``imports``: module-level code
    runs once per process, so the extension credits it to every test file
    that imports the module. ``maps``: each file's istanbul maps (path ->
    statementMap, branchMap, fnMap); ``tests`` / ``imports``: path -> s, b, f.
    """
    started = time.time()
    try:
        data = _cov.get_data()
        prefixes = {}  # node id file part -> test file
        for label in data.measured_contexts():
            node = _nodes.get(label) if label else None
            if node is not None:
                prefixes[label.split("::", 1)[0]] = node["file"]
        measured = [m for m in data.measured_files() if _keep_coverage_file(os.path.normpath(m))]
        try:
            by_prefix, imports_hits = _hits_in_one_pass(data, measured)
            how = "one pass"
        except Exception as err:  # an unexpected data file: the query per test file
            _log("debug", "coverage per test file: one-pass read failed (%s), querying per test file" % err)
            by_prefix, imports_hits = _hits_per_query(data, measured, prefixes)
            how = "per query"
        prepared = _prepare_istanbul(report)
        # Each file's maps once ("maps"), then only counters per test file: every
        # test file's copy of the maps was most of a 278-file batch's JSON time.
        maps = {}

        def counters(cov):
            out = {}
            for path, fc in cov.items():
                if path not in maps:
                    maps[path] = {"statementMap": fc["statementMap"], "branchMap": fc["branchMap"], "fnMap": fc["fnMap"]}
                out[path] = {"s": fc["s"], "b": fc["b"], "f": fc["f"]}
            return out

        tests = {}
        for prefix, test_file in prefixes.items():
            tests[test_file] = counters(_istanbul_from(prepared, by_prefix.get(prefix, {})))
        imports = counters(_istanbul_from(prepared, imports_hits))
        with open(target, "w", encoding="utf-8") as fh:
            _dump({"maps": maps, "tests": tests, "imports": imports}, fh, separators=(",", ":"))
        _log("debug", "coverage per test file: %d test file(s), %d measured file(s) in %.1fs (%s)" % (len(tests), len(measured), time.time() - started, how))
    except Exception as err:  # the merged report still stands
        _log("warn", "could not write coverage per test file: %s" % err)


def _same_file(path):
    """One spelling per file, for matching paths from different places: coverage.py
    names files by their canonical path (Windows: long names, lower case), the
    report by the folder pytest started in (8.3 short names on GitHub's Windows runners)."""
    own = _SAME_FILE.get(path)
    if own is None:
        own = _SAME_FILE[path] = os.path.normcase(os.path.realpath(path))
    return own


_SAME_FILE = {}


def _add_hit(into, path, lines, arcs):
    if lines or arcs:
        own = into.setdefault(path, (set(), set()))
        own[0].update(lines)
        own[1].update(arcs)


def _hits_per_query(data, measured, prefixes):
    """{prefix: {source: (lines, arcs)}}, {source: (lines, arcs)} of the imports — one query per test file and source file (slow)."""
    has_arcs = data.has_arcs()

    def hits(pattern):
        data.set_query_contexts([pattern])
        out = {}
        for m in measured:
            _add_hit(out, _same_file(m), set(data.lines(m) or []), set(data.arcs(m) or []) if has_arcs else set())
        return out

    try:
        by_prefix = {prefix: hits("^" + re.escape(prefix) + "::") for prefix in prefixes}
        return by_prefix, hits("^$")
    finally:
        data.set_query_contexts(None)


def _hits_in_one_pass(data, measured):
    """The same as ``_hits_per_query``, read from the coverage data file in one pass.

    coverage.py's data file is SQLite (``file``, ``context``, ``line_bits``,
    ``arc`` tables, the same since coverage 5). Asking it once per test file
    and source file took most of a batch (15 s of 23 s for 50 test files).
    As in ``CoverageData.lines()``, a file measured with branches has the
    lines of its arcs.
    """
    import sqlite3
    from coverage.numbits import numbits_to_nums

    keep = {m: _same_file(m) for m in measured}
    has_arcs = data.has_arcs()
    by_prefix, imports = {}, {}

    def bucket(label):
        if not label:
            return imports
        if "::" not in label:
            return None
        return by_prefix.setdefault(label.split("::", 1)[0], {})

    name = data.data_filename()
    # In memory (data_file=None): a shared in-memory database, open while coverage holds it.
    con = sqlite3.connect(name, uri=True) if name.startswith("file:") else sqlite3.connect(name)
    try:
        if has_arcs:
            rows = con.execute(
                "select file.path, context.context, arc.fromno, arc.tono from arc"
                " join file on file.id = arc.file_id join context on context.id = arc.context_id")
            for path, label, fromno, tono in rows:
                into = bucket(label)
                if into is None or path not in keep:
                    continue
                _add_hit(into, keep[path], {n for n in (fromno, tono) if n > 0}, {(fromno, tono)})
        else:
            rows = con.execute(
                "select file.path, context.context, line_bits.numbits from line_bits"
                " join file on file.id = line_bits.file_id join context on context.id = line_bits.context_id")
            for path, label, numbits in rows:
                into = bucket(label)
                if into is None or path not in keep:
                    continue
                _add_hit(into, keep[path], set(numbits_to_nums(numbits)), set())
    finally:
        con.close()
    return by_prefix, imports


def _keep_coverage_file(path):
    """A measured file under the project (the rootdir or the cwd), never our plugin.

    Compared through real paths, case-normalised: coverage.py names files by
    their canonical path (Windows: long names, lower case) while the rootdir
    keeps the spelling it was started with (8.3 short names, as on GitHub's
    Windows runners).
    """
    target = _same_file(path)
    if target.startswith(_same_file(_PLUGIN_DIR) + os.sep):
        return False
    root = str(_config.rootpath) if _config else _CWD
    for base in {_same_file(root), _same_file(_CWD)}:
        if target.startswith(base.rstrip(os.sep) + os.sep):
            return True
    return False


def _istanbul(report, hits=None):
    """coverage.py's JSON report -> an istanbul coverage map (0/1 counters).

    Statements: one per measured line. Branches: the arcs leaving a line,
    one arm per destination (negative = leaves the function). Functions:
    coverage >= 7.6 regions (skipped before).

    ``hits`` ({file: (lines, arcs)}): counters from these instead of the
    report's executed lines (one test file's contexts); the maps stay the
    report's, so every test file's map of a file is the same version. Files
    without hits are left out.
    """
    return _istanbul_from(_prepare_istanbul(report), hits)


def _prepare_istanbul(report):
    """What the istanbul maps of a report need, worked out once per report
    (paths, source line widths, maps): per test file only the counters change."""
    prepared = _Prepared()
    for name, f in (report.get("files") or {}).items():
        path = os.path.normpath(os.path.join(_CWD, name))
        if not _keep_coverage_file(path):
            continue
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                text = fh.read().split("\n")
        except OSError:
            text = []

        def width(line, text=text):
            return len(text[line - 1]) if 0 < line <= len(text) else 0

        executed = set(f.get("executed_lines") or [])
        lines = sorted(executed | set(f.get("missing_lines") or []))
        statement_map = {}
        for i, line in enumerate(lines):
            statement_map[str(i)] = {"start": {"line": line, "column": 0}, "end": {"line": line, "column": width(line)}}

        arcs = {}
        for arc in f.get("executed_branches") or []:
            arcs.setdefault(arc[0], []).append((arc[1], True))
        for arc in f.get("missing_branches") or []:
            arcs.setdefault(arc[0], []).append((arc[1], False))
        branch_map, branches = {}, []
        for i, start in enumerate(sorted(a for a in arcs if a > 0)):
            arms = sorted(arcs[start], key=lambda arm: (arm[0] < 0, abs(arm[0])))
            branch_map[str(i)] = {
                "type": "branch",
                "line": start,
                "loc": {"start": {"line": start, "column": 0}, "end": {"line": start, "column": width(start)}},
                "locations": [
                    {"start": {"line": abs(to) if to > 0 else start, "column": 0}, "end": {"line": abs(to) if to > 0 else start, "column": 0}}
                    for to, _ in arms
                ],
            }
            branches.append((str(i), start, arms))

        fn_map, functions = {}, []
        for fname, region in sorted((f.get("functions") or {}).items()):
            if not fname:
                continue  # the module itself
            region_lines = sorted(set(region.get("executed_lines") or []) | set(region.get("missing_lines") or []))
            if not region_lines:
                continue
            first = region.get("start_line") or region_lines[0]
            key = str(len(fn_map))
            fn_map[key] = {
                "name": fname,
                "line": first,
                "decl": {"start": {"line": first, "column": 0}, "end": {"line": first, "column": width(first)}},
                "loc": {"start": {"line": first, "column": 0}, "end": {"line": region_lines[-1], "column": width(region_lines[-1])}},
            }
            functions.append((key, set(region.get("executed_lines") or [])))

        prepared.append({"path": path, "executed": executed, "lines": lines, "statementMap": statement_map,
                         "branchMap": branch_map, "branches": branches, "fnMap": fn_map, "functions": functions})
    return prepared


def _prepared_index(prepared):
    """Prepared files by ``_same_file`` spelling (a list: two report paths can be one
    real file), worked out once per prepared report."""
    index = prepared.by_file if isinstance(prepared, _Prepared) else None
    if index is None:
        index = {}
        for p in prepared:
            index.setdefault(_same_file(p["path"]), []).append(p)
        if isinstance(prepared, _Prepared):
            prepared.by_file = index
    return index


class _Prepared(list):
    """``_prepare_istanbul``'s list, with its index by file once asked for."""
    by_file = None


def _istanbul_from(prepared, hits=None):
    """``_istanbul`` over a prepared report (``_prepare_istanbul``)."""
    out = {}
    if hits is None:
        chosen = ((p, None) for p in prepared)
    else:
        # Only the files these hits name (a test file runs a few of thousands).
        index = _prepared_index(prepared)
        chosen = ((p, own) for name, own in hits.items() for p in index.get(name, ()))
    for p, own in chosen:
        path = p["path"]
        ran_lines = own[0] if own else p["executed"]
        s = {str(i): 1 if line in ran_lines else 0 for i, line in enumerate(p["lines"])}
        b = {}
        for key, start, arms in p["branches"]:
            if own is None:
                b[key] = [1 if executed else 0 for _, executed in arms]
            else:
                b[key] = [1 if executed and (start, to) in own[1] else 0 for to, executed in arms]
        fn = {key: 1 if (ran & own[0] if own else ran) else 0 for key, ran in p["functions"]}
        out[path] = {"path": path, "statementMap": p["statementMap"], "s": s, "branchMap": p["branchMap"], "b": b, "fnMap": p["fnMap"], "f": fn}
    return out


def count_files(paths, target):
    """The coverage structure of source files no test has run, with zero counters.

    Run by the extension (``python -c "import ltr_pytest; ltr_pytest.count_files([...], out)"``
    in the project's folder) when a source file is created or edited and no
    test loads it: coverage.py analyses it with the project's own settings
    (statements, branches, functions) without running it, and the result is
    written like ``coverage-final.json``. Files coverage.py would not report
    (outside ``source``, omitted) are left out.
    """
    import coverage

    cov = coverage.Coverage(data_file=None, config_file=True)
    files = {}
    for path in paths:
        try:
            analysis = cov._analyze(path)
        except Exception:  # not Python, omitted, unreadable
            continue
        f = {"executed_lines": [], "missing_lines": sorted(analysis.statements), "executed_branches": [], "missing_branches": []}
        if cov.get_option("run:branch"):
            for start, ends in sorted(analysis.missing_branch_arcs().items()):
                for end in ends:
                    f["missing_branches"].append([start, end])
        try:
            functions = {}
            for region in cov._get_file_reporter(path).code_regions():
                if region.kind == "function":
                    lines = sorted(set(region.lines) & set(analysis.statements))
                    functions[region.name] = {"executed_lines": [], "missing_lines": lines, "start_line": region.start}
            f["functions"] = functions
        except Exception:  # coverage before 7.6: no regions
            pass
        files[os.path.relpath(os.path.abspath(path), _CWD)] = f
    with open(target, "w", encoding="utf-8") as fh:
        _dump(_istanbul({"files": files}), fh)


# -- collection ----------------------------------------------------------------------


def _file_of(nodeid):
    part = nodeid.split("::", 1)[0]
    root = str(_config.rootpath) if _config else _CWD
    return os.path.normpath(os.path.join(root, part))


def _state(path):
    st = _files.get(path)
    if st is None:
        st = _files[path] = _FileState(path)
    return st


_file_args_only = None  # every argument is a distinct test file (or a node id in one); worked out once


def _only_distinct_files_given(config):
    global _file_args_only
    if _file_args_only is None:
        params = getattr(config, "invocation_params", None)
        base = str(getattr(params, "dir", None) or _CWD)
        args = [str(a) for a in (getattr(config, "args", None) or [])]
        try:
            files = [os.path.normcase(os.path.abspath(os.path.join(base, a))) for a in args]
            _file_args_only = bool(files) and len(set(files)) == len(files) and all(os.path.isfile(f) for f in files)
        except Exception:
            _file_args_only = False
    return _file_args_only


def _ignored_tests():
    """``$LTR_PYTEST_DESELECT`` as {canonical file path: [name, ...]} (empty when unset or unreadable)."""
    raw = os.environ.get(DESELECT_ENV)
    if not raw:
        return {}
    try:
        pairs = json.loads(raw)
    except ValueError:
        _log("warn", "could not read the ignored tests (%s)" % DESELECT_ENV)
        return {}
    by_file = {}
    for pair in pairs:
        if isinstance(pair, list) and len(pair) == 2 and pair[1]:
            by_file.setdefault(_same_file(str(pair[0])), []).append(str(pair[1]))
    return by_file


def _is_ignored(name, ignored):
    """``name`` (a node id without its file) is one of ``ignored`` or under one (a class, a function's cases)."""
    for own in ignored:
        if name == own or name.startswith(own + "::") or name.startswith(own + "["):
            return True
    return False


def pytest_collection_modifyitems(session, config, items):
    by_file = _ignored_tests()
    if not by_file:
        return
    keep, drop = [], []
    for item in items:
        parts = item.nodeid.split("::", 1)
        path = getattr(item, "path", None) or getattr(item, "fspath", None)
        ignored = by_file.get(_same_file(str(path))) if path is not None and len(parts) == 2 else None
        (drop if ignored and _is_ignored(parts[1], ignored) else keep).append(item)
    if drop:
        config.hook.pytest_deselected(items=drop)
        items[:] = keep
        _log("debug", "%d ignored test(s) deselected" % len(drop))


def pytest_sessionstart(session):
    _collect_folders_once(session)


def _collect_folders_once(session):
    """A batch's folders collected once, not once per test file in them.

    pytest 8+ reaches a file argument by collecting its folder, and collects the
    folder afresh for every file argument (so that a file given twice runs
    twice): 2,500 files in folders of 100 made 250,000 nodes (collection 52 s
    against 15 s without arguments). When every argument is a different file,
    a folder's first collection is reused, as pytest does for every other
    level; the same nodes come out. Older pytest (no ``handle_dupes``): as is.
    """
    original = getattr(session, "_collect_one_node", None)
    if original is None or not _only_distinct_files_given(session.config):
        return
    try:
        import inspect
        if "handle_dupes" not in inspect.signature(original).parameters:
            return
        from _pytest.nodes import Directory
    except Exception:
        return

    def collect_one_node(node, handle_dupes=True):
        return original(node, True if isinstance(node, Directory) else handle_dupes)

    session._collect_one_node = collect_one_node


def pytest_collectreport(report):
    if not report.nodeid:
        return
    part = report.nodeid.split("::", 1)[0]
    # Modules only: a package's own collector (pytest 7 names it ".../__init__.py") is not a test file.
    if not part.endswith(".py") or (part.rsplit("/", 1)[-1] == "__init__.py" and "::" not in report.nodeid and not report.failed):
        return
    path = _file_of(report.nodeid)
    st = _state(path)
    if path not in _collected_files:
        _collected_files.append(path)
    if report.failed:
        message = _longrepr(report) or "collection failed"
        st.failure = message if st.failure is None else st.failure + "\n\n" + message
        _collect_errors.append({"file": path, "message": message})
    for title, content in getattr(report, "sections", None) or []:
        if content.strip():
            st.output.append(_entry(title, content, "file", None))


def pytest_collection_finish(session):
    seen = set(_collected_files)
    for item in session.items:
        path = os.path.normpath(str(item.path))
        titles = [n.name for n in item.listchain() if isinstance(n, pytest.Class)]
        location = getattr(item, "location", None) or (None, None, None)
        line = location[1] + 1 if isinstance(location[1], int) else None
        if line is not None:
            line = _def_line(path, line, getattr(item, "originalname", None) or item.name.split("[", 1)[0])
        _nodes[item.nodeid] = {"file": path, "titles": titles, "name": item.name, "line": line}
        _state(path).remaining.add(item.nodeid)
        if path not in seen:
            seen.add(path)
            _collected_files.append(path)

    listing = os.environ.get(LIST_ENV)
    if listing:
        try:
            with open(listing, "w", encoding="utf-8") as fh:
                _dump({
                    "files": _collected_files,
                    "errors": _collect_errors,
                    "rootdir": str(session.config.rootpath),
                    "inifile": str(session.config.inipath) if session.config.inipath else None,
                    "python_files": session.config.getini("python_files"),
                    "testpaths": session.config.getini("testpaths"),
                }, fh)
        except Exception as err:
            _log("warn", "could not write the test list: %s" % err)

    if _option(session.config, "collectonly"):
        return
    # Files without a test to run (all deselected, empty, skipped at module
    # level, or failed to import) are done now.
    for path in list(_collected_files):
        st = _state(path)
        if not st.remaining and not st.started:
            _start_file(st)
            _finish_file(st)


# -- running -------------------------------------------------------------------------------


def _start_file(st):
    if st.started:
        return
    st.started = True
    st.started_at = time.time()
    _emit(ev="file-start", file=st.path)


_switches = {"ok": 0, "error": None}


def _switch_context(label):
    global _contexts
    if _cov is None or not _contexts:
        return
    try:
        _cov.switch_context(label)
        _switches["ok"] += 1
    except Exception as err:  # e.g. the project's own [run] dynamic_context
        _contexts = False
        _switches["error"] = "%s: %s" % (type(err).__name__, err)
        _log("info", "covering tests are off for this run: coverage.py refused per-test contexts (%s)" % err)


def pytest_runtest_logstart(nodeid, location):
    _switch_context(nodeid)
    node = _nodes.get(nodeid)
    path = node["file"] if node else _file_of(nodeid)
    _start_file(_state(path))
    _tests[nodeid] = {"reports": {}}
    _emit(ev="test-start", file=path, nodeid=nodeid, name=node["name"] if node else nodeid)


def pytest_runtest_logreport(report):
    if report.when not in ("setup", "call", "teardown"):
        return
    test = _tests.setdefault(report.nodeid, {"reports": {}})
    test["reports"][report.when] = report


def pytest_runtest_logfinish(nodeid, location):
    # No switch back to "" here: the test's teardown already ran inside its context and
    # nothing of the project runs between two tests; one switch per test, not two
    # (each switch walks every file the process has measured).
    node = _nodes.get(nodeid) or {"file": _file_of(nodeid), "titles": [], "name": nodeid.split("::")[-1], "line": None}
    reports = (_tests.pop(nodeid, None) or {"reports": {}})["reports"]
    case, output = _case(node, reports)
    st = _state(node["file"])
    st.cases.append(case)
    st.output.extend(output)
    st.remaining.discard(nodeid)
    _emit(ev="test-end", file=node["file"], nodeid=nodeid, status=case["status"])
    if not st.remaining:
        _finish_file(st)


def _case(node, reports):
    titles, name = node["titles"], node["name"]
    full_name = " ".join(titles + [name])
    status, messages = "passed", []
    for when in ("setup", "call", "teardown"):
        r = reports.get(when)
        if r is None:
            continue
        if r.failed:
            status = "failed"
            text = _longrepr(r)
            messages.append(text if when == "call" else "Error in %s of %s:\n%s" % (when, name, text))
        elif r.skipped and status != "failed":
            status = "skipped"
            reason = getattr(r, "wasxfail", None)
            if reason is not None:
                messages.append("xfail" + (": %s" % reason if reason else ""))
            else:
                text = _skip_reason(r)
                if text:
                    messages.append(text)
    call = reports.get("call")
    durations = [r.duration for r in reports.values() if getattr(r, "duration", None) is not None]
    duration = call.duration if call is not None else sum(durations)
    case = {
        "ancestorTitles": titles,
        "title": name,
        "fullName": full_name,
        "status": status,
        "duration": round(duration * 1000),
        "failureMessages": messages if status == "failed" else [],
    }
    if status == "skipped" and messages:
        case["skipReason"] = messages[0]
    if node.get("line"):
        case["location"] = {"line": node["line"], "column": 1}
    # The last phase report holds every phase's captured sections.
    last = reports.get("teardown") or reports.get("call") or reports.get("setup")
    output = []
    seen = set()
    for title, content in (getattr(last, "sections", None) or []):
        if title in seen or not content.strip():
            continue
        seen.add(title)
        output.append(_entry(title, content, "test", full_name))
    return case, output


def _finish_file(st):
    if st.finished:
        return
    st.finished = True
    failed = st.failure is not None or any(c["status"] == "failed" for c in st.cases)
    st.result = {
        "testFilePath": st.path,
        "status": "failed" if failed else "passed",
        "testCases": st.cases,
        "consoleOutput": st.output,
        "duration": round((time.time() - (st.started_at or time.time())) * 1000),
    }
    if st.failure is not None:
        st.result["failureMessage"] = st.failure
    _emit(ev="file-end", file=st.path, result=st.result)


@pytest.hookimpl(tryfirst=True)
def pytest_sessionfinish(session, exitstatus):
    _switch_context("")  # session-end code (the project's own sessionfinish hooks): outside any test
    if _option(session.config, "collectonly"):
        _finish_coverage()
        return
    # Interrupted (-x, maxfail, Ctrl+C): files that started report what ran.
    for st in list(_files.values()):
        if st.started and not st.finished:
            _finish_file(st)
    coverage_file = _finish_coverage()
    if coverage_file:
        _emit(ev="coverage", file=coverage_file)
    elif _cov_error:
        _emit(ev="coverage-off", reason=_cov_error)
    status = int(exitstatus)
    _write_result(session.config, status)
    _emit(ev="session-end", exit=status)


def _write_result(config, status):
    target = _option(config, "ltr_result")
    if not target:
        return
    results = [st.result for st in _files.values() if st.finished]
    cases = [c for r in results for c in r["testCases"]]
    run = {
        # 5 = no tests collected: nothing failed.
        "passed": status in (0, 5),
        "numPassedTests": sum(1 for c in cases if c["status"] == "passed"),
        "numFailedTests": sum(1 for c in cases if c["status"] == "failed"),
        "numPendingTests": sum(1 for c in cases if c["status"] == "skipped"),
        "fileResults": results,
        "errors": [e["message"] for e in _collect_errors],
        "exitStatus": status,
    }
    try:
        with open(target, "w", encoding="utf-8") as fh:
            _dump(run, fh, default=str)
    except Exception as err:
        _log("error", "could not write the result file: %s" % err)


# -- helpers -------------------------------------------------------------------------------

_DEF_RE = None


def _def_line(path, line, name):
    """The `def` line of a test pytest locates at its first decorator."""
    global _DEF_RE
    import linecache
    import re
    if _DEF_RE is None:
        _DEF_RE = re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)")
    for n in range(line, line + 60):
        text = linecache.getline(path, n)
        if not text:
            break
        m = _DEF_RE.match(text)
        if m:
            return n if m.group(1) == name else line
        stripped = text.strip()
        if stripped and not stripped.startswith(("@", "#", ")", "]", "}", ",")) and n == line:
            return line  # not a decorator: the location is the def itself (or a class / doctest)
    return line


def _longrepr(report):
    try:
        text = report.longreprtext
    except Exception:
        text = str(getattr(report, "longrepr", "") or "")
    return text.strip("\n")


def _skip_reason(report):
    longrepr = getattr(report, "longrepr", None)
    if isinstance(longrepr, tuple) and len(longrepr) == 3:
        reason = str(longrepr[2])
        return reason[len("Skipped: "):] if reason.startswith("Skipped: ") else reason
    return None


def _entry(title, content, scope, scope_name):
    """A captured section ("Captured stdout call") as a ConsoleEntry."""
    kind = "log"
    if "stderr" in title:
        kind = "error"
    elif " log " in (" %s " % title):
        kind = "info"
    entry = {"message": content.rstrip("\n"), "type": kind, "origin": title, "scope": scope}
    if scope_name is not None:
        entry["scopeName"] = scope_name
    return entry
