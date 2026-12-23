// @vitest-environment jsdom
/**
 * "More" closed the moment it appears. Rendered without act(), as in the
 * browser: act() would run the effects before the click and hide the race.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { WikiMore } from '../WikiMore.js';

const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let before: boolean | undefined;
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  before = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  localStorage.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
  env.IS_REACT_ACT_ENVIRONMENT = before;
});

it('a click right after the first paint, before the effects ran, still closes it', async () => {
  const wasOpen = new Promise<boolean>((resolve) => {
    // Runs right after the commit, before React's effects.
    const seen = new MutationObserver(() => {
      seen.disconnect();
      const more = host.querySelector('details')!;
      const open = more.open;
      more.querySelector('summary')!.click();
      resolve(open);
    });
    seen.observe(host, { childList: true });
  });
  const show = (inside: string) =>
    root.render(
      <WikiMore userId="u1" inside={inside} waiting={0}>
        x
      </WikiMore>,
    );
  show('proposals');
  expect(await wasOpen).toBe(true);
  await new Promise((r) => setTimeout(r, 50));
  expect(host.querySelector('details')!.open).toBe(false);
  // The next pane opens it again.
  show('decisions');
  await vi.waitFor(() => expect(host.querySelector('details')!.open).toBe(true));
});
