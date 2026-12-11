/**
 * testListView.js — the normal test-explorer view for ExplorerView (explorer.html).
 *
 * Implements the router view contract: { mount(container, vscode, payload), unmount(), onMessage(msg) }
 *
 * Two panels (Tests / Coverage) are both always in the DOM; tab clicks toggle
 * CSS visibility so no state is lost on switch.
 */

(function () {
  // ── HTML template ───────────────────────────────────────────────────────────
  const TEMPLATE = `
<div class="explorer-layout">

  <!-- Project switcher: only with two or more projects -->
  <div class="project-switcher hidden" id="projectSwitcher">
    <button class="project-current" id="projectCurrent" title="Switch project — Start / Stop act on the project shown">
      <span class="project-name" id="projectName"></span><span class="project-caret">▾</span>
      <span class="project-state" id="projectState"></span>
      <span class="project-counts" id="projectCounts"></span>
    </button>
    <div class="project-menu hidden" id="projectMenu" role="listbox"></div>
  </div>

  <!-- Nav tabs -->
  <div class="explorer-nav">
    <button class="explorer-nav-tab" data-active="true"  id="tabTests"   >Tests</button>
    <button class="explorer-nav-tab" data-active="false" id="tabCoverage">Coverage</button>
  </div>

  <!-- ══ TESTS PANEL ══════════════════════════════════════════════════════════ -->
  <div id="panelTests">

    <!-- Coverage summary (hidden until session starts) -->
    <div class="coverage-section hidden" id="coverageSection">
      <div class="coverage-header">
        <span class="coverage-title">Coverage</span>
        <span class="coverage-status" id="coverageStatus"></span>
      </div>
      <div class="coverage-table">
        <div class="cov-cell"><div class="label">Stmts</div><div class="value" id="covStmts">—</div></div>
        <div class="cov-cell"><div class="label">Branch</div><div class="value" id="covBranch">—</div></div>
        <div class="cov-cell"><div class="label">Fns</div><div class="value" id="covFns">—</div></div>
        <div class="cov-cell"><div class="label">Lines</div><div class="value" id="covLines">—</div></div>
      </div>
    </div>

    <!-- Action bar -->
    <div class="action-bar" id="actionBar">
      <button class="action-btn primary"              id="btnStart"   title="Discover and run all tests (Ctrl+Shift+T)">▶ Start Testing</button>
      <button class="action-btn secondary hidden"     id="btnRerun"   title="Stop current session and do a fresh run">↺ Rerun Tests</button>
      <button class="action-btn ghost hidden"         id="btnStop"    title="Stop the test session (Shift+Click to also clear cache)">⏹ Stop</button>
      <button class="action-btn ghost hidden"         id="btnStopRun" title="Stop the current run (Shift+Click to also clear cache)">⏹ Stop Testing</button>
      <span class="watch-indicator hidden" id="watchIndicator"
            title="Live Test Runner is active — tests will re-run automatically when you save a file">
        <span class="watch-dot"></span>live
      </span>
      <span class="watch-indicator tracing-indicator hidden" id="tracingIndicator"
            title="Collecting execution traces for smart on-save reruns">
        <span class="tracing-dot"></span><span class="tracing-label">tracing</span>
      </span>
    </div>

    <!-- Python environment (pytest projects): click to choose another -->
    <button class="python-env hidden" id="pythonEnv" type="button" aria-label="Python environment — click to choose another">
      <span class="python-env-icon" aria-hidden="true">🐍</span><span class="python-env-text" id="pythonEnvText"></span><span class="python-env-caret" aria-hidden="true">▾</span>
    </button>

    <!-- Run progress -->
    <div class="run-progress" id="runProgress">Running — 0 / 0 files complete</div>

    <!-- Test summary table -->
    <div class="summary-section">
      <div class="summary-table">
        <div class="summary-cell total" data-filter="all" title="Show all tests">
          <div class="label">Total</div>
          <div class="value" id="summaryTotal">—</div>
        </div>
        <div class="summary-cell passed" data-filter="passed" title="Show passed tests">
          <div class="label">Passed</div>
          <div class="value" id="summaryPassed">—</div>
        </div>
        <div class="summary-cell failed" data-filter="failed" title="Show failed tests">
          <div class="label">Failed</div>
          <div class="value" id="summaryFailed">—</div>
        </div>
        <div class="summary-cell running hidden" id="summaryRunningCell" data-filter="running" title="Show running tests">
          <div class="label">Running</div>
          <div class="value"><span class="status-running">⟳</span> <span id="summaryRunning">0</span></div>
        </div>
      </div>
      <div class="summary-duration" id="summaryDuration"></div>
    </div>

    <!-- Search bar -->
    <div class="search-section">
      <input class="search-input" id="searchInput" type="text" placeholder="🔍 Search tests…" autocomplete="off">
      <button class="search-clear" id="searchClear" title="Clear search">✕</button>
      <select class="status-filter-select" id="statusFilter" title="Filter by status">
        <option value="all">All</option>
        <option value="passed">Passed</option>
        <option value="failed">Failed</option>
        <option value="running" id="statusFilterRunning" hidden>Running</option>
        <option value="pending">Not Run</option>
        <option value="ignored" id="statusFilterIgnored" hidden>Ignored</option>
      </select>
    </div>

    <!-- List toolbar -->
    <div class="list-toolbar" id="listToolbar">
      <span class="list-toolbar-label" id="listCount"></span>
      <div class="list-toolbar-actions">
        <button class="toolbar-icon-btn" id="btnFailuresOnly" title="Show failures only" data-active="false">✗</button>
        <button class="toolbar-icon-btn" id="btnCollapseAll"  title="Collapse all">⊟</button>
        <button class="toolbar-icon-btn" id="btnExpandAll"    title="Expand all">⊞</button>
        <button class="toolbar-icon-btn" id="btnFolderView"   title="Toggle folder view" data-active="false">⊿</button>
      </div>
    </div>

    <!-- Ignored until Stop: how much, show them, un-ignore all -->
    <div class="ignore-bar hidden" id="ignoreBar" role="status">
      <span class="ignore-bar-text" id="ignoreText"></span>
      <button class="bar-btn" id="btnShowIgnored" title="Show only what is ignored">Show</button>
      <button class="bar-btn" id="btnUnignoreAll" title="Un-ignore everything (it runs again while the session is on)">Un-ignore all</button>
    </div>

    <!-- Several rows picked (Cmd/Ctrl-click, Shift-click) -->
    <div class="multi-bar hidden" id="multiBar" role="toolbar" aria-label="Selected tests">
      <span class="multi-bar-text" id="multiText"></span>
      <button class="bar-btn" id="btnMultiIgnore" title="Ignore the selected tests until Stop">⊘ Ignore</button>
      <button class="bar-btn" id="btnMultiUnignore" title="Un-ignore the selected tests">Un-ignore</button>
      <button class="bar-btn" id="btnMultiRunOnly" title="Ignore everything else until Stop and run the selected tests">▶ Run only these</button>
      <button class="bar-btn ghost" id="btnMultiClear" title="Clear the selection" aria-label="Clear the selection">✕</button>
    </div>

    <!-- Empty state -->
    <div class="empty-state-panel hidden" id="emptyState">
      <div class="empty-state-icon">◎</div>
      <div class="empty-state-title">No tests discovered yet</div>
      <div class="empty-state-body">Click <strong>Start Testing</strong> to discover and run your test suite.</div>
    </div>

    <!-- Test list -->
    <div class="test-list" id="testList"></div>

  </div><!-- /panelTests -->

  <!-- ══ COVERAGE PANEL (hidden by default) ═══════════════════════════════════ -->
  <div id="panelCoverage" class="hidden cov-explorer-layout">

    <!-- Toolbar: title + metric toggle -->
    <div class="cov-panel-toolbar">
      <span class="cov-panel-title">Coverage</span>
      <div class="cov-metric-toggle">
        <button id="covTogglePct" data-active="true">%</button>
        <button id="covToggleNM"  data-active="false">N/M</button>
      </div>
    </div>

    <!-- Coverage search + folder toggle -->
    <div class="search-section">
      <input class="search-input" id="covSearchInput" type="text" placeholder="🔍 Filter files…" autocomplete="off">
      <button class="search-clear" id="covSearchClear" title="Clear">✕</button>
      <button class="toolbar-icon-btn" id="covBtnFolderView" title="Toggle folder view" data-active="false">⊿</button>
    </div>

    <!-- Project totals -->
    <div class="cov-explorer-totals">
      <div class="cov-explorer-title">Project</div>
      <div class="coverage-table" style="margin-top:6px">
        <div class="cov-cell"><div class="label">Stmts</div><div class="value" id="covTotalStmts">—</div></div>
        <div class="cov-cell"><div class="label">Branch</div><div class="value" id="covTotalBranch">—</div></div>
        <div class="cov-cell"><div class="label">Fns</div><div class="value" id="covTotalFns">—</div></div>
        <div class="cov-cell"><div class="label">Lines</div><div class="value" id="covTotalLines">—</div></div>
      </div>
      <div class="cov-off-note hidden" id="covOffNote"></div>
    </div>

    <!-- File table -->
    <div class="cov-file-table">
      <div class="cov-file-table-header" id="covTableHeader">
        <div data-col="file">File</div>
        <div data-col="statements"><span>Stmts</span><span class="cov-sort-icon" id="sortIconStatements"></span></div>
        <div data-col="branches"><span>Branch</span><span class="cov-sort-icon" id="sortIconBranches"></span></div>
        <div data-col="functions"><span>Fns</span><span class="cov-sort-icon" id="sortIconFunctions"></span></div>
        <div data-col="lines" title="Executable lines (excludes comments, blanks, type declarations)"><span>Lines</span><span class="cov-sort-icon" id="sortIconLines"></span></div>
      </div>
      <div id="covFileRows"></div>
      <div class="cov-explorer-empty hidden" id="covEmpty">
        No coverage data yet.<br>Start a test session to collect coverage.
      </div>
    </div>

  </div><!-- /panelCoverage -->

</div>`;

  // ── Module-level state (reset on each mount) ────────────────────────────────
  let _vscode           = null;
  let _list             = null;
  let _container        = null;

  let _totalFiles       = 0;
  let _completedFiles   = 0;
  let _failedDuringRun  = 0;
  let _runStartTime     = 0;
  let _runTimer         = null;
  let _isPartialRerun   = false;
  let _sessionState     = 'idle';   // 'idle' | 'discovering' | 'running' | 'watching'
  let _discoveryTotal   = 0;
  let _showFailuresOnly = false;
  let _showFolderView   = false;
  let _coverageThresholds = { red: 50, amber: 80 };
  let _activeTab        = 'tests'; // 'tests' | 'coverage'
  let _statusFilter     = 'all';  // 'all' | 'passed' | 'failed' | 'running' | 'pending'
  let _runningTests     = 0;      // tests with status 'running'
  let _runInFlight      = false;  // run-started … run-finished (keeps the Running card up between tests)
  let _metricMode       = 'pct';   // 'pct' | 'nm'
  let _sortCol          = 'lines'; // 'statements'|'branches'|'functions'|'lines'
  let _sortAsc          = true;
  let _lastCovFiles     = [];
  let _lastCovTotals    = null;
  let _covSearchQuery   = '';
  let _covFolderView    = false;
  let _covExpandedFolders = new Set();
  /** Projects for the switcher row — kept across mounts (timeline mode unmounts this view). */
  let _projects         = [];
  let _menuOpen         = false;

  // ── Helpers ─────────────────────────────────────────────────────────────────

  function _q(id) {
    return _container ? _container.querySelector('#' + id) : null;
  }

  function _renderRunProgress() {
    if (!_runStartTime) { return; }
    const progress = _q('runProgress');
    if (!progress) { return; }
    const fl = _failedDuringRun > 0 ? ` • <span class="progress-failed">${_failedDuringRun} failed</span>` : '';
    progress.innerHTML = `Running — ${_completedFiles} / ${_totalFiles} files • ${durationLabel(Date.now() - _runStartTime)}${fl}`;
    progress.classList.add('visible');
  }

  function _startRunTimer() {
    if (!_runStartTime) { _runStartTime = Date.now(); }
    _renderRunProgress();
    if (_runTimer === null) {
      _runTimer = setInterval(_renderRunProgress, 1000);
    }
  }

  function _clearRunTimer() {
    if (_runTimer !== null) {
      clearInterval(_runTimer);
      _runTimer = null;
    }
  }

  function _switchTab(tab) {
    _activeTab = tab;
    const testsPanel    = _q('panelTests');
    const covPanel      = _q('panelCoverage');
    const tabTests      = _q('tabTests');
    const tabCoverage   = _q('tabCoverage');
    if (!testsPanel || !covPanel) { return; }
    testsPanel.classList.toggle('hidden', tab !== 'tests');
    covPanel.classList.toggle('hidden',   tab !== 'coverage');
    tabTests.dataset.active    = String(tab === 'tests');
    tabCoverage.dataset.active = String(tab === 'coverage');
  }

  function applySessionState(state) {
    _sessionState = state;
    const btnStart       = _q('btnStart');
    const btnRerun       = _q('btnRerun');
    const btnStop        = _q('btnStop');
    const btnStopRun     = _q('btnStopRun');
    const watchIndicator = _q('watchIndicator');

    btnStart.classList.toggle('hidden',       state === 'running' || state === 'watching');
    btnRerun.classList.toggle('hidden',       state !== 'watching');
    btnStop.classList.toggle('hidden',        state !== 'watching');
    btnStopRun.classList.toggle('hidden',     state !== 'running');
    watchIndicator.classList.toggle('hidden', state !== 'watching');

    if (state === 'idle') {
      btnStart.disabled    = false;
      btnStart.textContent = '▶ Start Testing';
    } else if (state === 'discovering') {
      btnStart.disabled    = true;
      btnStart.textContent = `⟳ Discovering… 0 / ${_discoveryTotal}`;
    }
    _updateListCount();
  }

  function _applyDiscoveryProgress(discovered, total) {
    // A saved test file is re-read one at a time (1 / 1): only a discovery shows on the button.
    if (_sessionState !== 'discovering') { return; }
    const btn = _q('btnStart');
    if (btn) { btn.textContent = `⟳ Discovering… ${discovered} / ${total}`; }
  }

  function updateSummary(total, passed, failed, durationMs) {
    const sTotal    = _q('summaryTotal');
    const sPassed   = _q('summaryPassed');
    const sFailed   = _q('summaryFailed');
    const sDuration = _q('summaryDuration');
    if (!sTotal) { return; }

    sTotal.textContent  = total  != null ? total  : '—';
    sPassed.textContent = passed != null ? passed : '—';
    sFailed.textContent = failed != null ? failed : '—';
    if (durationMs != null) {
      sDuration.textContent = `Last full run: ${durationLabel(durationMs)}`;
      sDuration.style.display = '';
    }
  }

  /**
   * Running card: shown only while tests run. When it goes away with the
   * 'running' filter on, the list falls back to 'all'.
   */
  /** The Python environment chip: `env` = { text, tooltip, warn } for a pytest project, null hides it. */
  function renderPythonEnv(env) {
    const chip = _q('pythonEnv');
    if (!chip) { return; }
    chip.classList.toggle('hidden', !env);
    if (!env) { return; }
    _q('pythonEnvText').textContent = env.text;
    chip.title = env.tooltip;
    chip.classList.toggle('warn', !!env.warn);
  }

  /**
   * The Running card shows for the whole run — from run-started (or a rerun)
   * to run-finished — so it doesn't blink out in the gaps between tests; the
   * count itself may drop to 0 meanwhile. Outside a run it shows only while
   * something is still marked running.
   */
  function _setRunningCount(n, inFlight) {
    if (typeof inFlight === 'boolean') { _runInFlight = inFlight; }
    if (typeof n === 'number') { _runningTests = n; }
    const cell = _q('summaryRunningCell');
    if (!cell) { return; }
    _q('summaryRunning').textContent = String(_runningTests);
    const visible = _runInFlight || _runningTests > 0;
    cell.classList.toggle('hidden', !visible);
    const opt = _q('statusFilterRunning');
    if (opt) { opt.hidden = !visible; }
    if (!visible && _statusFilter === 'running') { _applyStatusFilter('all'); }
  }

  /** The ignored bar: shown while anything is ignored (until Stop). */
  function _updateIgnoreBar() {
    const bar = _q('ignoreBar');
    if (!bar || !_list) { return; }
    const { files, tests } = _list.ignoredCounts();
    const any = files > 0 || tests > 0;
    bar.classList.toggle('hidden', !any);
    const opt = _q('statusFilterIgnored');
    if (opt) { opt.hidden = !any; }
    if (!any) {
      if (_statusFilter === 'ignored') { _applyStatusFilter('all'); }
      return;
    }
    _q('btnShowIgnored').textContent = _statusFilter === 'ignored' ? 'Show all' : 'Show';
    const parts = [];
    if (tests > 0) { parts.push(`${tests} test${tests === 1 ? '' : 's'}`); }
    if (files > 0 && tests === 0) { parts.push(`${files} file${files === 1 ? '' : 's'}`); }
    _q('ignoreText').textContent = `⊘ ${parts.join(', ')} ignored`;
    _q('ignoreText').title = `${parts.join(', ')} ignored until you press Stop: Start and saves leave ${tests + files === 1 ? 'it' : 'them'} out; ▶ Run still runs ${tests + files === 1 ? 'it' : 'them'}.`;
  }

  /** The selection bar: shown while rows are picked. */
  function _updateMultiBar(ids) {
    const bar = _q('multiBar');
    if (!bar) { return; }
    bar.classList.toggle('hidden', ids.length === 0);
    _q('multiText').textContent = `${ids.length} selected`;
  }

  function _updateListCount() {
    const el          = _q('listCount');
    const emptyState  = _q('emptyState');
    const listToolbar = _q('listToolbar');
    if (!el || !_list) { return; }

    const total   = _list.data.length;
    const isEmpty = total === 0 && _sessionState === 'idle';
    if (emptyState)  { emptyState.classList.toggle('hidden', !isEmpty); }
    if (listToolbar) { listToolbar.classList.toggle('hidden', isEmpty); }
    el.textContent = total > 0 ? `${total} file${total !== 1 ? 's' : ''}` : '';
    _updateIgnoreBar();
  }

  function _saveUiState(searchInput) {
    _vscode.setState({ query: searchInput.value, showFailuresOnly: _showFailuresOnly, showFolderView: _showFolderView, statusFilter: _statusFilter });
  }

  function _applyStatusFilter(filter) {
    _statusFilter = filter;
    _list.setStatusFilter(filter);
    const select = _q('statusFilter');
    if (select) { select.value = filter; }
    _container.querySelectorAll('.summary-cell[data-filter]').forEach((cell) => {
      cell.dataset.active = String(cell.dataset.filter === filter);
    });
    _saveUiState(_q('searchInput'));
  }

  // ── Coverage helpers ─────────────────────────────────────────────────────────

  function _covClass(pct, stale) {
    if (pct == null) { return 'cov-dash'; }
    if (stale)       { return 'cov-stale'; }
    if (pct < _coverageThresholds.red)   { return 'cov-red'; }
    if (pct < _coverageThresholds.amber) { return 'cov-amber'; }
    return 'cov-green';
  }

  function _metricText(metric) {
    if (!metric) { return '—'; }
    if (metric.total === 0) { return _metricMode === 'nm' ? '0/0' : '100%'; }
    if (_metricMode === 'nm') { return `${metric.covered}/${metric.total}`; }
    return metric.pct != null ? metric.pct + '%' : '—';
  }

  /**
   * `empty`: nothing measured yet (every total 0 — e.g. pytest, or a project
   * whose coverage config lists no files, before the first results): 0%, as
   * a project whose files were counted up front starts. A single 0/0 metric
   * next to real data (no branches) stays 100%, the usual convention.
   */
  function _setCovCell(id, metric, stale, empty) {
    const el = _q(id);
    if (!el) { return; }
    if (empty) {
      el.textContent = _metricMode === 'nm' ? '0/0' : '0%';
      el.className   = 'value ' + _covClass(0, stale);
      return;
    }
    el.textContent = _metricText(metric);
    el.className   = 'value ' + _covClass(metric?.total === 0 ? 100 : metric?.pct, stale);
  }

  /** True when no metric has anything measured or counted yet. */
  function _nothingMeasured(totals) {
    return ['statements', 'branches', 'functions', 'lines'].every((k) => !totals[k] || totals[k].total === 0);
  }

  function _updateSortIcons() {
    ['statements','branches','functions','lines'].forEach((col) => {
      const el = _q('sortIcon' + col.charAt(0).toUpperCase() + col.slice(1));
      if (!el) { return; }
      if (col === _sortCol) {
        el.textContent = _sortAsc ? '▲' : '▼';
      } else {
        el.textContent = '';
      }
    });
  }

  /** "Coverage is off" lines (CoverageTotals.off): which framework measures nothing here, and what to install. */
  function _renderOffNote(totals) {
    const el = _q('covOffNote');
    if (!el) { return; }
    const off = (totals && totals.off) || [];
    el.classList.toggle('hidden', off.length === 0);
    el.textContent = '';
    const unmeasured = (totals && totals.unmeasuredTestFiles) || 0;
    el.classList.toggle('hidden', off.length === 0 && unmeasured === 0);
    for (const reason of off) {
      const line = document.createElement('div');
      line.textContent = 'Coverage is off — ' + reason + '. Tests still run.';
      el.appendChild(line);
    }
    if (unmeasured > 0) {
      const line = document.createElement('div');
      line.textContent = unmeasured + ' test file' + (unmeasured === 1 ? '' : 's') + ' ran without coverage (a plain retry) and ' + (unmeasured === 1 ? 'is' : 'are') + ' left out of the totals until ' + (unmeasured === 1 ? 'it runs' : 'they run') + ' again.';
      el.appendChild(line);
    }
  }

  /** Status next to the totals: not final while the source scan runs or files wait for their tests to rerun. */
  function _covStatusText(totals) {
    if (!totals) { return ''; }
    if (totals.updating) { return 'Updating coverage (' + totals.updating + ' file' + (totals.updating === 1 ? '' : 's') + ')…'; }
    return totals.scanComplete ? '' : 'Updating…';
  }

  function updateCoverage(totals, files) {
    _lastCovTotals = totals ?? null;
    _lastCovFiles = files ?? [];
    _renderOffNote(totals);

    // ── compact badge in Tests panel ────────────────────────────────────────
    const sec = _q('coverageSection');
    if (sec) { sec.classList.remove('hidden'); }

    // No real data yet — treat as blank
    const noData = !totals || (!totals.scanComplete && totals.statements.total === 0 && totals.branches.total === 0 && totals.functions.total === 0);

    const st = _q('coverageStatus');
    if (!totals || noData) {
      if (st) { st.textContent = ''; }
      ['covStmts','covBranch','covFns','covLines'].forEach((id) => {
        const el = _q(id); if (el) { el.textContent = '—'; el.className = 'value'; }
      });
    } else {
      if (st) { st.textContent = _covStatusText(totals); }
      const empty = _nothingMeasured(totals);
      _setCovCell('covStmts', totals.statements, !!totals.updating, empty);
      _setCovCell('covBranch', totals.branches,   !!totals.updating, empty);
      _setCovCell('covFns', totals.functions,  !!totals.updating, empty);
      _setCovCell('covLines', totals.lines,      !!totals.updating, empty);
    }

    // ── project totals row in Coverage panel ────────────────────────────────
    if (!totals || noData) {
      ['covTotalStmts','covTotalBranch','covTotalFns','covTotalLines'].forEach((id) => {
        const el = _q(id); if (el) { el.textContent = '—'; el.className = 'value'; }
      });
    } else {
      const empty = _nothingMeasured(totals);
      _setCovCell('covTotalStmts', totals.statements, !!totals.updating, empty);
      _setCovCell('covTotalBranch', totals.branches,   !!totals.updating, empty);
      _setCovCell('covTotalFns', totals.functions,  !!totals.updating, empty);
      _setCovCell('covTotalLines', totals.lines,      !!totals.updating, empty);
    }

    _renderCovFiles(_lastCovFiles);
  }

  /** Re-draws the totals and the file list after a display change (% ↔ N/M). */
  function _rerenderCoverage() {
    if (_lastCovTotals) { updateCoverage(_lastCovTotals, _lastCovFiles); } else { _renderCovFiles(_lastCovFiles); }
  }

  function _esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function _basename(fp) { return fp.replace(/\\/g, '/').split('/').pop() ?? fp; }
  function _dirname(fp)  { const p = fp.replace(/\\/g, '/').split('/'); p.pop(); return p.join('/'); }

  function _covFileRow(f) {
    const st = f.state === 'measured-stale';
    const p  = f.pct;
    const name = _basename(f.filePath);
    const dir  = _dirname(f.filePath);
    return `<div class="cov-file-row" data-path="${_esc(f.filePath)}" data-state="${_esc(f.state)}">
      <div class="cov-file-cell">
        <div class="cov-file-name" title="${_esc(f.filePath)}">${_esc(name)}</div>
        <div class="cov-file-dir"  title="${_esc(f.filePath)}">${_esc(dir)}</div>
      </div>
      <div class="cov-file-metric ${p?.statements?.total===0?'cov-na':_covClass(p?.statements?.pct,st)}">${_metricText(p?.statements)}</div>
      <div class="cov-file-metric ${p?.branches?.total===0?'cov-na':_covClass(p?.branches?.pct,st)}">${_metricText(p?.branches)}</div>
      <div class="cov-file-metric ${p?.functions?.total===0?'cov-na':_covClass(p?.functions?.pct,st)}">${_metricText(p?.functions)}</div>
      <div class="cov-file-metric ${p?.lines?.total===0?'cov-na':_covClass(p?.lines?.pct,st)}">${_metricText(p?.lines)}</div>
      <button class="cov-row-action" data-path="${_esc(f.filePath)}" title="Open file">↗</button>
    </div>`;
  }

  function _aggMetric(files, key) {
    let covered = 0, total = 0;
    for (const f of files) {
      covered += f.pct?.[key]?.covered ?? 0;
      total   += f.pct?.[key]?.total   ?? 0;
    }
    if (total === 0) { return null; }
    return { covered, total, pct: Math.round((covered / total) * 1000) / 10 };
  }

  function _renderCovFiles(files) {
    const rowsEl  = _q('covFileRows');
    const emptyEl = _q('covEmpty');
    if (!rowsEl) { return; }

    // Apply search filter
    let filtered = files ?? [];
    if (_covSearchQuery) {
      const q = _covSearchQuery.toLowerCase();
      filtered = filtered.filter((f) => f.filePath.toLowerCase().includes(q) || _basename(f.filePath).toLowerCase().includes(q));
    }

    if (!filtered.length) {
      rowsEl.innerHTML = '';
      if (emptyEl) { emptyEl.classList.remove('hidden'); }
      _updateSortIcons();
      return;
    }
    if (emptyEl) { emptyEl.classList.add('hidden'); }

    const sorted = filtered.slice().sort((a, b) => {
      const pa = a.pct?.[_sortCol]?.pct ?? (_sortAsc ? 101 : -1);
      const pb = b.pct?.[_sortCol]?.pct ?? (_sortAsc ? 101 : -1);
      return _sortAsc ? pa - pb : pb - pa;
    });

    if (_covFolderView && !_covSearchQuery) {
      // Group by directory
      const folderMap = new Map(); // dir → files[]
      for (const f of sorted) {
        const dir = _dirname(f.filePath) || '.';
        if (!folderMap.has(dir)) { folderMap.set(dir, []); }
        folderMap.get(dir).push(f);
      }
      const html = Array.from(folderMap.entries()).map(([dir, dirFiles]) => {
        const isExpanded = _covExpandedFolders.has(dir);
        const agg = { stmts: _aggMetric(dirFiles, 'statements'), branches: _aggMetric(dirFiles, 'branches'), fns: _aggMetric(dirFiles, 'functions'), lines: _aggMetric(dirFiles, 'lines') };
        const folderRow = `<div class="cov-folder-row" data-folder="${_esc(dir)}">
          <div class="cov-file-cell"><span class="cov-folder-toggle${isExpanded?' expanded':''}">▶</span><div class="cov-file-name">${_esc(dir)}/</div></div>
          <div class="cov-file-metric ${_covClass(agg.stmts?.pct,false)}">${_metricText(agg.stmts)}</div>
          <div class="cov-file-metric ${_covClass(agg.branches?.pct,false)}">${_metricText(agg.branches)}</div>
          <div class="cov-file-metric ${_covClass(agg.fns?.pct,false)}">${_metricText(agg.fns)}</div>
          <div class="cov-file-metric ${_covClass(agg.lines?.pct,false)}">${_metricText(agg.lines)}</div>
        </div>`;
        const fileRows = isExpanded ? dirFiles.map(_covFileRow).join('') : '';
        return folderRow + fileRows;
      }).join('');
      rowsEl.innerHTML = html;

      rowsEl.querySelectorAll('.cov-folder-row').forEach((row) => {
        row.addEventListener('click', () => {
          const dir = row.dataset.folder;
          if (_covExpandedFolders.has(dir)) { _covExpandedFolders.delete(dir); }
          else { _covExpandedFolders.add(dir); }
          _renderCovFiles(_lastCovFiles);
        });
      });
    } else {
      rowsEl.innerHTML = sorted.map(_covFileRow).join('');
    }

    rowsEl.querySelectorAll('.cov-file-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.classList.contains('cov-row-action')) { return; }
        _vscode.postMessage({ type: 'open-file', filePath: row.dataset.path });
      });
    });
    rowsEl.querySelectorAll('.cov-row-action').forEach((btn) => {
      btn.addEventListener('click', () => {
        _vscode.postMessage({ type: 'open-file', filePath: btn.dataset.path });
      });
    });

    _updateSortIcons();
  }

  // ── Project switcher ─────────────────────────────────────────────────────────

  const STATE_LABEL = { running: '● running', watching: '● live', discovering: '⟳ discovering', idle: '' };

  function _projectStateHtml(p) {
    const label = STATE_LABEL[p.state] ?? '';
    const prog  = p.state === 'running' && p.progress ? ` ${p.progress.completed}/${p.progress.total}` : '';
    return label ? `<span class="project-dot state-${_esc(p.state)}">${_esc(label)}${_esc(prog)}</span>` : '';
  }

  function _projectCountsHtml(p) {
    if (!p.passed && !p.failed) { return ''; }
    return `<span class="status-passed">✓${p.passed}</span>` + (p.failed ? ` <span class="status-failed">✗${p.failed}</span>` : '');
  }

  function renderProjects(projects) {
    if (Array.isArray(projects)) { _projects = projects; }
    const box = _q('projectSwitcher');
    if (!box) { return; }
    box.classList.toggle('hidden', _projects.length < 2);
    if (_projects.length < 2) { return; }
    const cur = _projects.find((p) => p.selected) ?? _projects[0];
    _q('projectName').textContent = cur.name;
    _q('projectName').title = cur.relPath || cur.name;
    _q('projectState').innerHTML = _projectStateHtml(cur);
    _q('projectCounts').innerHTML = _projectCountsHtml(cur);
    const menu = _q('projectMenu');
    menu.classList.toggle('hidden', !_menuOpen);
    if (!_menuOpen) { return; }
    menu.innerHTML = _projects.map((p) => `
      <div class="project-item${p.selected ? ' selected' : ''}" role="option" data-project-id="${_esc(p.id)}" title="${_esc(p.id)}">
        <span class="project-item-name">${p.selected ? '✓ ' : ''}${_esc(p.name)}</span>
        <span class="project-item-meta">${_esc(p.framework)}${p.relPath ? ' · ' + _esc(p.relPath) : ''}</span>
        <span class="project-item-state">${_projectStateHtml(p)} ${_projectCountsHtml(p)}</span>
      </div>`).join('');
    menu.querySelectorAll('.project-item').forEach((row) => {
      row.addEventListener('click', () => {
        _menuOpen = false;
        menu.classList.add('hidden');
        _vscode.postMessage({ type: 'select-project', id: row.dataset.projectId });
      });
    });
  }

  // ── View object ─────────────────────────────────────────────────────────────

  const TestListView = {

    mount(container, vscode, payload) {
      _container        = container;
      _vscode           = vscode;
      _totalFiles       = 0;
      _completedFiles   = 0;
      _failedDuringRun  = 0;
      _runStartTime     = 0;
      _isPartialRerun   = false;
      _sessionState     = 'idle';
      _showFailuresOnly = false;
      _showFolderView   = false;
      _coverageThresholds = { red: 50, amber: 80 };
      _activeTab        = 'tests';
      _metricMode       = 'pct';
      _sortCol          = 'lines';
      _sortAsc          = true;
      _lastCovFiles     = [];
      _lastCovTotals    = null;
      _statusFilter     = 'all';
      _runningTests     = 0;
      _covSearchQuery   = '';
      _covFolderView    = false;
      _covExpandedFolders = new Set();

      container.innerHTML = TEMPLATE;
      _menuOpen = false;
      _q('projectCurrent').addEventListener('click', () => { _menuOpen = !_menuOpen; renderProjects(); });
      _q('pythonEnv').addEventListener('click', () => _vscode.postMessage({ type: 'select-python' }));
      renderProjects(payload && payload.projects);

      _list = new TestListLayout(_q('testList'), vscode, { showTimelineButton: true, multiSelect: true });
      _list.onMultiChange = _updateMultiBar;

      // ── Ignored tests (until Stop) ──────────────────────────────────────────
      _q('btnShowIgnored').addEventListener('click', () => {
        _applyStatusFilter(_statusFilter === 'ignored' ? 'all' : 'ignored');
        _updateIgnoreBar();
      });
      _q('btnUnignoreAll').addEventListener('click', () => vscode.postMessage({ type: 'unignore-all' }));
      const _picked = () => { const ids = _list.multiIds(); _list.clearMulti(); return ids; };
      _q('btnMultiIgnore').addEventListener('click', () => vscode.postMessage({ type: 'ignore', ids: _picked(), on: true }));
      _q('btnMultiUnignore').addEventListener('click', () => vscode.postMessage({ type: 'ignore', ids: _picked(), on: false }));
      _q('btnMultiRunOnly').addEventListener('click', () => vscode.postMessage({ type: 'run-only', ids: _picked() }));
      _q('btnMultiClear').addEventListener('click', () => _list.clearMulti());

      // ── Restore persisted UI state ──────────────────────────────────────────
      const searchInput     = _q('searchInput');
      const searchClear     = _q('searchClear');
      const btnFailuresOnly = _q('btnFailuresOnly');
      const btnFolderView   = _q('btnFolderView');

      const saved = vscode.getState();
      if (saved) {
        if (saved.query) {
          searchInput.value = saved.query;
          searchClear.classList.add('visible');
          _list.setQuery(saved.query);
        }
        if (saved.showFailuresOnly) {
          _showFailuresOnly = true;
          btnFailuresOnly.dataset.active = 'true';
          btnFailuresOnly.title = 'Show all tests';
          _list.setFailuresOnly(true);
        }
        if (saved.showFolderView) {
          _showFolderView = true;
          btnFolderView.dataset.active = 'true';
          btnFolderView.title = 'Switch to flat list';
          _list.setFolderView(true);
        }
        // A saved 'running' filter waits for the init message's count (0 → back to 'all').
        if (saved.statusFilter && saved.statusFilter !== 'all') {
          _statusFilter = saved.statusFilter;
          _list.setStatusFilter(saved.statusFilter);
          const sel = _q('statusFilter');
          if (sel) { sel.value = saved.statusFilter; }
          _container.querySelectorAll('.summary-cell[data-filter]').forEach((cell) => {
            cell.dataset.active = String(cell.dataset.filter === saved.statusFilter);
          });
        }
      }

      // ── Nav tabs ────────────────────────────────────────────────────────────
      _q('tabTests').addEventListener('click',    () => _switchTab('tests'));
      _q('tabCoverage').addEventListener('click', () => _switchTab('coverage'));

      // ── Coverage panel controls ──────────────────────────────────────────
      _q('covTogglePct').addEventListener('click', () => {
        _metricMode = 'pct';
        _q('covTogglePct').dataset.active = 'true';
        _q('covToggleNM').dataset.active  = 'false';
        _rerenderCoverage();
      });
      _q('covToggleNM').addEventListener('click', () => {
        _metricMode = 'nm';
        _q('covTogglePct').dataset.active = 'false';
        _q('covToggleNM').dataset.active  = 'true';
        _rerenderCoverage();
      });

      // ── Coverage search + folder view ────────────────────────────────────────
      _q('covSearchInput').addEventListener('input', () => {
        const q = _q('covSearchInput').value;
        _q('covSearchClear').classList.toggle('visible', q.length > 0);
        _covSearchQuery = q;
        _renderCovFiles(_lastCovFiles);
      });
      _q('covSearchClear').addEventListener('click', () => {
        _q('covSearchInput').value = '';
        _q('covSearchClear').classList.remove('visible');
        _covSearchQuery = '';
        _renderCovFiles(_lastCovFiles);
      });
      _q('covBtnFolderView').addEventListener('click', () => {
        _covFolderView = !_covFolderView;
        _q('covBtnFolderView').dataset.active = String(_covFolderView);
        if (_covFolderView) {
          // Pre-expand all folders
          (_lastCovFiles ?? []).forEach((f) => { _covExpandedFolders.add(_dirname(f.filePath) || '.'); });
        }
        _renderCovFiles(_lastCovFiles);
      });

      _q('covTableHeader').addEventListener('click', (e) => {
        const col = e.target.closest('[data-col]')?.dataset.col;
        if (!col || col === 'file') { return; }
        if (_sortCol === col) { _sortAsc = !_sortAsc; }
        else { _sortCol = col; _sortAsc = true; }
        _renderCovFiles(_lastCovFiles);
      });

      // ── Search ──────────────────────────────────────────────────────────────
      searchInput.addEventListener('input', () => {
        const q = searchInput.value;
        searchClear.classList.toggle('visible', q.length > 0);
        _list.setQuery(q);
        _saveUiState(searchInput);
      });
      searchClear.addEventListener('click', () => {
        searchInput.value = '';
        searchClear.classList.remove('visible');
        _list.setQuery('');
        _saveUiState(searchInput);
      });

      // ── Status filter (dropdown + clickable summary cells) ───────────────────
      _q('statusFilter').addEventListener('change', (e) => _applyStatusFilter(e.target.value));
      _container.querySelectorAll('.summary-cell[data-filter]').forEach((cell) => {
        cell.addEventListener('click', () => _applyStatusFilter(cell.dataset.filter));
      });

      // ── Action buttons ───────────────────────────────────────────────────────
      _q('btnStart').addEventListener('click', () => {
        _q('btnStart').disabled    = true;
        _q('btnStart').textContent = '⟳ Starting…';
        vscode.postMessage({ type: 'cmd', command: 'start' });
      });
      _q('btnRerun').addEventListener('click',   () => vscode.postMessage({ type: 'cmd', command: 'start' }));
      function _wireStopBtn(id, defaultLabel) {
        const btn = _q(id);
        function _update(shift) {
          btn.textContent = shift ? '🗑 Clear Cache & Stop' : defaultLabel;
          btn.classList.toggle('danger', !!shift);
        }
        function _onMove(e) { _update(e.shiftKey); }
        btn.addEventListener('mouseenter', (e) => { _update(e.shiftKey); btn.addEventListener('mousemove', _onMove); });
        btn.addEventListener('mouseleave', ()  => { _update(false);      btn.removeEventListener('mousemove', _onMove); });
        btn.addEventListener('click',      (e) => vscode.postMessage({ type: 'cmd', command: e.shiftKey ? 'stopAndClearCache' : 'stop' }));
      }
      _wireStopBtn('btnStop',    '⏹ Stop');
      _wireStopBtn('btnStopRun', '⏹ Stop Testing');

      // ── List toolbar ─────────────────────────────────────────────────────────
      _q('btnCollapseAll').addEventListener('click', () => _list.collapseAll());
      _q('btnExpandAll').addEventListener('click',   () => _list.expandAll());

      btnFailuresOnly.addEventListener('click', () => {
        _showFailuresOnly = !_showFailuresOnly;
        btnFailuresOnly.dataset.active = String(_showFailuresOnly);
        btnFailuresOnly.title = _showFailuresOnly ? 'Show all tests' : 'Show failures only';
        _list.setFailuresOnly(_showFailuresOnly);
        _saveUiState(searchInput);
      });

      btnFolderView.addEventListener('click', () => {
        _showFolderView = !_showFolderView;
        btnFolderView.dataset.active = String(_showFolderView);
        btnFolderView.title = _showFolderView ? 'Switch to flat list' : 'Toggle folder view';
        _list.setFolderView(_showFolderView);
        _saveUiState(searchInput);
      });

      // ── Restore from payload (e.g. returning from timeline mode) ─────────────
      if (payload && payload.thresholds)         { LiveTestUtils.setThresholds(payload.thresholds); }
      if (payload && payload.coverageThresholds) { _coverageThresholds = payload.coverageThresholds; }
      if (payload && payload.files) {
        _list.setData(payload.files);
        updateSummary(payload.total, payload.passed, payload.failed, null);
        _updateListCount();
        applySessionState(payload.sessionActive ? 'watching' : 'idle');
      }
      if (payload && payload.coverageTotals) {
        updateCoverage(payload.coverageTotals, payload.coverageFiles ?? []);
      }
    },

    unmount() {
      _clearRunTimer();
      _list      = null;
      _container = null;
    },

    onMessage(msg) {
      switch (msg.type) {

        case 'projects':
          renderProjects(msg.projects);
          break;

        case 'python-env':
          renderPythonEnv(msg.env ?? null);
          break;

        case 'init':
          if (msg.projects) { renderProjects(msg.projects); }
          renderPythonEnv(msg.pythonEnv ?? null);
          LiveTestUtils.setThresholds(msg.thresholds);
          if (msg.coverageThresholds) { _coverageThresholds = msg.coverageThresholds; }
          _list.setData(msg.files ?? []);
          updateSummary(msg.total, msg.passed, msg.failed, null);
          _setRunningCount(msg.runningTests ?? 0, !!msg.running);
          if (msg.total == null) { const d = _q('summaryDuration'); if (d) { d.style.display = 'none'; d.textContent = ''; } }
          _updateListCount();
          if (msg.selection) { _list.setSelected(msg.selection.fileId, msg.selection.nodeId); }
          if (msg.coverageTotals) { updateCoverage(msg.coverageTotals, msg.coverageFiles ?? []); }
          if (msg.isDiscovering) {
            _discoveryTotal = msg.discoveryTotal ?? 0;
            applySessionState('discovering');
            _applyDiscoveryProgress(msg.discoveryDone ?? 0, _discoveryTotal);
          } else if (msg.running) {
            // A project shown while its run is in flight (switched to from the background).
            _totalFiles = msg.running.total ?? 0;
            _completedFiles = msg.running.completed ?? 0;
            _failedDuringRun = msg.running.failed ?? 0;
            _runStartTime = Date.now();
            _q('runProgress').textContent = `Running — ${_completedFiles} / ${_totalFiles} files`;
            _q('runProgress').classList.add('visible');
            applySessionState('running');
          } else {
            _q('runProgress').classList.remove('visible');
            applySessionState(msg.sessionActive ? 'watching' : 'idle');
          }
          break;

        case 'session-started':
          applySessionState('watching');
          { const cs = _q('coverageSection'); if (cs) { cs.classList.remove('hidden'); } }
          break;

        case 'session-stopped':
          // Stop ends the run in flight without a 'run-finished': end its timer here.
          _clearRunTimer();
          _runStartTime = 0;
          { const rp = _q('runProgress'); if (rp) { rp.classList.remove('visible'); } }
          applySessionState('idle');
          _setRunningCount(msg.runningTests, false);
          { const cs = _q('coverageSection'); if (cs) { cs.classList.add('hidden'); } }
          ['covStmts','covBranch','covFns','covLines',
           'covTotalStmts','covTotalBranch','covTotalFns','covTotalLines'].forEach((id) => {
            const el = _q(id); if (el) { el.textContent = '—'; el.className = 'value'; }
          });
          _lastCovFiles = [];
          _lastCovTotals = null;
          _renderCovFiles([]);
          break;

        case 'store-cleared':
          _list.setData([]);
          _updateListCount();
          updateSummary(null, null, null, null);
          _setRunningCount(0, false);
          { const d = _q('summaryDuration'); if (d) { d.style.display = 'none'; d.textContent = ''; } }
          break;

        case 'run-started':
          _totalFiles      = msg.fileCount ?? 0;
          _completedFiles  = 0;
          _failedDuringRun = 0;
          _clearRunTimer();
          _runStartTime    = Date.now();
          _startRunTimer();
          _isPartialRerun  = false;
          applySessionState('running');
          _setRunningCount(undefined, true);
          updateSummary(null, null, null, null);
          _q('summaryDuration').style.display = 'none';
          if (msg.files) { _list.setData(msg.files); _updateListCount(); }
          break;

        case 'run-finished':
          _clearRunTimer();
          _q('runProgress').classList.remove('visible');
          _runStartTime = 0;
          applySessionState(msg.sessionActive !== false ? 'watching' : 'idle');
          updateSummary(msg.total, msg.passed, msg.failed, msg.totalDuration);
          _setRunningCount(msg.runningTests, false);
          if (msg.failed > 0 && !_isPartialRerun) { _list.scrollToFirstFailure(); }
          _isPartialRerun = true;
          break;

        case 'files-rerunning':
          _isPartialRerun = true;
          _list.markFilesRunning(msg.fileIds, msg.nodeId);
          _setRunningCount(msg.runningTests, true);
          break;

        case 'file-started':
          _list.updateFile({ fileId: msg.fileId, filePath: msg.filePath, name: msg.name, status: 'running', suites: [] });
          _updateListCount();
          break;

        case 'full-file-result': {
          _list.updateFile(msg.file);
          _updateIgnoreBar();
          updateSummary(msg.total, msg.passed, msg.failed, null);
          break;
        }

        case 'batch-file-results': {
          // Progress is NOT counted here: the extension sends 'run-progress'
          // with totals across every run in flight (a save during the full
          // suite used to push this past 100%, e.g. "61 / 58").
          _list.updateFiles(msg.files ?? []);
          updateSummary(msg.total, msg.passed, msg.failed, null);
          _setRunningCount(msg.runningTests);
          _updateIgnoreBar();
          break;
        }

        case 'run-progress': {
          _totalFiles     = msg.total ?? 0;
          _completedFiles = msg.completed ?? 0;
          _failedDuringRun = msg.failed ?? 0;
          _startRunTimer();
          break;
        }

        case 'scope-changed':
          _list.setSelected(msg.fileId, msg.nodeId);
          break;

        case 'discovery-started':
          _discoveryTotal = msg.total;
          // A run or a live session keeps its buttons; Start waits for the discovery itself.
          if (_sessionState === 'idle' || _sessionState === 'discovering') { applySessionState('discovering'); }
          break;

        case 'discovery-progress':
          _applyDiscoveryProgress(msg.discovered, msg.fileTotal);
          if (msg.files && msg.files.length > 0) { _list.appendFiles(msg.files); _updateListCount(); }
          updateSummary(msg.total, msg.passed, msg.failed, null);
          break;

        case 'discovery-complete':
          // Only the discovery ends: a run that started meanwhile keeps showing.
          if (_sessionState === 'discovering') { applySessionState('idle'); }
          break;

        case 'discovery-file-removed':
          if (msg.fileId) { _list.removeFile(msg.fileId); _updateListCount(); }
          break;

        case 'source-scan-progress': {
          const sec = _q('coverageSection');
          const st  = _q('coverageStatus');
          if (sec) { sec.classList.remove('hidden'); }
          if (st)  { st.textContent = `Scanning ${msg.scanned}/${msg.total}`; }
          break;
        }

        case 'source-scan-done': {
          const st2 = _q('coverageStatus');
          if (st2) { st2.textContent = ''; }
          break;
        }

        case 'coverage-updated':
          updateCoverage(msg.totals, msg.files ?? []);
          break;

        case 'tracing-progress': {
          const watchEl   = _q('watchIndicator');
          const tracingEl = _q('tracingIndicator');
          if (!watchEl || !tracingEl) { break; }
          if (msg.done) {
            tracingEl.classList.add('hidden');
            if (_sessionState === 'watching') { watchEl.classList.remove('hidden'); }
          } else {
            watchEl.classList.add('hidden');
            tracingEl.querySelector('.tracing-label').textContent = `tracing ${msg.completed}/${msg.total}`;
            tracingEl.classList.remove('hidden');
          }
          break;
        }
      }
    },
  };

  window.TestListView = TestListView;
})();
