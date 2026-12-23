import { describe, it, expect } from 'vitest';
import {
  DEFAULT_DEPTH,
  DEFAULT_VIEW,
  EMPTY_URL_STATE,
  isNavChange,
  parseUrlState,
  resolveDepth,
  resolveView,
  serializeUrlState,
  TOUR_DEFAULT,
  validateUrlState,
  type UrlState,
  type UrlStateContext,
} from '../urlState.js';

function state(patch: Partial<UrlState> = {}): UrlState {
  return { ...EMPTY_URL_STATE, ...patch };
}

function ctx(patch: Partial<Record<keyof UrlStateContext, string[]>> = {}): UrlStateContext {
  return {
    nodeIds: new Set(patch.nodeIds ?? []),
    versionIds: new Set(patch.versionIds ?? []),
    sprintIds: new Set(patch.sprintIds ?? []),
    phaseIds: new Set(patch.phaseIds ?? []),
  };
}

describe('parseUrlState', () => {
  it('reads every mirrored param', () => {
    expect(
      parseUrlState('?map=m1&view=list&focus=n1&node=n2&depth=3&v=v1&s=s1&p=p1'),
    ).toEqual(
      state({
        map: 'm1',
        view: 'list',
        focus: 'n1',
        node: 'n2',
        depth: 3,
        version: 'v1',
        sprint: 's1',
        phase: 'p1',
      }),
    );
  });

  it('returns all-null for an empty query string', () => {
    expect(parseUrlState('')).toEqual(EMPTY_URL_STATE);
    expect(parseUrlState('?')).toEqual(EMPTY_URL_STATE);
  });

  it('ignores params it does not own', () => {
    expect(parseUrlState('?m=1&gh=connected&map=m1')).toEqual(state({ map: 'm1' }));
  });

  it('drops an unknown view rather than trusting it', () => {
    expect(parseUrlState('?view=nonsense').view).toBeNull();
  });

  it('accepts every view the switcher offers', () => {
    // A view missing from VIEW_IDS survives neither a reload nor a shared
    // link: it parses to null and silently resolves back to the mindmap.
    // Cheap to forget when adding a tab, invisible until someone shares one.
    for (const view of [
      'mindmap',
      'kanban',
      'gantt',
      'list',
      'calendar',
      'hill',
      'workload',
      'releases',
      'requirements',
      'guide',
      'digest',
      'cockpit',
      'fleet',
      'files',
      'wiki',
      'setup',
    ]) {
      expect(parseUrlState(`?view=${view}`).view).toBe(view === 'mindmap' ? 'mindmap' : view);
    }
  });

  it('maps the retired asks view onto fleet, where Questions live now', () => {
    expect(parseUrlState('?view=asks').view).toBe('fleet');
    // Prototype keys are not legacy ids.
    expect(parseUrlState('?view=toString').view).toBe(null);
  });

  it('sends the retired docs view to the wiki, keeping its page', () => {
    expect(parseUrlState('?map=m1&view=docs')).toEqual(state({ map: 'm1', view: 'wiki' }));
    expect(parseUrlState('?view=docs&page=docs/api.md').page).toBe('docs/api.md');
    // Written back, the link is the wiki's.
    expect(serializeUrlState('?map=m1&view=docs', parseUrlState('?map=m1&view=docs'))).toBe('?map=m1&view=wiki');
  });

  it('?product= stays beside a wiki page and on the product page, and goes with the Wiki or the map', () => {
    const page = '?product=p1&map=m1&view=wiki&page=docs%2Fa.md';
    expect(new URLSearchParams(serializeUrlState(page, parseUrlState(page))).get('product')).toBe('p1');
    expect(serializeUrlState(page, state({ map: 'm1', view: 'list' }))).toBe('?map=m1&view=list');
    expect(new URLSearchParams(serializeUrlState(page, state({}))).has('product')).toBe(false);
    expect(new URLSearchParams(serializeUrlState('?product=p1&tab=wiki', state({}))).get('product')).toBe('p1');
  });

  it('reads the wiki page only with view=wiki, and round-trips it', () => {
    expect(parseUrlState('?view=wiki&page=docs%2Fapi.md').page).toBe('docs/api.md');
    expect(parseUrlState('?view=list&page=docs/api.md').page).toBeNull();
    const s = state({ map: 'm1', view: 'wiki', page: 'docs/feature-tour/README.md' });
    expect(parseUrlState(serializeUrlState('', s))).toEqual(s);
    expect(serializeUrlState('?view=wiki&page=docs/api.md', state({ map: 'm1', view: 'list', page: 'docs/api.md' }))).toBe('?map=m1&view=list');
  });

  it('sends the retired showcase view to the tour in the wiki (pushes, mails and Slack links keep working)', () => {
    expect(parseUrlState('?map=m1&view=showcase')).toEqual(state({ map: 'm1', view: 'wiki', tour: TOUR_DEFAULT }));
    // Written back, the link is the wiki's, with the tour open.
    expect(serializeUrlState('?map=m1&view=showcase', parseUrlState('?map=m1&view=showcase'))).toBe(`?map=m1&view=wiki&tour=${TOUR_DEFAULT}`);
  });

  it('accepts the tabs\' on-screen names: ?view=overview is the Overview, ?view=today is Today (PM round, 03.12.2026)', () => {
    expect(parseUrlState('?map=m1&view=overview').view).toBe('digest');
    expect(parseUrlState('?map=m1&view=today').view).toBe('cockpit');
    // Written back under the tab's id.
    expect(serializeUrlState('?map=m1&view=overview', parseUrlState('?map=m1&view=overview'))).toBe('?map=m1&view=digest');
  });

  it('reads the tour only with view=wiki, and round-trips it', () => {
    expect(parseUrlState('?view=wiki&tour=newcomer').tour).toBe('newcomer');
    expect(parseUrlState('?view=wiki').tour).toBeNull();
    expect(parseUrlState('?view=list&tour=newcomer').tour).toBeNull();
    const s = state({ map: 'm1', view: 'wiki', tour: 'newcomer' });
    expect(parseUrlState(serializeUrlState('', s))).toEqual(s);
    expect(serializeUrlState('?view=wiki&tour=newcomer', state({ map: 'm1', view: 'list', tour: 'newcomer' }))).toBe('?map=m1&view=list');
    // Opening or closing a tour is navigation: Back returns to where the reader was.
    expect(isNavChange(state({ view: 'wiki' }), state({ view: 'wiki', tour: TOUR_DEFAULT }))).toBe(true);
  });

  it('a proposal, a tour chapter and a dive-in each have a link of their own (shared in chat)', () => {
    expect(parseUrlState('?map=m1&view=wiki&proposal=p2').proposal).toBe('p2');
    expect(parseUrlState('?map=m1&view=list&proposal=p2').proposal).toBeNull();
    const p = state({ map: 'm1', view: 'wiki', proposal: 'p2' });
    expect(serializeUrlState('', p)).toBe('?map=m1&view=wiki&proposal=p2');
    expect(parseUrlState(serializeUrlState('', p))).toEqual(p);
    // Leaving the wiki drops it.
    expect(serializeUrlState('?map=m1&view=wiki&proposal=p2', state({ map: 'm1', view: 'kanban', proposal: 'p2' }))).toBe('?map=m1&view=kanban');

    const d = state({ map: 'm1', view: 'wiki', tour: 'newcomer', chapter: 'c3', dive: 'd9' });
    expect(serializeUrlState('', d)).toBe('?map=m1&view=wiki&tour=newcomer&chapter=c3&dive=d9');
    expect(parseUrlState(serializeUrlState('', d))).toEqual(d);
    // A chapter only with a tour, a dive only with a chapter.
    expect(parseUrlState('?view=wiki&chapter=c3').chapter).toBeNull();
    expect(parseUrlState('?view=wiki&tour=newcomer&dive=d9').dive).toBeNull();
    expect(serializeUrlState('', state({ map: 'm1', view: 'wiki', chapter: 'c3', dive: 'd9' }))).toBe('?map=m1&view=wiki');
    // Opening one is navigation: Back returns to the list, the chapter before.
    expect(isNavChange(state({ view: 'wiki' }), state({ view: 'wiki', proposal: 'p2' }))).toBe(true);
    expect(isNavChange(state({ view: 'wiki', tour: 'x', chapter: 'c1' }), state({ view: 'wiki', tour: 'x', chapter: 'c2' }))).toBe(true);
  });

  it('treats blank values as absent', () => {
    expect(parseUrlState('?map=&focus=%20')).toEqual(EMPTY_URL_STATE);
  });

  describe('depth', () => {
    it('keeps 0, which the store reads as unlimited', () => {
      expect(parseUrlState('?depth=0').depth).toBe(0);
    });

    it.each(['-1', '999', '1.5', 'abc', ''])('rejects %o', (raw) => {
      expect(parseUrlState(`?depth=${raw}`).depth).toBeNull();
    });
  });
});

