/**
 * Go coverage profiles (`-coverprofile`, text) → istanbul-shaped coverage,
 * the shape the extension's coverage store reads for every framework.
 *
 *   mode: set
 *   example.com/m/calc/calc.go:6.2,6.11 1 1
 *   ^ file (import path + name)  ^ start.col,end.col  ^ statements  ^ count
 *
 * Totals equal `go tool cover -func`: a block of N statements becomes N
 * istanbul statements over the block's range (Go counts statements, not
 * blocks). Functions come from the source (each `func` with a body: hit when
 * a block inside it ran), as `go tool cover -func` lists them. Go measures
 * no branches. A block reported twice (`-coverpkg`: once per test package)
 * is merged as Go merges profiles: the higher count in `set` mode, the sum
 * otherwise.
 */
import * as fs from 'fs';
import * as path from 'path';
import { tokenizeGo } from './goTestFiles';

interface Loc { line: number; column: number }
interface Range { start: Loc; end: Loc }

/** One file of an istanbul coverage map (as the extension's IstanbulFileCoverage). */
export interface GoIstanbulFile {
  path: string;
  statementMap: Record<string, Range>;
  fnMap: Record<string, { name: string; decl: Range; loc: Range; line: number }>;
  branchMap: Record<string, never>;
  s: Record<string, number>;
  f: Record<string, number>;
  b: Record<string, never>;
}

export interface GoProfileBlock {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  stmts: number;
  count: number;
}

export interface GoProfile {
  mode: 'set' | 'count' | 'atomic';
  /** Profile file name (`import/path/file.go`) → its blocks, merged, in source order. */
  files: Map<string, GoProfileBlock[]>;
}

const LINE_RE = /^(.+):(\d+)\.(\d+),(\d+)\.(\d+) (\d+) (\d+)$/;

/** Parses (and merges) one or more text profiles. */
export function parseGoProfile(...texts: string[]): GoProfile {
  let mode: GoProfile['mode'] = 'set';
  const blocks = new Map<string, Map<string, GoProfileBlock>>();
  for (const text of texts) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) { continue; }
      const m = /^mode: (\w+)/.exec(line);
      if (m) { if (m[1] === 'count' || m[1] === 'atomic' || m[1] === 'set') { mode = m[1]; } continue; }
      const b = LINE_RE.exec(line);
      if (!b) { continue; }
      const [, file, sl, sc, el, ec, n, c] = b;
      const key = `${sl}.${sc},${el}.${ec}`;
      let ofFile = blocks.get(file);
      if (!ofFile) { ofFile = new Map(); blocks.set(file, ofFile); }
      const count = Number(c);
      const prev = ofFile.get(key);
      if (prev) {
        prev.count = mode === 'set' ? Math.max(prev.count, count) : prev.count + count;
      } else {
        ofFile.set(key, { startLine: Number(sl), startCol: Number(sc), endLine: Number(el), endCol: Number(ec), stmts: Number(n), count });
      }
    }
  }
  const files = new Map<string, GoProfileBlock[]>();
  for (const [file, ofFile] of blocks) {
    files.set(file, [...ofFile.values()].sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol));
  }
  return { mode, files };
}

/**
 * The blocks of one source file from `go tool cover -mode=set -var=GoCover <file>`
 * output (Go's own instrumentation of the file, nothing built or run): the
 * `Pos` triplets (start line, end line, end col << 16 | start col) and
 * `NumStmt`, as a profile of zero counts keyed `name`.
 */
export function parseCoverInstrumented(text: string, name: string): GoProfile {
  // The `{ … }` body after a field name, found with indexOf (no backtracking regex over generated source).
  const body = (field: string): string => {
    const at = text.indexOf(`${field}:`);
    if (at < 0) { return ''; }
    const open = text.indexOf('{', at);
    const close = open < 0 ? -1 : text.indexOf('}', open);
    return open < 0 || close < 0 ? '' : text.slice(open + 1, close);
  };
  const pos = body('Pos');
  const num = body('NumStmt');
  const nums = (s: string) => s.replace(/\/\/[^\n]*/g, '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => Number(x));
  const p = nums(pos);
  const n = nums(num);
  const blocks: GoProfileBlock[] = [];
  for (let i = 0; i + 2 < p.length; i += 3) {
    const cols = p[i + 2];
    blocks.push({ startLine: p[i], endLine: p[i + 1], startCol: cols & 0xffff, endCol: cols >>> 16, stmts: n[i / 3] ?? 1, count: 0 });
  }
  blocks.sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol);
  return { mode: 'set', files: new Map(blocks.length > 0 ? [[name, blocks]] : []) };
}

