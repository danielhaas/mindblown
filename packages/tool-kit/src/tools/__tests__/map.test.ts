/**
 * Tool-kit schema/handler regression tests for the map tools.
 *
 * Pins the MCP surface of update_map — specifically that `focusFactor`
 * round-trips through the tool so agents (Jenna et al.) can set a map's
 * capacity-leakage knob through their normal tools, not a direct REST call.
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { listMapsTool, updateMapTool } from '../map.js';
import type { ToolBackend } from '../../backend.js';
import { formatMergeRisk } from '../../formatters.js';

function makeRecordingBackend(): {
  backend: ToolBackend;
  lastUpdate: { mapId: string; fields: Record<string, unknown> } | null;
} {
  const state = { lastUpdate: null as { mapId: string; fields: Record<string, unknown> } | null };
  const backend = {
    updateMap: async (mapId: string, fields: Record<string, unknown>) => {
      state.lastUpdate = { mapId, fields };
      return { id: mapId, name: 'stub map' };
    },
  } as unknown as ToolBackend;
  return {
    backend,
    get lastUpdate() {
      return state.lastUpdate;
    },
  };
}

describe('update_map tool — focusFactor', () => {
  it('accepts a focusFactor in range', () => {
    const schema = z.object(updateMapTool.schema);
    expect(schema.parse({ mapId: 'm1', focusFactor: 0.5 }).focusFactor).toBe(0.5);
    expect(schema.parse({ mapId: 'm1', focusFactor: 1 }).focusFactor).toBe(1);
  });

  it('rejects a focusFactor above 1 or below the 0.05 floor', () => {
    const schema = z.object(updateMapTool.schema);
    expect(() => schema.parse({ mapId: 'm1', focusFactor: 1.5 })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', focusFactor: 0 })).toThrow();
  });

  it('forwards focusFactor to the backend', async () => {
    const recorder = makeRecordingBackend();
    const result = await updateMapTool.handler(recorder.backend, {
      mapId: 'm1',
      focusFactor: 0.4,
    } as never);
    expect(recorder.lastUpdate).not.toBeNull();
    expect(recorder.lastUpdate?.fields).toMatchObject({ focusFactor: 0.4 });
    // Undefined fields stripped (handler's clean-fields contract).
    expect('workerCount' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
    expect(result).toContain('stub map');
  });
});

// Leidang pull-queue knobs — update_map is the orchestrator's one-write
// control surface for the get_next_ticket queue (cap, fence, ranking).
describe('update_map tool — dispatch knobs', () => {
  const schema = z.object(updateMapTool.schema);

  it('accepts the three knobs and forwards them', async () => {
    const parsed = schema.parse({
      mapId: 'm1',
      maxActiveClaims: 12,
      dispatchGate: ['version:v-mvp', 'type:bug'],
      dispatchPolicy: ['bugs', 'size', 'priority', 'age'],
    });
    expect(parsed.maxActiveClaims).toBe(12);

    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, {
      mapId: 'm1',
      maxActiveClaims: 0,
      dispatchGate: [],
      dispatchPolicy: [],
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({
      maxActiveClaims: 0,
      dispatchGate: [],
      dispatchPolicy: [],
    });
  });

  it('rejects negative/fractional caps, off-vocabulary gates, unknown policy keys', () => {
    expect(() => schema.parse({ mapId: 'm1', maxActiveClaims: -1 })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', maxActiveClaims: 2.5 })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', dispatchGate: ['sprint:s1'] })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', dispatchGate: ['version:'] })).toThrow();
    // #265: "|" joins alternatives inside one entry
    expect(schema.parse({ mapId: 'm1', dispatchGate: ['type:bug|version:v-mvp'] }).dispatchGate).toEqual(['type:bug|version:v-mvp']);
    expect(() => schema.parse({ mapId: 'm1', dispatchGate: ['type:bug|sprint:s1'] })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', dispatchGate: ['type:bug|'] })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', dispatchPolicy: ['chaos'] })).toThrow();
  });

  it('accepts the milestone gate entry and policy key (#675) — the entry on its own only', () => {
    const parsed = schema.parse({ mapId: 'm1', dispatchGate: ['milestone:current', 'type:bug'], dispatchPolicy: ['bugs', 'priority', 'milestone', 'age'] });
    expect(parsed.dispatchGate).toEqual(['milestone:current', 'type:bug']);
    expect(parsed.dispatchPolicy).toEqual(['bugs', 'priority', 'milestone', 'age']);
    expect(() => schema.parse({ mapId: 'm1', dispatchGate: ['type:bug|milestone:current'] })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', dispatchGate: ['milestone:M1'] })).toThrow();
  });
});

// mix:bugs=<N> — the one parametric dispatchPolicy entry. The MCP surface
// must accept it next to the enum keys (round-trip to the backend) and
// reject malformed or duplicated entries loudly.
describe('update_map tool — dispatchPolicy mix:bugs entry', () => {
  const schema = z.object(updateMapTool.schema);

  it('accepts the enum keys plus one mix entry and round-trips it to the backend', async () => {
    const policy = ['priority', 'size', 'age', 'mix:bugs=40'];
    expect(schema.parse({ mapId: 'm1', dispatchPolicy: policy }).dispatchPolicy).toEqual(policy);

    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', dispatchPolicy: policy } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ dispatchPolicy: policy });
  });

  it('accepts the boundary ratios 0 (inert) and 100 (bugs first)', () => {
    expect(schema.parse({ mapId: 'm1', dispatchPolicy: ['mix:bugs=0'] }).dispatchPolicy).toEqual(['mix:bugs=0']);
    expect(schema.parse({ mapId: 'm1', dispatchPolicy: ['bugs', 'mix:bugs=100'] }).dispatchPolicy).toEqual(['bugs', 'mix:bugs=100']);
  });

  it('rejects out-of-range and malformed mix entries', () => {
    for (const bad of ['mix:bugs=101', 'mix:bugs=-1', 'mix:bugs=x', 'mix:bugs=', 'mix:bugs=4.5', 'mix:bugs=040']) {
      expect(() => schema.parse({ mapId: 'm1', dispatchPolicy: [bad] }), bad).toThrow();
    }
  });

  it('rejects more than one mix entry', () => {
    expect(() => schema.parse({ mapId: 'm1', dispatchPolicy: ['mix:bugs=40', 'mix:bugs=60'] })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', dispatchPolicy: ['mix:bugs=40', 'priority', 'mix:bugs=40'] })).toThrow();
  });

  it('an off-vocabulary key gets one message naming BOTH alternatives', () => {
    // A union of enum + regex used to surface only the regex branch's
    // message for ["nonsense"], reading as if mix:bugs were the only shape.
    // (ZodError.message JSON-escapes the inner quotes, so match the
    // unquoted fragments of the one refine message.)
    const off = () => schema.parse({ mapId: 'm1', dispatchPolicy: ['nonsense'] });
    expect(off).toThrow(/policy entries must be/);
    expect(off).toThrow(/mix:bugs=<N>/);
  });
});

// Phase column — update_map is the write surface for the map's PhaseDef
// list (add / rename / reorder in REPLACE mode). The handler normalizes:
// missing ids are generated, missing positions default to the array index.
describe('update_map tool — phases', () => {
  it('accepts a full PhaseDef array', () => {
    const schema = z.object(updateMapTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      phases: [
        { id: 'ph-1', name: 'M1', position: 0 },
        { id: 'ph-2', name: 'M2', position: 1, color: '#ff0000', targetDate: null },
      ],
    });
    expect(parsed.phases).toHaveLength(2);
  });

  it('rejects entries without a name', () => {
    const schema = z.object(updateMapTool.schema);
    expect(() => schema.parse({ mapId: 'm1', phases: [{ id: 'ph-1' }] })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', phases: [{ name: '' }] })).toThrow();
  });

  it('forwards a reorder (position swap) to the backend with ids intact', async () => {
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, {
      mapId: 'm1',
      phases: [
        { id: 'ph-2', name: 'M2', position: 0 },
        { id: 'ph-1', name: 'M1', position: 1 },
      ],
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({
      phases: [
        { id: 'ph-2', name: 'M2', position: 0 },
        { id: 'ph-1', name: 'M1', position: 1 },
      ],
    });
  });

  it('generates an id for new entries and defaults position to the array index', async () => {
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, {
      mapId: 'm1',
      phases: [
        { id: 'ph-1', name: 'M1', position: 0 },
        { name: 'M9' }, // new phase: no id, no position
      ],
    } as never);
    const sent = (recorder.lastUpdate?.fields.phases ?? []) as Array<{
      id: string;
      name: string;
      position: number;
    }>;
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ id: 'ph-1', name: 'M1', position: 0 });
    expect(sent[1].name).toBe('M9');
    expect(sent[1].position).toBe(1);
    expect(typeof sent[1].id).toBe('string');
    expect(sent[1].id.length).toBeGreaterThan(0);
  });

  it('does not send phases when omitted', async () => {
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, {
      mapId: 'm1',
      name: 'renamed',
    } as never);
    expect('phases' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
  });
});

// Profile routing table (#262) — update_map is how an operator activates
// (or clears) profile-based pull eligibility; null must round-trip so the
// queue can be returned to profile-blind.
describe('update_map tool — profilePolicy', () => {
  const schema = z.object(updateMapTool.schema);

  it('accepts a threshold object, a partial one, and null', () => {
    expect(schema.parse({ mapId: 'm1', profilePolicy: { heavyMinHours: 8, lightMaxHours: 2 } }).profilePolicy)
      .toEqual({ heavyMinHours: 8, lightMaxHours: 2 });
    expect(schema.parse({ mapId: 'm1', profilePolicy: {} }).profilePolicy).toEqual({});
    expect(schema.parse({ mapId: 'm1', profilePolicy: null }).profilePolicy).toBeNull();
  });

  it('rejects unknown keys and non-positive thresholds', () => {
    expect(() => schema.parse({ mapId: 'm1', profilePolicy: { heavyMinDays: 1 } })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', profilePolicy: { heavyMinHours: 0 } })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', profilePolicy: { lightMaxHours: -2 } })).toThrow();
  });

  it('forwards the object — and an explicit null clear — to the backend', async () => {
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, {
      mapId: 'm1',
      profilePolicy: { heavyMinHours: 16 },
    } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ profilePolicy: { heavyMinHours: 16 } });

    await updateMapTool.handler(recorder.backend, { mapId: 'm1', profilePolicy: null } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ profilePolicy: null });
  });

  it('omitting the field does not touch it (no accidental clears)', async () => {
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', name: 'renamed' } as never);
    expect('profilePolicy' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
  });
});


// Archive switch — the one write that has to reach agents, because "on
// hold" only means anything if the fleet's own tools can see and set it.
describe('update_map tool — archived', () => {
  const schema = z.object(updateMapTool.schema);

  it('accepts archived true/false and rejects non-booleans', () => {
    expect(schema.parse({ mapId: 'm1', archived: true }).archived).toBe(true);
    expect(schema.parse({ mapId: 'm1', archived: false }).archived).toBe(false);
    expect(() => schema.parse({ mapId: 'm1', archived: 'yes' })).toThrow();
  });

  it('forwards archived to the backend', async () => {
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', archived: true } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ archived: true });
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', archived: false } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ archived: false });
  });
});

describe('list_maps tool — archived maps', () => {
  it('lists archived maps last, marked, under an on-hold header', async () => {
    const backend = {
      listMaps: async () => [
        { id: 'a', workspaceId: 'w', name: 'Frozen', computedProgress: 40, healthSignal: 'behind', archivedAt: '2026-09-26T08:00:00.000Z' },
        { id: 'b', workspaceId: 'w', name: 'Live', computedProgress: 10, healthSignal: 'on_track', archivedAt: null },
      ],
    } as unknown as ToolBackend;
    const out = await listMapsTool.handler(backend, {} as never);
    const lines = out.split('\n');
    expect(lines[0]).toContain('Live');
    expect(lines[0]).not.toContain('ARCHIVED');
    expect(out).toContain('Archived (1) — on hold, no automated actions:');
    expect(lines[lines.length - 1]).toContain('Frozen');
    expect(lines[lines.length - 1]).toContain('[ARCHIVED since 2026-09-26]');
  });
});

// Public-holiday calendar (#110) — must reach the backend through the MCP
// surface, not only via REST.
describe('update_map tool — holiday calendar (#110)', () => {
  it('accepts a country or country-region code and YYYY-MM-DD overrides', () => {
    const schema = z.object(updateMapTool.schema);
    expect(schema.parse({ mapId: 'm1', holidayJurisdiction: 'CH-ZH' }).holidayJurisdiction).toBe('CH-ZH');
    expect(schema.parse({ mapId: 'm1', holidayJurisdiction: null }).holidayJurisdiction).toBeNull();
    expect(() => schema.parse({ mapId: 'm1', holidayJurisdiction: 'Switzerland' })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', holidayOverrides: { add: ['31.12.2026'], remove: [] } })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', holidayOverrides: { add: [] } })).toThrow();
  });

  it('forwards both fields to the backend', async () => {
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, {
      mapId: 'm1',
      holidayJurisdiction: 'LI',
      holidayOverrides: { add: ['2026-12-31'], remove: [] },
    } as never);
    expect(recorder.lastUpdate?.fields).toEqual({
      holidayJurisdiction: 'LI',
      holidayOverrides: { add: ['2026-12-31'], remove: [] },
    });
  });
});

// Daily self-check (server lint/daily.ts): the per-rule auto-fix switch.
describe('update_map tool — lintAutoFix', () => {
  const schema = z.object(updateMapTool.schema);

  it('accepts auto rules with a boolean and forwards them', async () => {
    const recorder = makeRecordingBackend();
    const parsed = schema.parse({ mapId: 'm1', lintAutoFix: { 'stalled-unclaimed': false } });
    await updateMapTool.handler(recorder.backend, parsed as never);
    expect(recorder.lastUpdate?.fields.lintAutoFix).toEqual({ 'stalled-unclaimed': false });
  });

  it('rejects a rule that has no auto-fix', () => {
    expect(() => schema.parse({ mapId: 'm1', lintAutoFix: { 'unestimated-leaf': false } })).toThrow();
  });
});

describe.each(['wikiEditsNeedApproval', 'aiSortWikiPages', 'askWikiQuestions', 'holdSameFiles'])('update_map tool — %s', (field) => {
  it('forwards the switch, off included', async () => {
    const recorder = makeRecordingBackend();
    for (const on of [true, false]) {
      await updateMapTool.handler(recorder.backend, z.object(updateMapTool.schema).parse({ mapId: 'm1', [field]: on }) as never);
      expect(recorder.lastUpdate?.fields).toEqual({ [field]: on });
    }
  });
});

// Personal leave (#664): who does the map's work, through the MCP surface.
describe('update_map tool — workers', () => {
  it('forwards the workers list to the backend', async () => {
    const recorder = makeRecordingBackend();
    const ids = ['11111111-1111-4111-8111-111111111111'];
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', workers: ids } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ workers: ids });
  });

  it('accepts an empty list (nobody\'s leave applies) and rejects a non-list', () => {
    const schema = z.object(updateMapTool.schema);
    expect(schema.parse({ mapId: 'm1', workers: [] }).workers).toEqual([]);
    expect(() => schema.parse({ mapId: 'm1', workers: 'dan' })).toThrow();
  });
});

// Merged, not live — the deploy probe must reach the backend through the MCP surface.
describe('update_map tool — deploy probe', () => {
  it('accepts a URL, "none" and null', () => {
    const schema = z.object(updateMapTool.schema);
    expect(schema.parse({ mapId: 'm1', deployProbe: 'https://navy.example/api/version' }).deployProbe).toBe('https://navy.example/api/version');
    expect(schema.parse({ mapId: 'm1', deployProbe: 'none' }).deployProbe).toBe('none');
    expect(schema.parse({ mapId: 'm1', deployProbe: null }).deployProbe).toBeNull();
  });

  it('forwards it to the backend', async () => {
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', deployProbe: 'https://navy.example/api/version' } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ deployProbe: 'https://navy.example/api/version' });
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', deployProbe: null } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ deployProbe: null });
  });
});

describe('update_map tool — mergeRisk (#740)', () => {
  const schema = z.object(updateMapTool.schema);

  it('accepts a level and path globs, null for the defaults; refuses an unknown level or key', () => {
    expect(schema.parse({ mapId: 'm1', mergeRisk: { approvalAt: 'low', highPaths: ['worker/merge*'] } }).mergeRisk).toEqual({ approvalAt: 'low', highPaths: ['worker/merge*'] });
    expect(schema.parse({ mapId: 'm1', mergeRisk: null }).mergeRisk).toBeNull();
    expect(() => schema.parse({ mapId: 'm1', mergeRisk: { approvalAt: 'never' } })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', mergeRisk: { off: true } })).toThrow();
  });

  it('forwards it and reads the saved setting back', async () => {
    const state: { fields: Record<string, unknown> | null } = { fields: null };
    const backend = {
      updateMap: async (mapId: string, fields: Record<string, unknown>) => {
        state.fields = fields;
        return { id: mapId, name: 'stub map', mergeRisk: { approvalAt: 'high', highPaths: ['worker/merge*'], safePaths: [] } };
      },
    } as unknown as ToolBackend;
    const out = await updateMapTool.handler(backend, { mapId: 'm1', mergeRisk: { highPaths: ['worker/merge*'] } } as never);
    expect(state.fields).toEqual({ mergeRisk: { highPaths: ['worker/merge*'] } });
    expect(out).toContain('Merge risk: high-risk PRs wait for a person (high paths: worker/merge*)');
  });

  it('additiveDbMayMerge: a boolean, forwarded, shown when on (get_map uses the same line)', async () => {
    expect(schema.parse({ mapId: 'm1', mergeRisk: { additiveDbMayMerge: true } }).mergeRisk).toEqual({ additiveDbMayMerge: true });
    expect(() => schema.parse({ mapId: 'm1', mergeRisk: { additiveDbMayMerge: 'yes' } })).toThrow();
    const backend = {
      updateMap: async (mapId: string) => ({ id: mapId, name: 'stub map', mergeRisk: { approvalAt: 'high', highPaths: [], safePaths: [], additiveDbMayMerge: true } }),
    } as unknown as ToolBackend;
    const out = await updateMapTool.handler(backend, { mapId: 'm1', mergeRisk: { additiveDbMayMerge: true } } as never);
    expect(out).toContain('Merge risk: high-risk PRs wait for a person; additive database changes may merge by themselves');
    expect(formatMergeRisk({ approvalAt: 'high', highPaths: [], safePaths: [], additiveDbMayMerge: false })).toBe('Merge risk: high-risk PRs wait for a person');
  });

  it('switching it on over an API key: the server refusal comes back as an error', async () => {
    const backend = {
      updateMap: async () => {
        throw new Error('Letting additive database changes merge by themselves is switched on in the map settings, by a person in the browser — not with an API key');
      },
    } as unknown as ToolBackend;
    await expect(updateMapTool.handler(backend, { mapId: 'm1', mergeRisk: { additiveDbMayMerge: true } } as never)).rejects.toThrow(/not with an API key/);
  });
});


describe('update_map tool — docsFill', () => {
  it('accepts the setting and forwards it to the backend', async () => {
    const schema = z.object(updateMapTool.schema);
    expect(schema.safeParse({ mapId: 'm1', docsFill: false }).success).toBe(true);
    expect(schema.safeParse({ mapId: 'm1', docsFill: 'no' }).success).toBe(false);
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', docsFill: false } as never);
    expect(recorder.lastUpdate).toEqual({ mapId: 'm1', fields: { docsFill: false } });
  });
});

describe('update_map tool — docDriftSweep', () => {
  it('accepts the opt-in and forwards it to the backend', async () => {
    const schema = z.object(updateMapTool.schema);
    expect(schema.safeParse({ mapId: 'm1', docDriftSweep: true }).success).toBe(true);
    expect(schema.safeParse({ mapId: 'm1', docDriftSweep: 'yes' }).success).toBe(false);
    const recorder = makeRecordingBackend();
    await updateMapTool.handler(recorder.backend, { mapId: 'm1', docDriftSweep: true } as never);
    expect(recorder.lastUpdate).toEqual({ mapId: 'm1', fields: { docDriftSweep: true } });
  });
});
