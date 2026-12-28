import { sessionStepOf, setSessionStep } from '../stepText.js';
import { describe, expect, it } from 'vitest';
import { buildAskStep, doneMeansOf, isActionStep, needsStepDraft, nextStepOf, setStepLines, STEP_UNCLEAR, stepLineText } from '../stepText.js';
import { buildBlockerAsk, buildStepAsk } from '../humanSteps.js';
import { replaceNextStep } from '../asks.js';
import { discussSeed, parseDiscussProposal } from '../askDiscuss.js';

const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const STATUS = 'Stage 1a · evidence tier S · built as described.';

describe('reading the two lines', () => {
  it('Done means is read next to the next step, bold or not, in text and rich text', () => {
    const text = '**Next step (a person): open the app *.exe**\n\n**Done means: it starts**\n\nBody.';
    expect([nextStepOf(text), doneMeansOf(text)]).toEqual(['open the app *.exe', 'it starts']);
    expect(doneMeansOf('Next step (a person): x\nDone means: y\nz')).toBe('y');
    expect(nextStepOf('**Next step (a person):** open it')).toBe('open it');
    expect(doneMeansOf({ type: 'doc', content: [p('Next step (a person): x'), p('Done means: y')] })).toBe('y');
    expect(doneMeansOf('Being done means: nothing')).toBeNull();
    expect(doneMeansOf(null)).toBeNull();
  });

  it('a Done means below an older step is not the current one\'s', () => {
    expect(doneMeansOf('**Next step (a person): new**\n\n**Next step (a person): old**\n\n**Done means: old done**')).toBeNull();
  });
});

describe('an action or a status', () => {
  it.each(['check on a real phone', 'Open the desktop app, trigger a prompt', '1. Buy the parts', '2026-10-14: works so far. Left: upload the key', 'You must sign the form', 'Please test it'])('action: %s', (t) =>
    expect(isActionStep(t)).toBe(true),
  );
  it.each([STATUS, 'Test passed on the bench', 'Build is green', 'waiting for the vendor', 'privacy policy online', ''])('not clearly one: %s', (t) => expect(isActionStep(t)).toBe(false));

  it('drafts are needed for a missing step, one without a verb, or a missing Done means', () => {
    expect(needsStepDraft('Just text')).toBe(true);
    expect(needsStepDraft(`**Next step (a person): ${STATUS}**\n\n**Done means: x**`)).toBe(true);
    expect(needsStepDraft('**Next step (a person): check it**')).toBe(true);
    expect(needsStepDraft('**Next step (a person): check it**\n\n**Done means: it works**')).toBe(false);
  });
});

describe('what the row shows', () => {
  const draft = { statusOnly: true, step: 'Try the lamp.', doneMeans: 'It dims.' };

  it('a person\'s action stays; only what is missing comes from the draft', () => {
    expect(buildAskStep('**Next step (a person): check the lamp**', draft)).toEqual({ yourStep: 'check the lamp', doneMeans: 'It dims.', draft: { yourStep: false, doneMeans: true }, about: null });
  });

  it('a status gives way only once the AI judged it one, and stays readable', () => {
    const d = `**Next step (a person): ${STATUS}**`;
    expect(buildAskStep(d)).toMatchObject({ yourStep: STATUS, about: null });
    expect(buildAskStep(d, { ...draft, statusOnly: false })).toMatchObject({ yourStep: STATUS });
    expect(buildAskStep(d, draft)).toMatchObject({ yourStep: 'Try the lamp.', about: STATUS, draft: { yourStep: true } });
    expect(buildAskStep(d, { statusOnly: true, step: null, doneMeans: null })).toMatchObject({ yourStep: null, about: STATUS });
  });

  it('the row never says the generic tag text; a draft is marked in its one-line text too', () => {
    const node = { id: 'n', text: 'Lamp', tags: ['needs-human'] };
    expect(buildStepAsk(node, 'm').question).toBe(STEP_UNCLEAR);
    expect(buildStepAsk({ ...node, description: 'It dims now.' }, 'm')).toMatchObject({ question: 'It dims now.', step: { yourStep: null, about: 'It dims now.' } });
    expect(buildStepAsk(node, 'm', [], null, draft).question).toBe('Next step (AI draft): Try the lamp.');
    expect(buildBlockerAsk({ ...node, blockedReason: 'x' }, 'm').step).toBeUndefined();
  });

  it('Discuss starts from both lines, and a new step in free text loses its label', () => {
    const ask = buildStepAsk({ id: 'n', text: 'Lamp', tags: ['needs-human'] }, 'm', [], null, draft);
    const seed = discussSeed({ ask } as never, { mapId: 'm', mapName: 'M', ticket: null });
    expect(seed).toContain('Your step (drafted by AI — may be wrong): Try the lamp.');
    expect(seed).toContain('Done means (drafted by AI — may be wrong): It dims.');
    expect(parseDiscussProposal({ decision: 'Your step: Hold **it**', why: 'w' }, ask)).toMatchObject({ decision: 'Hold it', next: 'mine' });
  });
});

