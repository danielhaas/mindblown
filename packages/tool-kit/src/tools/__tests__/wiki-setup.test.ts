/**
 * wiki_setup_status and file_wiki_reader_fix on the MCP surface: the card's
 * steps as the REST route returns them (built by core wikiSetupSteps),
 * each with its state, why it is not possible, what is under way and the
 * tool that finishes it; the hidden-path hits; "File a fix".
 */
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { wikiSetupSteps, type WikiReaderSummary, type WikiSetupStatus } from '@mindblown/core';
import { fileWikiReaderFixTool, wikiSetupStatusTool } from '../wikiSetup.js';
import { allTools } from '../../index.js';
import type { ToolBackend } from '../../backend.js';

const readers: WikiReaderSummary = {
  hiddenFiles: 3,
  byReason: [
    { reason: 'deploy/', count: 2 },
    { reason: 'matches **/.env{,.*}', count: 1 },
  ],
  scanned: { docs: 3, chapters: 2, dives: 0 },
  skippedDocs: 0,
  hits: [
    { kind: 'doc', id: 'docs/operations.md', title: 'docs/operations.md', paths: ['deploy/ship.sh'] },
    { kind: 'chapter', id: 'ch1', title: 'How it ships', paths: ['deploy/ship.sh'] },
  ],
};

function status(over: Partial<Parameters<typeof wikiSetupSteps>[0]> = {}): WikiSetupStatus {
  const input = {
    repo: { owner: 'dan', name: 'sonarpipe', forgeKind: 'gitea' as const, problem: null },
    fleet: { name: 'big-blower' },
    aiPolicy: 'local' as const,
    aiModel: 'qwen3-coder',
    gap: null,
    gapError: 'forge down',
    docsFillTicket: { id: 'n-fill', text: 'Fill the docs', status: 'in_progress' },
    structure: { topics: 3, startHere: 2, pages: 6, waits: false },
    tour: { status: 'draft' as const },
    tourTicket: null,
    tourTicketDone: null,
    docDriftSweep: false,
    weekly: { enabled: false, weekday: 5 },
    readers,
    readersError: null,
    readerFixTicket: null,
    dismissed: ['weeklyMail'],
    ...over,
  };
  return { mapId: 'm1', mapName: 'Sonarpipe', ...wikiSetupSteps(input), aiModel: input.aiModel, weekly: input.weekly, gap: null, readers: input.readers };
}

describe('wiki_setup_status', () => {
  it('is registered and takes a mapId', () => {
    expect(allTools.some((t) => t.name === 'wiki_setup_status')).toBe(true);
    expect(allTools.some((t) => t.name === 'file_wiki_reader_fix')).toBe(true);
    expect(z.object(wikiSetupStatusTool.schema).parse({ mapId: 'm1' })).toEqual({ mapId: 'm1' });
  });

  it('round trip: every step with its state, the tool that finishes it, the hits', async () => {
    const getWikiSetup = vi.fn(async () => status());
    const out = await wikiSetupStatusTool.handler({ getWikiSetup } as unknown as ToolBackend, { mapId: 'm1' });
    expect(getWikiSetup).toHaveBeenCalledWith('m1');
    expect(out).toContain('Wiki setup of "Sonarpipe": 4/8 wanted steps done.');
    expect(out).toContain('1. [x] Repository connected — dan/sonarpipe on Gitea.');
    expect(out).toContain('2. [x] AI on for this map — Answers come from the local model qwen3-coder — slower answers');
    expect(out).toContain('3. [ ] Docs filled — The docs could not be read: forge down');
    expect(out).toContain('6. [ ] Tour published — The draft waits for your review');
    expect(out).toContain("How: The owner reviews the draft in the Wiki tab (Tours) and clicks Publish — never publish it for them.");
    expect(out).toContain('How: update_map(docDriftSweep: true).');
    // Dismissed: shown as such, no How.
    expect(out).toMatch(/8\. \[ \] Weekly "what changed" mail on \(dismissed by the owner\) — [^\n]*\n9\./);
    expect(out).toContain('How: file_wiki_reader_fix');
    expect(out).toContain('Hidden from readers: deploy/ (2), matches **/.env{,.*} (1).');
    expect(out).toContain('- Doc docs/operations.md cites deploy/ship.sh');
    expect(out).toContain('- Tour chapter "How it ships" [id: ch1] cites deploy/ship.sh');
    expect(out).toContain('Next: Docs filled.');
  });

  it('not possible: says why; under way: names the ticket; all done: Wiki ready', async () => {
    const blocked = status({ fleet: null, docsFillTicket: null, gap: { pages: [], toWrite: [{ kind: 'api', title: 'API', status: 'missing', doc: null, missing: [], target: 'docs/api.md' }] }, gapError: null });
    const out1 = await wikiSetupStatusTool.handler({ getWikiSetup: async () => blocked } as unknown as ToolBackend, { mapId: 'm1' });
    expect(out1).toContain('3. [-] Docs filled — To write: API (missing).\n   Not possible: no fleet works this map');

    const underWay = status({ gap: { pages: [], toWrite: [{ kind: 'api', title: 'API', status: 'missing', doc: null, missing: [], target: 'docs/api.md' }] }, gapError: null });
    const out2 = await wikiSetupStatusTool.handler({ getWikiSetup: async () => underWay } as unknown as ToolBackend, { mapId: 'm1' });
    expect(out2).toContain('Under way: "Fill the docs" [id: n-fill, status in_progress].');

    const ready = status({
      gap: { pages: [], toWrite: [] },
      gapError: null,
      docsFillTicket: null,
      tour: { status: 'published' },
      docDriftSweep: true,
      readers: { ...readers, hits: [] },
    });
    const out3 = await wikiSetupStatusTool.handler({ getWikiSetup: async () => ready } as unknown as ToolBackend, { mapId: 'm1' });
    expect(out3).toContain('8/8 wanted steps done — Wiki ready ✓');
    expect(out3).not.toContain('Next:');
  });
});