/** A profile in `set` mode (every count 0 or 1) — what the project's own profile would show. */
export function asSetMode(profile: GoProfile): GoProfile {
  const files = new Map<string, GoProfileBlock[]>();
  for (const [f, blocks] of profile.files) { files.set(f, blocks.map((b) => ({ ...b, count: b.count > 0 ? 1 : 0 }))); }
  return { mode: 'set', files };
}

/** Top-level functions of a Go source file: name and 1-based line range (func line → closing brace). */
export function goFunctions(source: string): { name: string; start: number; end: number }[] {
  const out: { name: string; start: number; end: number }[] = [];
  const toks = tokenizeGo(source).filter((t) => t.kind !== 'comment');
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.text === '{') { depth++; continue; }
    if (t.text === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0 || t.kind !== 'ident' || t.text !== 'func') { continue; }
    let j = i + 1;
    let recv = '';
    if (toks[j]?.text === '(') {
      const close = closeOf(toks, j, '(', ')');
      const ids = toks.slice(j + 1, close).filter((x) => x.kind === 'ident');
      recv = ids[ids.length - 1]?.text ?? '';
      j = close + 1;
    }
    const name = toks[j]?.kind === 'ident' ? toks[j].text : undefined;
    if (!name) { continue; }
    // The body: first `{` after the signature at paren depth 0.
    let k = j + 1;
    let paren = 0;
    for (; k < toks.length; k++) {
      const x = toks[k].text;
      if (x === '(' || x === '[') { paren++; } else if (x === ')' || x === ']') { paren--; } else if (x === '{' && paren === 0) {
        // `interface{}` / `struct{}` in the results: skip those braces.
        const prev = toks[k - 1]?.text;
        if (prev === 'interface' || prev === 'struct') { k = closeOf(toks, k, '{', '}'); continue; }
        break;
      } else if (paren === 0 && toks[k].line > t.line + 50) { break; }
    }
    if (toks[k]?.text !== '{') { continue; }
    const end = closeOf(toks, k, '{', '}');
    out.push({ name: recv ? `${recv}.${name}` : name, start: t.line, end: toks[end].line });
    i = end;
  }
  return out;
}

function closeOf(toks: { text: string }[], at: number, open: string, close: string): number {
  let d = 0;
  for (let k = at; k < toks.length; k++) {
    if (toks[k].text === open) { d++; } else if (toks[k].text === close) { d--; if (d === 0) { return k; } }
  }
  return toks.length - 1;
}

/**
 * A profile as istanbul file entries, keyed by absolute path. `dirOf` maps
 * a profile's import path to its folder (files of unknown packages are
 * left out). `readSource` reads a file for its functions (default: from disk).
 */
export function goProfileToIstanbul(
  profile: GoProfile,
  dirOf: (importPath: string) => string | undefined,
  readSource: (file: string) => string | undefined = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return undefined; } },
): Record<string, GoIstanbulFile> {
  const out: Record<string, GoIstanbulFile> = {};
  for (const [name, blocks] of profile.files) {
    const slash = name.lastIndexOf('/');
    const dir = slash > 0 ? dirOf(name.slice(0, slash)) : undefined;
    if (!dir) { continue; }
    const file = path.join(dir, name.slice(slash + 1));
    const fc: GoIstanbulFile = { path: file, statementMap: {}, fnMap: {}, branchMap: {}, s: {}, f: {}, b: {} };
    let id = 0;
    for (const b of blocks) {
      const range: Range = { start: { line: b.startLine, column: b.startCol - 1 }, end: { line: b.endLine, column: b.endCol - 1 } };
      for (let k = 0; k < b.stmts; k++) {
        fc.statementMap[String(id)] = range;
        fc.s[String(id)] = b.count;
        id++;
      }
    }
    const source = readSource(file);
    if (source !== undefined) {
      let fid = 0;
      for (const fn of goFunctions(source)) {
        const inside = blocks.filter((b) => b.startLine >= fn.start && b.endLine <= fn.end && b.stmts > 0);
        if (inside.length === 0) { continue; } // no statements: Go does not list it either
        const range: Range = { start: { line: fn.start, column: 0 }, end: { line: fn.end, column: 0 } };
        fc.fnMap[String(fid)] = { name: fn.name, decl: range, loc: range, line: fn.start };
        // A function ran when its entry block did: the first block inside it.
        fc.f[String(fid)] = inside[0].count;
        fid++;
      }
    }
    out[file] = fc;
  }
  return out;
}
