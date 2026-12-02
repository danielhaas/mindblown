import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildAside } from './build-aside.mjs';

let root: string;
let dist: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'build-aside-'));
  dist = path.join(root, 'dist');
  mkdirSync(dist);
  writeFileSync(path.join(dist, 'index.html'), 'old');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const partialBuild = (result: { status: number | null; signal?: string | null }) => (next: string) => {
  mkdirSync(next, { recursive: true });
  writeFileSync(path.join(next, 'half-written.js'), '');
  return result;
};

describe('buildAside', () => {
  it('keeps the old dist when the build is OOM-killed', () => {
    const code = buildAside(dist, partialBuild({ status: null, signal: 'SIGKILL' }));
    expect(code).not.toBe(0);
    expect(readFileSync(path.join(dist, 'index.html'), 'utf8')).toBe('old');
    expect(existsSync(path.join(dist, 'half-written.js'))).toBe(false);
    expect(existsSync(`${dist}.next`)).toBe(false);
  });

  it('keeps the old dist and passes the exit code on when the build fails', () => {
    expect(buildAside(dist, partialBuild({ status: 2 }))).toBe(2);
    expect(readFileSync(path.join(dist, 'index.html'), 'utf8')).toBe('old');
  });

  it('swaps the new output in when the build succeeds', () => {
    const code = buildAside(dist, (next: string) => {
      mkdirSync(next);
      writeFileSync(path.join(next, 'index.html'), 'new');
      return { status: 0 };
    });
    expect(code).toBe(0);
    expect(readFileSync(path.join(dist, 'index.html'), 'utf8')).toBe('new');
    expect(existsSync(`${dist}.next`)).toBe(false);
    expect(existsSync(`${dist}.old`)).toBe(false);
  });

  it('works on a first build with no dist yet', () => {
    rmSync(dist, { recursive: true });
    const code = buildAside(dist, (next: string) => {
      mkdirSync(next);
      writeFileSync(path.join(next, 'index.html'), 'new');
      return { status: 0 };
    });
    expect(code).toBe(0);
    expect(readFileSync(path.join(dist, 'index.html'), 'utf8')).toBe('new');
  });

  it('keeps the old dist when a "successful" build wrote nothing', () => {
    expect(buildAside(dist, () => ({ status: 0 }))).toBe(1);
    expect(readFileSync(path.join(dist, 'index.html'), 'utf8')).toBe('old');
  });
});