describe('requirements release filter (rv / rvm)', () => {
  it('parses a version id and the exact mode', () => {
    expect(parseUrlState('?rv=v1&rvm=exact')).toEqual(
      state({ reqVersion: 'v1', reqVersionMode: 'exact' }),
    );
  });

  it('parses the "none" sentinel', () => {
    expect(parseUrlState('?rv=none').reqVersion).toBe('none');
  });

  it('drops an unknown rvm value rather than trusting it', () => {
    expect(parseUrlState('?rv=v1&rvm=sideways').reqVersionMode).toBeNull();
  });

  it('round-trips through serialize', () => {
    const original = state({ map: 'm1', reqVersion: 'v1', reqVersionMode: 'exact' });
    expect(parseUrlState(serializeUrlState('', original))).toEqual(original);
  });

  it('omits the mode without a selected release, and for "none"', () => {
    expect(serializeUrlState('', state({ reqVersionMode: 'exact' }))).toBe('');
    expect(serializeUrlState('', state({ reqVersion: 'none', reqVersionMode: 'exact' }))).toBe(
      '?rv=none',
    );
  });

  it('validate keeps a resolving id and the "none" sentinel', () => {
    const c = ctx({ versionIds: ['v1'] });
    expect(validateUrlState(state({ reqVersion: 'v1' }), c).reqVersion).toBe('v1');
    expect(validateUrlState(state({ reqVersion: 'none' }), c).reqVersion).toBe('none');
  });

  it('validate clears a deleted version instead of rendering an empty register', () => {
    expect(validateUrlState(state({ reqVersion: 'gone' }), ctx()).reqVersion).toBeNull();
  });

  it('is a lens change, not navigation', () => {
    expect(isNavChange(state(), state({ reqVersion: 'v1', reqVersionMode: 'exact' }))).toBe(false);
  });
});

