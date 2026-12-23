/**
 * The buttons on the right of the map header. When the header is too narrow
 * for them and the view tabs, the less used ones move into a "More tools"
 * menu (headerFit.ts) — the same buttons, with their counts.
 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { ACTION_GAP, fitActions } from './headerFit.js';

export interface HeaderAction {
  key: string;
  node: ReactNode;
  /** Order of moving into the menu, lowest first; `null` stays on the bar. */
  fold: number | null;
  /** Moves only once the tabs are down to their minimum. */
  late?: boolean;
  /** A thin line before it. */
  divider?: boolean;
  /** Something waits here: in the menu, it puts a dot on the menu button. */
  attention?: boolean;
  /** Opens its own popover, so a click on it leaves the menu open. */
  keepsMenuOpen?: boolean;
  /** Words beside it in the menu, for a button that is only a sign; a click on them is a click on it. */
  menuText?: string;
}

const MENU_WIDTH = 30;

export function HeaderActions({
  actions,
  tabs,
  leftRef,
}: {
  actions: HeaderAction[];
  /** What the view tabs take: all of them, and at the least (ViewSwitcher's `onWidths`). */
  tabs: { natural: number; min: number };
  /** The header's left group; the tabs in it are marked `data-view-tabs`. */
  leftRef: RefObject<HTMLDivElement | null>;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const items = useRef(new Map<string, HTMLDivElement>());
  // A button in the menu keeps the width it last had on the bar.
  const widths = useRef(new Map<string, number>());
  const [folded, setFolded] = useState<string[]>([]);
  const [open, setOpen] = useState(false);

  const fit = () => {
    const header = rootRef.current?.parentElement;
    const left = leftRef.current;
    if (!header || !left || header.clientWidth === 0) return;
    for (const [key, el] of items.current) widths.current.set(key, Math.ceil(el.getBoundingClientRect().width));
    const css = getComputedStyle(header);
    const px = (v: string) => parseFloat(v) || 0;
    const others = [...left.children].filter((el) => !el.hasAttribute('data-view-tabs'));
    const leftWidth = others.reduce((w, el) => w + Math.ceil(el.getBoundingClientRect().width) + px(getComputedStyle(left).columnGap), 0);
    const next = fitActions({
      actions: actions.map((a) => ({
        key: a.key,
        fold: a.fold,
        late: a.late,
        width: (widths.current.get(a.key) ?? 0) + ACTION_GAP + (a.divider ? 1 + ACTION_GAP : 0),
      })),
      room: header.clientWidth - px(css.paddingLeft) - px(css.paddingRight) - px(css.columnGap) - leftWidth,
      tabs,
      menuWidth: MENU_WIDTH + ACTION_GAP,
    });
    setFolded((cur) => (cur.join() === next.join() ? cur : next));
  };
  const fitRef = useRef(fit);
  // After every render: a count or a filter chip changes a button's width.
  useLayoutEffect(() => {
    fitRef.current = fit;
    fit();
  });
  const foldedKey = folded.join();
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => fitRef.current());
    // The tabs shrink when something appears beside them (e.g. "3 to approve").
    for (const el of [rootRef.current?.parentElement, leftRef.current?.querySelector('[data-view-tabs]'), ...items.current.values()]) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [foldedKey, leftRef]);

  const inMenu = actions.filter((a) => folded.includes(a.key));
  const onBar = actions.filter((a) => !folded.includes(a.key));
  const menuShown = open && inMenu.length > 0;
  useEffect(() => {
    if (!menuShown) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as globalThis.Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuShown]);

  const attention = inMenu.some((a) => a.attention);
  const menu = inMenu.length > 0 && (
    <div ref={menuRef} style={{ position: 'relative', flexShrink: 0 }}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="header-more-tools"
        aria-label={attention ? 'More tools — something needs a look' : 'More tools'}
        title="More tools"
        aria-expanded={menuShown}
        onClick={() => setOpen(!menuShown)}
        style={{
          position: 'relative',
          width: MENU_WIDTH,
          height: 24,
          padding: 0,
          borderRadius: 4,
          border: menuShown ? '1px solid #c7d2fe' : '1px solid #e2e8f0',
          background: menuShown ? '#eef2ff' : '#fff',
          color: menuShown ? '#4f46e5' : '#64748b',
          fontSize: 14,
          fontWeight: 700,
          lineHeight: 1,
          fontFamily: 'inherit',
          cursor: 'pointer',
        }}
      >
        ⋯
        {attention && (
          <span style={{ position: 'absolute', top: -3, right: -3, width: 8, height: 8, borderRadius: '50%', background: '#dc2626', boxShadow: '0 0 0 1.5px #fff' }} />
        )}
      </button>
      {menuShown && (
        <div
          role="group"
          aria-label="More tools"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            right: 0,
            zIndex: 30,
            minWidth: 180,
            background: '#fff',
            border: '1px solid #e2e8f0',
            borderRadius: 6,
            boxShadow: '0 6px 20px rgba(15, 23, 42, 0.12)',
            padding: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            whiteSpace: 'nowrap',
          }}
        >
          {inMenu.map((a) => (
            <div
              key={a.key}
              style={{ display: 'grid' }}
              onClick={
                a.keepsMenuOpen
                  ? undefined
                  : (e) => {
                      // A click on a label's words comes again as the button's own.
                      if (!(e.target as Element).closest('button')) return;
                      setOpen(false);
                      triggerRef.current?.focus();
                    }
              }
            >
              {a.menuText ? (
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, fontWeight: 600, color: '#64748b', cursor: 'pointer' }}>
                  {a.node}
                  <span>{a.menuText}</span>
                </label>
              ) : (
                a.node
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <div ref={rootRef} style={{ display: 'flex', alignItems: 'center', gap: ACTION_GAP, flexShrink: 0, whiteSpace: 'nowrap' }}>
      {onBar.map((a, i) => (
        <Fragment key={a.key}>
          {/* The menu sits before the last button, the account menu. */}
          {i === onBar.length - 1 && menu}
          {a.divider && <div style={{ width: 1, height: 20, background: '#e2e8f0' }} />}
          <div
            ref={(el) => {
              if (el) items.current.set(a.key, el);
              else items.current.delete(a.key);
            }}
          >
            {a.node}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