describe('writing the lines', () => {
  it('replaces the current lines, keeps the body, older steps and what is not given', () => {
    expect(setStepLines('Body.', { step: 'a', doneMeans: 'b' })).toBe('**Next step (a person): a**\n\n**Done means: b**\n\nBody.');
    expect(setStepLines('**Next step (a person): x**\n\n**Next step (a person): old**\n\nBody.', { step: 'a', doneMeans: 'b' })).toBe(
      '**Next step (a person): a**\n\n**Done means: b**\n\n**Next step (a person): old**\n\nBody.',
    );
    expect(setStepLines('**Next step (a person): x**\n\n**Done means: y**', { doneMeans: 'b' })).toBe('**Next step (a person): x**\n\n**Done means: b**');
    expect(setStepLines('**Next step (a person): x**\n\n**Done means: y**\n\nBody.', { step: 'a', doneMeans: '' })).toBe('**Next step (a person): a**\n\nBody.');
    expect(setStepLines(null, { step: 'a' })).toBe('**Next step (a person): a**');
  });

  it('keeps a replaced status as a paragraph, and writes rich text', () => {
    expect(setStepLines(`**Next step (a person): ${STATUS}**\n\nBody.`, { step: 'a', keep: STATUS })).toBe(`**Next step (a person): a**\n\n${STATUS}\n\nBody.`);
    const doc = setStepLines({ type: 'doc', content: [p('Next step (a person): x'), p('Body')] }, { step: 'a', doneMeans: 'b' });
    expect([nextStepOf(doc), doneMeansOf(doc), (doc as { content: unknown[] }).content.length]).toEqual(['a', 'b', 3]);
  });

  it('an answered step takes its Done means along; one without a step above it stays', () => {
    expect(replaceNextStep('**Next step (a person): x**\n\n**Done means: y**\n\nBody.', 'D')).toBe('**D**\n\nBody.');
    expect(replaceNextStep('**Done means: y**\n\nBody.', 'D')).toBe('**D**\n\n**Done means: y**\n\nBody.');
    expect(replaceNextStep({ type: 'doc', content: [p('Next step (a person): x'), p('Done means: y'), p('Body')] }, 'D')).toMatchObject({ content: [{}, p('Body')] });
  });

  it('a line is one line, without bold or its label', () => {
    expect(stepLineText(' Done means:  it\n**works** ')).toBe('it works');
  });
});

describe('setSessionStep', () => {
  it("takes the place of an older session line, and of the person's step only when told so", () => {
    const person = '**Next step (a person): x**\n\n**Done means: y**\n\nBody.';
    expect(setSessionStep(person, 'Run\nit', { replacePerson: true })).toBe('**Next step (a session): Run it**\n\nBody.');
    expect(setSessionStep(person, 'Run it', { replacePerson: false })).toBe(`**Next step (a session): Run it**\n\n${person}`);
    const again = setSessionStep('**Next step (a session): old**\n\nBody.', 'new', { replacePerson: false });
    expect(again).toBe('**Next step (a session): new**\n\nBody.');
    expect(sessionStepOf(again)).toBe('new');
    expect(sessionStepOf(person)).toBeNull();
    expect(setSessionStep(null, 'a', { replacePerson: true })).toBe('**Next step (a session): a**');
    const doc = { type: 'doc', content: [p('Next step (a person): x'), p('Body')] };
    const out = setSessionStep(doc, 'a', { replacePerson: true }) as { content: unknown[] };
    expect(out.content).toHaveLength(2);
    expect(sessionStepOf(out)).toBe('a');
  });
});
