import { describe, it, expect } from 'vitest';
import { OUTCOME_NOTE_MAX, parseOutcomeReply } from '../ideaOutcome.js';

describe('parseOutcomeReply (My page 4/7)', () => {
  it('a difference → the one sentence; none → empty; not as asked → null', () => {
    expect(parseOutcomeReply('{"differs": true, "note": "Built as  a weekly email\\ninstead."}')).toBe('Built as a weekly email instead.');
    expect(parseOutcomeReply('```json\n{"differs": false, "note": ""}\n```')).toBe('');
    expect(parseOutcomeReply('Here you go: {"differs": false}')).toBe('');
    expect(parseOutcomeReply('{"differs": true, "note": ""}')).toBeNull();
    expect(parseOutcomeReply('{"note": "x"}')).toBeNull();
    expect(parseOutcomeReply('no json')).toBeNull();
  });

  it('a long note is cut to one line on My page', () => {
    const n = parseOutcomeReply(JSON.stringify({ differs: true, note: 'word '.repeat(100) }))!;
    expect(n.length).toBeLessThanOrEqual(OUTCOME_NOTE_MAX);
    expect(n.endsWith('…')).toBe(true);
  });
});
