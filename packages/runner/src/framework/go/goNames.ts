/**
 * Test names ⇄ `go test -run` / `-skip` patterns.
 *
 * The extension names a Go test like any other: its levels space-joined
 * (`TestTable one_plus_one`). Go's own name joins them with `/`
 * (`TestTable/one_plus_one`), and Go never puts a space in a name (it
 * rewrites spaces to `_`), so the space-joined form is exact. A level may
 * itself hold a `/` (`t.Run("a/b", …)`): Go matches patterns against the
 * name split at every `/`, so that is two levels for `-run` either way.
 *
 * `-run` / `-skip` take one pattern, split at slashes into one regular
 * expression per level. A set of names becomes one alternation per level:
 * exact for top-level tests and for siblings, wider for names under
 * different parents (the caller keeps only the results it asked for).
 */

/** The levels of a stored full name. */
export function goLevels(fullName: string): string[] {
  return fullName.split(' ').filter(Boolean).flatMap((p) => p.split('/')).filter((p) => p.length > 0);
}

/** Go's own name of a stored full name (`TestA/sub`). */
export function goTestName(fullName: string): string {
  return fullName.split(' ').filter(Boolean).join('/');
}

/** Go's regexp.QuoteMeta. */
export function quoteMeta(s: string): string {
  return s.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&');
}

/**
 * The `-run` pattern selecting `names` (stored full names), or undefined for
 * none. Names of different depths: only their top-level tests are selected
 * (whole) — a pattern cannot ask for `A` whole and `C/d` alone.
 */
export function goRunPattern(names: string[]): string | undefined {
  const paths = unique(names.map(goLevels).filter((l) => l.length > 0));
  if (paths.length === 0) { return undefined; }
  const depth = paths[0].length;
  if (depth === 1 || paths.some((p) => p.length !== depth)) {
    return `^(${unique(paths.map((p) => p[0])).map(quoteMeta).join('|')})$`;
  }
  return levelsPattern(paths);
}

/**
 * The `-skip` pattern leaving out `names`, or undefined for none.
 * Top-level tests are best left out of `-run` instead (exact); this covers
 * subtests too. Names of one depth under one parent are exact; under several
 * parents the alternation may also leave out a cousin of the same name.
 */
export function goSkipPattern(names: string[]): string | undefined {
  const paths = unique(names.map(goLevels).filter((l) => l.length > 0));
  if (paths.length === 0) { return undefined; }
  const depth = Math.min(...paths.map((p) => p.length));
  // A skipped level skips everything under it: deeper names under a skipped prefix are covered.
  const shallow = paths.filter((p) => p.length === depth);
  return levelsPattern(shallow);
}

function levelsPattern(paths: string[][]): string {
  const depth = paths[0].length;
  const levels: string[] = [];
  for (let i = 0; i < depth; i++) {
    levels.push(`^(${unique(paths.map((p) => p[i])).map(quoteMeta).join('|')})$`);
  }
  return levels.join('/');
}

function unique<T>(list: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of list) {
    const k = JSON.stringify(x);
    if (!seen.has(k)) { seen.add(k); out.push(x); }
  }
  return out;
}