describe('wiki_setup_status — a draft ticket done, nothing imported', () => {
  it('"Tour drafted" stays open: the PR merged but the draft was not imported — import_showcase_draft', async () => {
    const lost = status({ tour: null, tourTicketDone: { id: 'n-draft', text: 'Showcase draft', status: 'done' } });
    const out = await wikiSetupStatusTool.handler({ getWikiSetup: async () => lost } as unknown as ToolBackend, { mapId: 'm1' });
    expect(out).toContain('5. [ ] Tour drafted — PR merged but the draft was not imported (ticket “Showcase draft” is done) — Import now.');
    expect(out).toContain('How: import_showcase_draft');
    // Imported: done again, whatever the ticket.
    const imported = status({ tourTicketDone: { id: 'n-draft', text: 'Showcase draft', status: 'done' } });
    expect(imported.steps.find((s) => s.id === 'tourDraft')).toMatchObject({ state: 'done', action: null });
  });
});

describe('wiki_setup_status — structure', () => {
  it('names propose_wiki_structure, and leaves the approval to a person', async () => {
    const text = async (waits: boolean) =>
      wikiSetupStatusTool.handler({ getWikiSetup: async () => status({ structure: { topics: 0, startHere: 0, pages: 6, waits } }) } as unknown as ToolBackend, { mapId: 'm1' });
    expect(await text(false)).toMatch(/4\. \[ \] Structure — .*\n   How: propose_wiki_structure/);
    expect(await text(true)).toMatch(/4\. \[ \] Structure — .*waits for your review\.\n   How: A person reviews .* never approve it for them/);
  });
});

describe('file_wiki_reader_fix', () => {
  it('files the ticket and lists what it rewrites', async () => {
    const fileWikiReaderFix = vi.fn(async () => ({ node: { id: 'n1', text: 'Wiki: rewrite 2 sections' }, created: true, hits: readers.hits, message: 'Ticket created: “Wiki: rewrite 2 sections”.' }));
    const out = await fileWikiReaderFixTool.handler({ fileWikiReaderFix } as unknown as ToolBackend, { mapId: 'm1' });
    expect(fileWikiReaderFix).toHaveBeenCalledWith('m1');
    expect(out).toContain('Ticket: "Wiki: rewrite 2 sections" [id: n1].');
    expect(out).toContain('- docs/operations.md cites deploy/ship.sh');
    expect(out).toContain('- chapter "How it ships" cites deploy/ship.sh');
  });
});
