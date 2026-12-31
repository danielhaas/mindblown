import type { Page } from '@playwright/test';

/**
 * MindmapEditor fits the map to the screen 50 ms after the focus or the
 * depth changes, which moves every node. Wait for that before reading a
 * position to click. The timer runs in the page, behind the editor's own,
 * so it holds on a slow machine too.
 */
export const refitDone = (page: Page) =>
  page.evaluate(() => new Promise<void>((done) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => done())), 100)));
