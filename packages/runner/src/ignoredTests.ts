/**
 * Tests the user ignored for the session, as each framework's own filter.
 *
 * The extension leaves an ignored test file out of a run. A suite or test
 * inside a file that still runs is left out by name:
 *
 *   Jest     --testNamePattern '^(?!…)'   a negative look-ahead over full names
 *   Vitest   -t '^(?!…)'                  the same, with Vitest's name separators
 *   Angular  --filter '^(?!…)'            the builder's own flag (Vitest underneath)
 *   pytest   $LTR_PYTEST_DESELECT         exact node ids, deselected by our plugin
 *   Go       -run without ignored top-level tests, -skip for subtests (GoRunner.invocations)
 *
 * Jest and Vitest match a pattern against every file of the run, so the
 * extension runs a file with ignored tests in a batch of its own: a test of
 * the same name in another file is never left out with it.
 */
import { toPytestPathArg } from './PytestRunner';
import { nodeIdFor } from './framework/pytest/pytestNodeIds';

/** A suite or test left out of a run. */
export interface IgnoredName {
  /** Its file (the extension's key). */
  file: string;
  /** Space-joined full name, as the extension stores it. */
  fullName: string;
  /** Its name pattern: the full name with literal parts escaped (the extension's `nameToPattern`). */
  pattern: string;
  isSuite: boolean;
}

/** Jest: a name pattern that matches every test except the ignored ones (undefined: none). */
export function jestIgnorePattern(names: Pick<IgnoredName, 'pattern' | 'isSuite'>[]): string | undefined {
  if (names.length === 0) { return undefined; }
  // A suite takes the tests under it ("Suite test"): its name ends at a space.
  const alts = names.map((n) => n.isSuite ? `(?:${n.pattern})(?: |$)` : `(?:${n.pattern})$`);
  return `^(?!${alts.join('|')})`;
}

/**
 * Vitest (and Angular's builder): the same, matching the names Vitest tests
 * `-t` against (`Outer > test` in Vitest 5, `Outer test` before; Vitest 1
 * starts with a space) — as {@link toVitestNamePattern}.
 */
export function vitestIgnorePattern(names: Pick<IgnoredName, 'pattern' | 'isSuite'>[]): string | undefined {
  if (names.length === 0) { return undefined; }
  const alts = names.map((n) => {
    const p = n.pattern.replace(/ /g, '(?: > | )');
    return n.isSuite ? ` ?(?:${p})(?: > | |$)` : ` ?(?:${p})$`;
  });
  return `^(?!${alts.join('|')})`;
}

/**
 * pytest: `[file, "Class::test[param]"]` pairs for the plugin
 * ($LTR_PYTEST_DESELECT), or undefined when none can be named (a name that
 * cannot be a pytest name is left to run).
 */
export function pytestIgnoreEnv(projectRoot: string, names: Pick<IgnoredName, 'file' | 'fullName' | 'isSuite'>[]): string | undefined {
  const pairs: [string, string][] = [];
  for (const n of names) {
    const id = nodeIdFor(toPytestPathArg(projectRoot, n.file), n.fullName, n.isSuite);
    const sep = id?.indexOf('::') ?? -1;
    if (!id || sep < 0) { continue; }
    pairs.push([n.file, id.slice(sep + 2)]);
  }
  return pairs.length > 0 ? JSON.stringify(pairs) : undefined;
}
