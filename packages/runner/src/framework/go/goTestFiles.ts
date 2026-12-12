/**
 * Static reading of Go test files (`*_test.go`), without Go.
 *
 * A small tokenizer (comments, interpreted / raw strings, runes) and a
 * scanner over it find what `go test` will run, so the Explorer, the gutter
 * and the result mapping know each test's file and line before anything runs:
 *
 *  - top-level `func TestXxx(t *testing.T)`, `func FuzzXxx(f *testing.F)`
 *    and `func ExampleXxx()` with an `// Output:` comment (the only examples
 *    `go test` runs); benchmarks are listed but never run (`-bench` only);
 *  - subtests: `x.Run("literal", …)` calls inside a test, nested by the
 *    call they sit in, named the way Go names them (spaces → `_`,
 *    repeats → `#01`); a `Run` whose name is not a plain string literal
 *    marks the test as having dynamic subtests (table-driven tests: the
 *    names come with the results);
 *  - testify suites: `suite.Run(t, new(S))` / `&S{}` / `S{}` — the `Test*`
 *    methods of `S` are the subtests (methods of any file of the package);
 *  - `TestMain` (not a test; it decides how the package runs).
 *
 * gofmt'd code is the norm; anything the scanner does not understand yields
 * what it understood so far, and the results fill in the rest.
 */

export type GoTestKind = 'test' | 'fuzz' | 'example' | 'benchmark';

export interface GoSubtest {
  /** Go's name for this level (`one_plus_one`, `neg#01`). */
  name: string;
  /** 1-based line of the `Run` call. */
  line: number;
  children: GoSubtest[];
  /** Has `Run` calls whose names only exist at run time. */
  dynamic: boolean;
}

export interface GoTestFunc {
  name: string;
  /** 1-based line of the `func`. */
  line: number;
  kind: GoTestKind;
  subtests: GoSubtest[];
  /** Has `Run` calls whose names only exist at run time. */
  dynamic: boolean;
  /** testify: the suite type this test runs (`suite.Run(t, new(S))`). */
  suiteType?: string;
}

export interface GoMethod {
  name: string;
  line: number;
  subtests: GoSubtest[];
  dynamic: boolean;
}

export interface GoTestFileInfo {
  /** The `package` clause (`calc` or `calc_test`). */
  packageName: string;
  tests: GoTestFunc[];
  /** Methods named `Test*` by receiver type (testify suite methods). */
  methods: Map<string, GoMethod[]>;
  /** The file declares `func TestMain(m *testing.M)`. */
  testMain?: { line: number };
}

type TokKind = 'ident' | 'string' | 'rune' | 'number' | 'punct' | 'comment';
export interface Tok { kind: TokKind; text: string; line: number; value?: string; /** Offset in the source. */ pos: number }

/** Go source → tokens (comments kept: example output comments matter). */
export function tokenizeGo(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      const stop = end < 0 ? n : end;
      toks.push({ kind: 'comment', text: src.slice(i, stop), line, pos: i });
      i = stop;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      const text = src.slice(i, stop);
      toks.push({ kind: 'comment', text, line, pos: i });
      for (const ch of text) { if (ch === '\n') { line++; } }
      i = stop;
      continue;
    }
    if (c === '"') {
      const start = i;
      const startLine = line;
      i++;
      while (i < n && src[i] !== '"' && src[i] !== '\n') { i += src[i] === '\\' ? 2 : 1; }
      i++;
      const text = src.slice(start, Math.min(i, n));
      toks.push({ kind: 'string', text, line: startLine, value: unquote(text), pos: start });
      continue;
    }
    if (c === '`') {
      const end = src.indexOf('`', i + 1);
      const stop = end < 0 ? n : end + 1;
      const text = src.slice(i, stop);
      toks.push({ kind: 'string', text, line, value: text.slice(1, -1).replace(/\r/g, ''), pos: i });
      for (const ch of text) { if (ch === '\n') { line++; } }
      i = stop;
      continue;
    }
    if (c === "'") {
      const start = i;
      i++;
      while (i < n && src[i] !== "'" && src[i] !== '\n') { i += src[i] === '\\' ? 2 : 1; }
      i++;
      toks.push({ kind: 'rune', text: src.slice(start, i), line, pos: start });
      continue;
    }
    if (/[A-Za-z_À-￿]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_À-￿]/.test(src[i])) { i++; }
      toks.push({ kind: 'ident', text: src.slice(start, i), line, pos: start });
      continue;
    }
    if (/[0-9]/.test(c)) {
      const start = i;
      while (i < n && /[0-9A-Za-z_.]/.test(src[i])) { i++; }
      toks.push({ kind: 'number', text: src.slice(start, i), line, pos: start });
      continue;
    }
    toks.push({ kind: 'punct', text: c, line, pos: i });
    i++;
  }
  return toks;
}

