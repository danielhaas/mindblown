/**
 * Live markers in a showcase chapter body (Showcase 3/12): `:::live <kind>`
 * lines become live blocks, an unknown kind becomes nothing (never raw
 * text), a marker inside a code fence stays text.
 */
import { describe, expect, it } from 'vitest';
import { LIVE_BLOCK_KINDS, LIVE_BLOCKS_GUIDE, splitLiveMarkers } from '../showcase.js';

describe('splitLiveMarkers', () => {
  it('cuts the body at each known marker, in order', () => {
    expect(splitLiveMarkers('Intro.\n\n:::live status\n\nMiddle.\n:::live recently-shipped 10\nEnd.')).toEqual([
      { type: 'markdown', text: 'Intro.\n' },
      { type: 'live', kind: 'status', count: null },
      { type: 'markdown', text: '\nMiddle.' },
      { type: 'live', kind: 'recently-shipped', count: 10 },
      { type: 'markdown', text: 'End.' },
    ]);
  });

  it('renders the first drafts\' `<!-- live: … -->` markers too, mapped onto today\'s kinds', () => {
    expect(splitLiveMarkers('A shop.\n\n<!-- live: progress -->\n<!-- live: health -->\n\nOpen:\n<!-- live: open-work -->\n<!-- live: nonsense -->')).toEqual([
      { type: 'markdown', text: 'A shop.\n' },
      { type: 'live', kind: 'status', count: null },
      { type: 'markdown', text: '\nOpen:' },
      { type: 'live', kind: 'open-by-area', count: null },
    ]);
  });

  it('knows every kind', () => {
    for (const kind of LIVE_BLOCK_KINDS) expect(splitLiveMarkers(`:::live ${kind}`)).toEqual([{ type: 'live', kind, count: null }]);
  });

  it('drops an unknown or empty marker, and its stray closing :::', () => {
    expect(splitLiveMarkers('A\n:::live weather\n:::\nB\n:::live\n:::live status extra words')).toEqual([
      { type: 'markdown', text: 'A' },
      { type: 'markdown', text: 'B' },
      { type: 'live', kind: 'status', count: null },
    ]);
  });

  it('leaves a marker inside a code fence alone', () => {
    const body = '```md\n:::live status\n```\n~~~\n:::live in-progress\n~~~';
    expect(splitLiveMarkers(body)).toEqual([{ type: 'markdown', text: body }]);
  });

  it('a body without markers is one markdown part; an empty body none', () => {
    expect(splitLiveMarkers('Just text.')).toEqual([{ type: 'markdown', text: 'Just text.' }]);
    expect(splitLiveMarkers('')).toEqual([]);
  });

  it('the guide names every marker', () => {
    for (const kind of LIVE_BLOCK_KINDS) expect(LIVE_BLOCKS_GUIDE).toContain(`:::live ${kind}`);
  });
});