describe('serializeUrlState', () => {
  it('round-trips through parse', () => {
    const original = state({
      map: 'm1',
      view: 'requirements',
      focus: 'n1',
      node: 'n2',
      depth: 0,
      version: 'v1',
      sprint: 's1',
      phase: 'p1',
    });
    expect(parseUrlState(serializeUrlState('', original))).toEqual(original);
  });

  it('omits defaults so the common case stays at ?map=<id>', () => {
    const search = serializeUrlState(
      '',
      state({ map: 'm1', view: DEFAULT_VIEW, depth: DEFAULT_DEPTH }),
    );
    expect(search).toBe('?map=m1&view=mindmap');
  });

  it('emits nothing when there is nothing to say', () => {
    expect(serializeUrlState('', EMPTY_URL_STATE)).toBe('');
  });

  it('preserves params it does not own', () => {
    const search = serializeUrlState('?m=1', state({ map: 'm1' }));
    expect(parseUrlState(search).map).toBe('m1');
    expect(new URLSearchParams(search).get('m')).toBe('1');
  });

  it('clears params that dropped out of the state', () => {
    const search = serializeUrlState('?map=m1&view=list&v=v1', state({ map: 'm1' }));
    expect(search).toBe('?map=m1');
  });

  it('is stable across repeated writes', () => {
    const s = state({ map: 'm1', view: 'kanban' });
    const once = serializeUrlState('', s);
    expect(serializeUrlState(once, s)).toBe(once);
  });
});