/** The value of a Go interpreted string literal (`"a\tb"`); unknown escapes are kept as written. */
export function unquote(lit: string): string {
  const body = lit.replace(/^"/, '').replace(/"$/, '');
  return body.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{3}|.)/g, (m, e: string) => {
    switch (e[0]) {
      case 'n': return e.length === 1 ? '\n' : m;
      case 't': return e.length === 1 ? '\t' : m;
      case 'r': return e.length === 1 ? '\r' : m;
      case 'a': return '\x07';
      case 'b': return '\b';
      case 'f': return '\f';
      case 'v': return '\v';
      case '\\': return '\\';
      case '"': return '"';
      case "'": return "'";
      case 'x': return String.fromCharCode(parseInt(e.slice(1), 16));
      case 'u': case 'U': return String.fromCodePoint(parseInt(e.slice(1), 16));
      default: return /^[0-7]{3}$/.test(e) ? String.fromCharCode(parseInt(e, 8)) : m;
    }
  });
}

/**
 * A subtest name as Go's testing package rewrites it: white space → `_`,
 * unprintable characters → their escape (`\x01`). Repeats are numbered by
 * the caller (`#01`).
 */
export function goSubtestName(literal: string): string {
  let out = '';
  for (const ch of literal) {
    const cp = ch.codePointAt(0)!;
    if (/\s/u.test(ch) || cp === 0x85) { out += '_'; continue; }
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp < 0xa0)) {
      out += cp < 0x100 ? `\\x${cp.toString(16).padStart(2, '0')}` : `\\u${cp.toString(16).padStart(4, '0')}`;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Go's rule for test / fuzz / example / benchmark names: the prefix, then nothing or not a lower-case letter. */
export function hasTestPrefix(name: string, prefix: string): boolean {
  if (!name.startsWith(prefix)) { return false; }
  if (name.length === prefix.length) { return true; }
  const next = name.slice(prefix.length).charAt(0);
  return !(next.toLowerCase() === next && next.toUpperCase() !== next);
}

const OUTPUT_COMMENT_RE = /^\/\/\s*(unordered output|output):/i;

/** Numbers repeated names the way Go does: the second `x` becomes `x#01`, an empty name `#00`. */
function numberRepeats(list: GoSubtest[]): void {
  const seen = new Map<string, number>();
  for (const s of list) {
    const base = s.name;
    const count = seen.get(base);
    if (count === undefined) {
      seen.set(base, 0);
      if (base === '') { s.name = '#00'; seen.set(base, 1); }
    } else {
      s.name = `${base}#${String(count + (base === '' ? 0 : 1)).padStart(2, '0')}`;
      seen.set(base, count + 1);
    }
  }
  for (const s of list) { numberRepeats(s.children); }
}

/** The tests, suite methods and TestMain of one `_test.go` file. Never throws. */
export function scanGoTestFile(source: string): GoTestFileInfo {
  const info: GoTestFileInfo = { packageName: '', tests: [], methods: new Map() };
  let toks: Tok[];
  try { toks = tokenizeGo(source); } catch { return info; }
  const code = toks.filter((t) => t.kind !== 'comment');
  const comments = toks.filter((t) => t.kind === 'comment');

  const pkgAt = code.findIndex((t) => t.kind === 'ident' && t.text === 'package');
  if (pkgAt >= 0 && code[pkgAt + 1]?.kind === 'ident') { info.packageName = code[pkgAt + 1].text; }

  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const t = code[i];
    if (t.kind === 'punct') {
      if (t.text === '{') { depth++; } else if (t.text === '}') { depth = Math.max(0, depth - 1); }
      continue;
    }
    if (depth !== 0 || t.kind !== 'ident' || t.text !== 'func') { continue; }
    try {
      const fn = readFunc(code, i);
      if (!fn) { continue; }
      i = fn.bodyEnd; // the body's braces are balanced: depth stays 0
      classify(fn, code, comments, info);
    } catch {
      // keep what was found so far
    }
  }
  for (const t of info.tests) { numberRepeats(t.subtests); }
  for (const ms of info.methods.values()) { for (const m of ms) { numberRepeats(m.subtests); } }
  return info;
}

