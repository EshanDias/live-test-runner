import { jestIgnorePattern, vitestIgnorePattern, pytestIgnoreEnv } from '../src/ignoredTests';

/** The extension's nameToPattern: literal parts escaped (spaces kept). */
const pat = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ignored = (fullName: string, isSuite = false) => ({ file: '/p/a.test.ts', fullName, pattern: pat(fullName), isSuite });

describe('ignored tests as name filters', () => {
  it('Jest: leaves out an ignored test by its exact full name, and a suite with every test under it', () => {
    const re = new RegExp(jestIgnorePattern([ignored('Cart adds'), ignored('Slow', true)])!, 'i');
    expect(re.test('Cart adds')).toBe(false);
    expect(re.test('Cart adds twice')).toBe(true);     // same start, another test
    expect(re.test('Cart removes')).toBe(true);
    expect(re.test('Slow one')).toBe(false);
    expect(re.test('Slow nested two')).toBe(false);
    expect(re.test('Slowish one')).toBe(true);          // a suite ends at a space
  });

  it('Jest: escapes the name (regex characters are literal)', () => {
    const re = new RegExp(jestIgnorePattern([ignored('sum (a + b) works')])!, 'i');
    expect(re.test('sum (a + b) works')).toBe(false);
    expect(re.test('sum a  b works')).toBe(true);
  });

  it('Vitest: matches both name styles (`A > b` in Vitest 5, `A b` before; Vitest 1 starts with a space)', () => {
    const re = new RegExp(vitestIgnorePattern([ignored('Cart adds'), ignored('Slow', true)])!);
    for (const name of ['Cart > adds', 'Cart adds', ' Cart adds']) { expect(re.test(name)).toBe(false); }
    expect(re.test('Cart > adds twice')).toBe(true);
    expect(re.test('Slow > one')).toBe(false);
    expect(re.test('Slow one')).toBe(false);
    expect(re.test('Slowish > one')).toBe(true);
  });

  it('nothing ignored: no filter', () => {
    expect(jestIgnorePattern([])).toBeUndefined();
    expect(vitestIgnorePattern([])).toBeUndefined();
    expect(pytestIgnoreEnv('/p', [])).toBeUndefined();
  });

  it('pytest: [file, name] pairs by node id, a name that cannot be a pytest name left to run', () => {
    const env = pytestIgnoreEnv('/p', [
      { file: '/p/tests/test_cart.py', fullName: 'TestCart test_total[2-items]', isSuite: false },
      { file: '/p/tests/test_cart.py', fullName: 'TestSlow', isSuite: true },
      { file: '/p/tests/test_cart.py', fullName: 'not a pytest name!', isSuite: false },
    ]);
    expect(JSON.parse(env!)).toEqual([
      ['/p/tests/test_cart.py', 'TestCart::test_total[2-items]'],
      ['/p/tests/test_cart.py', 'TestSlow'],
    ]);
  });
});
