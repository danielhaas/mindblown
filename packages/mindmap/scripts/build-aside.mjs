#!/usr/bin/env node
// Build the frontend next to `dist` and swap it in only when the build succeeds.
//
// Caddy serves packages/mindmap/dist straight off disk. A plain `vite build`
// empties that directory first, so a build that dies half-way (OOM-killed on
// the 2 GB prod host, 02.12.2026) leaves the live site answering 404. Here vite
// writes into `dist.next`; `dist` is replaced by two renames only after vite
// exits 0, so a failed build leaves the running site untouched and the
// failure still fails the command.
import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} dir   the directory to replace (e.g. …/packages/mindmap/dist)
 * @param {(nextDir: string) => { status: number | null, signal?: string | null }} build
 *        writes the new output into nextDir
 * @returns {number} exit code: 0 when the new build is in place, non-zero otherwise
 */
export function buildAside(dir, build) {
  const next = `${dir}.next`;
  const old = `${dir}.old`;
  rmSync(next, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });

  const { status, signal } = build(next);
  if (status !== 0) {
    rmSync(next, { recursive: true, force: true });
    const how = signal ? `killed by ${signal}` : `exit ${status}`;
    console.error(`build-aside: build failed (${how}); ${path.basename(dir)}/ left as it was`);
    return status || 1;
  }
  if (!existsSync(next)) {
    console.error(`build-aside: build succeeded but wrote nothing to ${next}; ${path.basename(dir)}/ left as it was`);
    return 1;
  }

  if (existsSync(dir)) renameSync(dir, old);
  renameSync(next, dir);
  rmSync(old, { recursive: true, force: true });
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const code = buildAside(path.join(root, 'dist'), (next) =>
    spawnSync('vite', ['build', '--outDir', next, '--emptyOutDir'], {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    }),
  );
  process.exit(code);
}