describe('validateUrlState', () => {
  const full = state({
    map: 'm1',
    view: 'list',
    focus: 'n1',
    node: 'n2',
    depth: 3,
    version: 'v1',
    sprint: 's1',
    phase: 'p1',
  });

  it('keeps references that resolve', () => {
    const resolved = validateUrlState(
      full,
      ctx({
        nodeIds: ['n1', 'n2'],
        versionIds: ['v1'],
        sprintIds: ['s1'],
        phaseIds: ['p1'],
      }),
    );
    expect(resolved).toEqual(full);
  });

  it('clears a stale filter instead of rendering an empty map', () => {
    const resolved = validateUrlState(full, ctx({ nodeIds: ['n1', 'n2'] }));
    expect(resolved.version).toBeNull();
    expect(resolved.sprint).toBeNull();
    expect(resolved.phase).toBeNull();
  });

  it('falls back to root when the focused node is gone', () => {
    expect(validateUrlState(full, ctx({ nodeIds: ['n2'] })).focus).toBeNull();
  });

  it('drops a selection pointing at a deleted node', () => {
    expect(validateUrlState(full, ctx({ nodeIds: ['n1'] })).node).toBeNull();
  });

  it('leaves map, view and depth alone', () => {
    const resolved = validateUrlState(full, ctx());
    expect(resolved.map).toBe('m1');
    expect(resolved.view).toBe('list');
    expect(resolved.depth).toBe(3);
  });
});

describe('resolve', () => {
  it('maps an absent view or depth onto the default', () => {
    expect(resolveView(null)).toBe(DEFAULT_VIEW);
    expect(resolveDepth(null)).toBe(DEFAULT_DEPTH);
  });

  it('lands a bare URL on the role default, but an explicit view always wins', () => {
    expect(resolveView(null, 'developer')).toBe('list');
    expect(resolveView(null, 'stakeholder')).toBe('digest');
    expect(resolveView('gantt', 'stakeholder')).toBe('gantt');
  });

  it('preserves depth 0 rather than treating it as absent', () => {
    expect(resolveDepth(0)).toBe(0);
  });
});

describe('isNavChange', () => {
  it('is true when the view changes', () => {
    expect(isNavChange(state({ view: 'list' }), state({ view: 'kanban' }))).toBe(true);
  });

  it.each<[string, Partial<UrlState>]>([
    ['map', { map: 'm2' }],
    ['focus', { focus: 'n9' }],
    ['node', { node: 'n9' }],
  ])('is true when %s changes', (_label, patch) => {
    expect(isNavChange(state(), state(patch))).toBe(true);
  });

  it.each<[string, Partial<UrlState>]>([
    ['depth', { depth: 4 }],
    ['version', { version: 'v1' }],
    ['sprint', { sprint: 's1' }],
    ['phase', { phase: 'p1' }],
  ])('is false when only %s changes', (_label, patch) => {
    expect(isNavChange(state(), state(patch))).toBe(false);
  });
});

describe('wiki section (at)', () => {
  it('round-trips with a page on the wiki', () => {
    const s = state({ map: 'm', view: 'wiki', page: 'docs/a.md', at: 'set-up' });
    const search = serializeUrlState('', s);
    expect(search).toBe('?map=m&view=wiki&page=docs%2Fa.md&at=set-up');
    expect(parseUrlState(search)).toEqual(s);
  });

  it('absent stays absent', () => {
    const s = state({ map: 'm', view: 'wiki', page: 'docs/a.md' });
    expect(serializeUrlState('', s)).toBe('?map=m&view=wiki&page=docs%2Fa.md');
    expect(parseUrlState('?map=m&view=wiki&page=docs%2Fa.md').at).toBeNull();
  });

  it('is dropped off the wiki and on a tour', () => {
    expect(parseUrlState('?map=m&view=list&at=x').at).toBeNull();
    expect(parseUrlState('?map=m&view=wiki&tour=showcase&at=x').at).toBeNull();
    expect(serializeUrlState('', state({ view: 'list', at: 'x' }))).toBe('?view=list');
    expect(serializeUrlState('?at=old', state({ view: 'wiki', tour: 'showcase', at: 'x' }))).toBe('?view=wiki&tour=showcase');
  });

  it('is not navigation: a section change replaces the history entry', () => {
    expect(isNavChange(state({ view: 'wiki', at: 'a' }), state({ view: 'wiki', at: 'b' }))).toBe(false);
  });

  it('survives validation (the page checks it)', () => {
    expect(validateUrlState(state({ view: 'wiki', at: 'x' }), ctx()).at).toBe('x');
  });
});