interface FuncDecl {
  name: string;
  line: number;
  receiverType?: string;
  /** Tokens of the parameter list (between its parens). */
  params: Tok[];
  /** Index of the body's `{` (−1 for a declaration without body). */
  bodyStart: number;
  /** Index of the body's closing `}` (or the last header token). */
  bodyEnd: number;
}

function readFunc(code: Tok[], at: number): FuncDecl | undefined {
  let i = at + 1;
  let receiverType: string | undefined;
  if (code[i]?.text === '(') {
    const close = matching(code, i, '(', ')');
    const recv = code.slice(i + 1, close).filter((t) => t.kind === 'ident');
    // `(s *Suite)`, `(Suite)`, `(s *Suite[T])`: the type is the identifier after the name (or the only one).
    let bracket = code.slice(i + 1, close).findIndex((t) => t.text === '[');
    if (bracket < 0) { bracket = Infinity; }
    const beforeBracket = code.slice(i + 1, close).slice(0, bracket).filter((t) => t.kind === 'ident');
    receiverType = (beforeBracket.length > 0 ? beforeBracket[beforeBracket.length - 1] : recv[recv.length - 1])?.text;
    i = close + 1;
  }
  const nameTok = code[i];
  if (nameTok?.kind !== 'ident') { return undefined; }
  i++;
  if (code[i]?.text === '[') { i = matching(code, i, '[', ']') + 1; } // type parameters
  if (code[i]?.text !== '(') { return undefined; }
  const pClose = matching(code, i, '(', ')');
  const params = code.slice(i + 1, pClose);
  // The body is the first `{` after the parameters at bracket depth 0 (results of test functions are empty).
  let j = pClose + 1;
  let paren = 0;
  while (j < code.length) {
    const tt = code[j].text;
    if (tt === '(' || tt === '[') { paren++; } else if (tt === ')' || tt === ']') { paren--; } else if (paren === 0 && tt === '{') { break; }
    // A declaration without body (assembly-backed) ends at a new top-level line.
    if (paren === 0 && code[j].line > code[pClose].line && code[j].kind === 'ident' && (code[j].text === 'func' || code[j].text === 'var' || code[j].text === 'type' || code[j].text === 'const')) {
      return { name: nameTok.text, line: nameTok.line, receiverType, params, bodyStart: -1, bodyEnd: j - 1 };
    }
    j++;
  }
  if (j >= code.length) { return undefined; }
  const end = matching(code, j, '{', '}');
  return { name: nameTok.text, line: code[at].line, receiverType, params, bodyStart: j, bodyEnd: end };
}

/** Index of the token closing the bracket opened at `at` (or the last token). */
function matching(code: Tok[], at: number, open: string, close: string): number {
  let d = 0;
  for (let k = at; k < code.length; k++) {
    if (code[k].text === open) { d++; } else if (code[k].text === close) { d--; if (d === 0) { return k; } }
  }
  return code.length - 1;
}

function paramsMention(params: Tok[], typeName: string): boolean {
  // `t *testing.T`, `t *T` (dot import)
  return params.some((p, k) => p.kind === 'ident' && p.text === typeName && (params[k - 1]?.text === '.' || params[k - 1]?.text === '*'));
}

