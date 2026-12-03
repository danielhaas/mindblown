/**
 * The prompts that write and check docs from the code — snapshots, so a
 * change to what the AI is told shows in review. The rule that matters
 * (a wiki claim the dev found wrong came from a stale comment: "every write
 * route is audited", `boat_rows (4–10)` where the API accepts 5, 6 or 10):
 * a number, range or "every X does Y" claim cites the code that enforces
 * it, never a comment — in the fill, "Add this to the docs" and the
 * doc-drift sweep; the second check refutes a claim only a comment backs.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

import { CODE_OVER_COMMENTS_RULE, type DocsGapEntry } from '@mindblown/core';
import { DOC_CHECK_SYSTEM_PROMPT, DOC_WRITE_SYSTEM_PROMPT } from '../askDocs.js';
import { DOC_DRIFT_SYSTEM_PROMPT } from '../docDrift.js';
import { docsFillBrief } from '../docsFill.js';
import { WRONG_CHECK_SYSTEM_PROMPT } from '../showcaseWrong.js';
import { ASK_CANT_EDIT_LINE, showcaseSystemPrompt } from '../../ai/showcaseChat.js';

const api: DocsGapEntry = { kind: 'api', title: 'API', status: 'missing', doc: null, missing: [], target: 'docs/api.md' };
const fillBrief = docsFillBrief({ mapName: 'Navy', gap: { pages: [api], toWrite: [api] } });

describe('writers check claims against code, not comments', () => {
  it.each([
    ['Add this to the docs (writer)', DOC_WRITE_SYSTEM_PROMPT],
    ['the doc-drift sweep', DOC_DRIFT_SYSTEM_PROMPT],
    ['the docs fill brief', fillBrief],
    ['"This is wrong" check', WRONG_CHECK_SYSTEM_PROMPT],
  ])('%s carries the code-over-comments rule', (_name, prompt) => {
    expect(prompt).toContain(CODE_OVER_COMMENTS_RULE);
  });

  it('the second check fails a claim backed only by a comment', () => {
    expect(DOC_CHECK_SYSTEM_PROMPT).toMatch(/\(d\) a number, range, limit, list of allowed values, or "every X does Y"[^\n]*backed only by a comment or docstring/);
    expect(DOC_CHECK_SYSTEM_PROMPT).toContain('the code accepts only 5, 6 or 10');
  });

  it('writers fence code blocks and leave the Sources line to MindBlown', () => {
    expect(DOC_WRITE_SYSTEM_PROMPT).toContain('Never a bare "yaml" or "sh" line');
    expect(DOC_WRITE_SYSTEM_PROMPT).toContain('no "Sources:" line in the body');
    expect(fillBrief).toContain('exactly one `Sources:` line per page or section');
  });

  it('snapshots', () => {
    expect(DOC_WRITE_SYSTEM_PROMPT).toMatchSnapshot('doc-write');
    expect(DOC_CHECK_SYSTEM_PROMPT).toMatchSnapshot('doc-check');
    expect(DOC_DRIFT_SYSTEM_PROMPT).toMatchSnapshot('doc-drift');
    expect(fillBrief).toMatchSnapshot('docs-fill-brief');
    expect(WRONG_CHECK_SYSTEM_PROMPT).toMatchSnapshot('wrong-check');
  });
});

describe('Ask: the answer says what the button does', () => {
  it('"I can\'t edit, but you can add this answer to the docs below" — never a bare "I can\'t edit docs"', () => {
    const prompt = showcaseSystemPrompt({ mapId: 'm1', mapName: 'Navy', view: { showcase: null, chapters: [] } as never, chapterTitle: null });
    expect(ASK_CANT_EDIT_LINE).toBe("I can't edit, but you can add this answer to the docs below.");
    expect(prompt).toContain(`say exactly: "${ASK_CANT_EDIT_LINE}"`);
    expect(prompt).toContain('"Add this to the docs" button under your answer');
  });
});
