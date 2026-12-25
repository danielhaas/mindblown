/**
 * An effect's return value is its cleanup: React calls it. A one-line arrow
 * `useEffect(() => something(), …)` hands React whatever something() returns.
 * Chrome's scrollIntoView started returning a Promise, so the Discuss panel's
 * `useEffect(() => end.current?.scrollIntoView?.(…))` crashed the whole page
 * ("m is not a function") the moment Discuss opened — jsdom returns undefined,
 * so no component test could see it.
 *
 * Rule: an expression-bodied effect may only call a state setter (setX(…),
 * which returns undefined) or start with `void`. Anything else gets a block body.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..');
const EXPR_EFFECT = /use(?:Layout)?Effect\(\s*\(\)\s*=>\s*(?![\s{(])([^\n]*)/g;
const ALLOWED = /^(?:set[A-Z]\w*\(|void\s)/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sources(p);
    return /\.(tsx?|jsx?)$/.test(name) && !/\.test\./.test(name) ? [p] : [];
  });
}

describe('effects return only a cleanup or nothing', () => {
  it('has no expression-bodied effect that could return a value', () => {
    const offenders: string[] = [];
    for (const file of sources(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(EXPR_EFFECT)) {
        if (ALLOWED.test(m[1])) continue;
        const line = text.slice(0, m.index).split('\n').length;
        offenders.push(`${relative(SRC, file)}:${line}: ${m[0].trim()}`);
      }
    }
    expect(offenders, 'give these effects a block body { … }').toEqual([]);
  });

  it('catches the Discuss pattern', () => {
    const sample = "useEffect(() => end.current?.scrollIntoView?.({ block: 'nearest' }), [turns]);";
    const m = [...sample.matchAll(EXPR_EFFECT)];
    expect(m).toHaveLength(1);
    expect(ALLOWED.test(m[0][1])).toBe(false);
    expect(ALLOWED.test('setPinned(currentKey), [currentKey]);')).toBe(true);
  });
});