function classify(fn: FuncDecl, code: Tok[], comments: Tok[], info: GoTestFileInfo): void {
  if (fn.receiverType) {
    if (!hasTestPrefix(fn.name, 'Test') || fn.bodyStart < 0) { return; }
    const body = readBody(code, fn.bodyStart, fn.bodyEnd);
    const list = info.methods.get(fn.receiverType) ?? [];
    list.push({ name: fn.name, line: fn.line, subtests: body.subtests, dynamic: body.dynamic });
    info.methods.set(fn.receiverType, list);
    return;
  }
  if (fn.name === 'TestMain' && paramsMention(fn.params, 'M')) {
    info.testMain = { line: fn.line };
    return;
  }
  let kind: GoTestKind | undefined;
  if (hasTestPrefix(fn.name, 'Test') && paramsMention(fn.params, 'T')) { kind = 'test'; }
  else if (hasTestPrefix(fn.name, 'Fuzz') && paramsMention(fn.params, 'F')) { kind = 'fuzz'; }
  else if (hasTestPrefix(fn.name, 'Benchmark') && paramsMention(fn.params, 'B')) { kind = 'benchmark'; }
  else if (hasTestPrefix(fn.name, 'Example') && fn.params.length === 0 && fn.bodyStart >= 0) {
    const from = code[fn.bodyStart].line;
    const to = code[fn.bodyEnd].line;
    // Only examples with an output comment run under `go test`.
    if (comments.some((c) => c.line >= from && c.line <= to && OUTPUT_COMMENT_RE.test(c.text))) { kind = 'example'; }
  }
  if (!kind) { return; }
  const body = fn.bodyStart >= 0 && kind !== 'benchmark' ? readBody(code, fn.bodyStart, fn.bodyEnd) : { subtests: [], dynamic: false };
  info.tests.push({ name: fn.name, line: fn.line, kind, subtests: body.subtests, dynamic: body.dynamic, suiteType: body.suiteType });
}

/** `Run` calls inside a body, nested by the call (and its function literal) they sit in. */
function readBody(code: Tok[], start: number, end: number): { subtests: GoSubtest[]; dynamic: boolean; suiteType?: string } {
  const root: GoSubtest = { name: '', line: 0, children: [], dynamic: false };
  /** Open `Run(` calls: the subtest and the paren depth its argument list opened at. */
  const stack: { node: GoSubtest; paren: number }[] = [];
  let paren = 0;
  let suiteType: string | undefined;
  for (let k = start + 1; k < end; k++) {
    const t = code[k];
    if (t.text === '(') { paren++; continue; }
    if (t.text === ')') {
      while (stack.length > 0 && stack[stack.length - 1].paren === paren) { stack.pop(); }
      paren--;
      continue;
    }
    if (!(t.kind === 'ident' && t.text === 'Run' && code[k - 1]?.text === '.' && code[k + 1]?.text === '(')) { continue; }
    const receiver = code[k - 2];
    const parent = stack.length > 0 ? stack[stack.length - 1].node : root;
    // testify: suite.Run(t, new(S)) / suite.Run(t, &S{…}) / suite.Run(t, S{…})
    if (receiver?.kind === 'ident' && receiver.text === 'suite') {
      const args = code.slice(k + 2, Math.min(end, k + 12));
      const comma = args.findIndex((a) => a.text === ',');
      const rest = comma >= 0 ? args.slice(comma + 1) : [];
      if (rest[0]?.text === 'new' && rest[1]?.text === '(' && rest[2]?.kind === 'ident') { suiteType = lastIdent(rest.slice(2), ')'); }
      else if (rest[0]?.text === '&' && rest[1]?.kind === 'ident') { suiteType = lastIdent(rest.slice(1), '{'); }
      else if (rest[0]?.kind === 'ident') { suiteType = lastIdent(rest, '{'); }
      continue;
    }
    const nameTok = code[k + 2];
    const after = code[k + 3];
    if (nameTok?.kind === 'string' && after?.text === ',') {
      const node: GoSubtest = { name: goSubtestName(nameTok.value ?? ''), line: t.line, children: [], dynamic: false };
      parent.children.push(node);
      stack.push({ node, paren: paren + 1 });
    } else {
      parent.dynamic = true;
      // Its body's own Run calls belong to the dynamic subtests — not shown statically.
      stack.push({ node: { name: '', line: t.line, children: [], dynamic: true }, paren: paren + 1 });
    }
  }
  return { subtests: root.children, dynamic: root.dynamic, suiteType };
}

/** `pkg.Type` / `Type` before `stop` → `Type`. */
function lastIdent(toks: Tok[], stop: string): string | undefined {
  let last: string | undefined;
  for (const t of toks) {
    if (t.text === stop || t.text === ',' || t.text === ')') { break; }
    if (t.kind === 'ident') { last = t.text; }
  }
  return last;
}
