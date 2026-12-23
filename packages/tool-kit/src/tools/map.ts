import { z } from 'zod';
import { DISPATCH_POLICY_KEYS, LINT_AUTO_RULES, MIX_BUGS_PREFIX, MIX_BUGS_REGEX, projectSetup } from '@mindblown/core';
import type { LintRuleId, MergeRiskPolicy, SetupStepId, TrustLevelPolicy, TrustPolicy } from '@mindblown/core';
import { formatMergeRisk } from '../formatters.js';
import { defineTool } from '../spec.js';
import { filterMapData, formatMapTree } from '../formatters.js';

/** One untrusted level's knobs in a trust policy (#491). */
const trustLevelSchema = z
  .object({
    dispatch: z.enum(['auto', 'approval']).describe('"auto" = the queue hands the ticket out; "approval" = a person approves it first.'),
    merge: z.enum(['auto', 'pr-only']).describe('"auto" = the worker may merge; "pr-only" = it stops at the pull request.'),
  })
  .strict();

export const listMapsTool = defineTool({
  name: 'list_maps',
  description:
    'List all maps with name, progress percentage, and health signal. Archived maps are listed last and marked [ARCHIVED] — they are on hold: do not create, update, claim, triage or sync anything on them unless a human explicitly asks. Unarchive with update_map(archived: false).',
  schema: {},
  handler: async (backend) => {
    const maps = await backend.listMaps();
    if (maps.length === 0) return 'No maps found.';
    const active = maps.filter((m) => !m.archivedAt);
    const archived = maps.filter((m) => m.archivedAt);
    const line = (m: (typeof maps)[number]) => {
      const health =
        m.healthSignal === 'on_track' ? '[OK]' : m.healthSignal === 'at_risk' ? '[AT RISK]' : '[BEHIND]';
      const tag = m.archivedAt ? ` [ARCHIVED since ${m.archivedAt.slice(0, 10)}]` : '';
      return `- ${m.name} (id: ${m.id}, workspaceId: ${m.workspaceId}) — ${Math.round(m.computedProgress)}% complete ${health}${tag}`;
    };
    const lines = active.map(line);
    if (archived.length > 0) {
      lines.push('', `Archived (${archived.length}) — on hold, no automated actions:`);
      lines.push(...archived.map(line));
    }
    return lines.join('\n');
  },
});

export const getMapTool = defineTool({
  name: 'get_map',
  description:
    "Get a map's tree structure with computed fields (effort, progress, health). Optionally filter to only show nodes matching criteria (ancestors are kept to preserve tree structure).",
  schema: {
    mapId: z.string().describe('The map ID'),
    status: z.string().optional().describe('Filter by status (e.g. "in_progress", "done")'),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional().describe('Filter by priority level'),
    healthSignal: z
      .enum(['on_track', 'at_risk', 'behind'])
      .optional()
      .describe('Filter by health signal'),
    tag: z.string().optional().describe('Filter by tag — show only nodes that have this tag'),
  },
  handler: async (backend, { mapId, status, priority, healthSignal, tag }) => {
    const data = await backend.getMap(mapId);
    const hasFilters =
      status !== undefined || priority !== undefined || healthSignal !== undefined || tag !== undefined;
    const filtered = hasFilters ? filterMapData(data, { status, priority, healthSignal, tag }) : data;
    const header = hasFilters
      ? `[Filtered: ${[
          status && `status=${status}`,
          priority && `priority=${priority}`,
          healthSignal && `health=${healthSignal}`,
          tag && `tag=${tag}`,
        ]
          .filter(Boolean)
          .join(', ')}]\n\n`
      : '';
    return header + formatMapTree(filtered);
  },
});

export const createMapTool = defineTool({
  name: 'create_map',
  description:
    'Create a new map/project. For a private project set aiPolicy at creation: "local" keeps every AI feature on the self-hosted model, "none" disables AI for the map; "any" (default) follows the server-wide provider.',
  schema: {
    name: z.string().describe('Map name'),
    description: z.string().optional().describe('Map description'),
    aiPolicy: z
      .enum(['any', 'local', 'none'])
      .optional()
      .describe('Which LLM the map\'s content may reach (#375): "any" (default) follows the server-wide provider; "local" uses only the local model and never Claude; "none" disables every AI feature for this map. Can be changed later with update_map.'),
  },
  handler: async (backend, { name, description, aiPolicy }) => {
    const result = await backend.createMap(name, description, aiPolicy ? { aiPolicy } : undefined);
    return `Created map "${name}" with id: ${result.id}${aiPolicy ? ` (AI policy: ${aiPolicy})` : ''}`;
  },
});

export const updateMapTool = defineTool({
  name: 'update_map',
  description:
    "Update a map's name, description, WIP limit, Gantt scheduling anchors, worker count, focus factor, phases, public-holiday calendar (holidayJurisdiction / holidayOverrides), the people who do the work (workers — their personal leave moves the schedule), deploy probe (deployProbe), or issue auto-import setting. phases is the map's project-phase definition list ({id, name, position} — statusWorkflow idiom); pass the COMPLETE new array to add, rename, or reorder phases. Keep existing ids stable when renaming/reordering — nodes reference phases by id (node.phaseId), so a changed id orphans them. Omit id on a NEW entry and one is generated. wipLimit is a soft cap on how many nodes may sit in an in_progress status. projectStartDate anchors day 0 of the computed schedule (Gantt view). hoursPerDay sets the hours→days conversion when effortUnit is \"hours\" (default 8). workerCount is the parallel-track count the schedule projects onto (view knob, default 1 = strict serial). focusFactor (0.05–1.0, default 1) is the fraction of calendar time that actually reaches planned-ticket work — set it below 1 to stretch the velocity-adjusted completion forecast for meetings/support/firefighting/unplanned work (e.g. 0.5 = half of each day reaches planned work, so forecasts take twice as long). autoImportNewIssues toggles whether new issues on the bound repo (GitHub or Gitea) auto-create nodes under the map's inbox node. maxActiveClaims / dispatchGate / dispatchPolicy configure the get_next_ticket pull queue: maxActiveClaims caps this map's concurrently claimed nodes (0 = hold, grants nothing — the default; on a map in a fleet it is the map's ceiling, and the fleet's own cap from update_fleet limits all its maps together); dispatchGate is an AND-filter fencing what the queue hands out (entries \"version:<versionId>\" or \"type:bug\", or several joined by \"|\" inside one entry to accept ANY of them, e.g. \"type:bug|version:<id>\" = bugs first, the release as fallback; empty = no fence; a ticket outside the gate is invisible, not deprioritized — an idle fleet with ready work outside it asks the map owner, and new unversioned leaves get the active version); dispatchPolicy is the ordered ranking of the gated ready set (keys bugs/priority/size/age; empty = default [\"bugs\",\"priority\",\"age\"]; optionally ONE parametric entry \"mix:bugs=<0-100>\" that deterministically interleaves bugs and non-bugs at that percentage — each class sorted by the remaining keys, 0 = inert, 100 = all bugs first, a drained class is back-filled by the other); profilePolicy activates profile routing for get_next_ticket (heavy = first refusal on P0-or-big tickets, light = only small P2/P3 tickets, standard/unknown = everything else; unestimated tickets go to everyone) — thresholds in hours ({heavyMinHours, lightMaxHours}, defaults: one day / 2h), estimates normalized from the map's effortUnit via hoursPerDay; null (the default) keeps the queue profile-blind. fleetId connects the map to a worker fleet (null disconnects), fleetShare is its weight there. productId puts the map in a product (null takes it out). trustPolicy (admin only) sets who may run the fleet on this map. Pass nullable fields as null to clear.",
  schema: {
    mapId: z.string().describe('The map ID'),
    name: z.string().optional().describe('New map name'),
    description: z.string().nullable().optional().describe('New map description'),
    wipLimit: z.number().nullable().optional().describe('Soft WIP limit on in-progress nodes (null to disable)'),
    projectStartDate: z
      .string()
      .nullable()
      .optional()
      .describe('Gantt anchor date (ISO YYYY-MM-DD); null = use today'),
    hoursPerDay: z
      .number()
      .min(0.1)
      .optional()
      .describe('Working hours per day for Gantt conversion when effortUnit is "hours" (default 8)'),
    workerCount: z
      .number()
      .min(1)
      .max(100)
      .optional()
      .describe('Number of parallel work tracks the schedule projects onto (view knob, default 1 = strict serial single-worker view; higher = more parallelism).'),
    focusFactor: z
      .number()
      .min(0.05)
      .max(1)
      .optional()
      .describe('Fraction of calendar time reaching planned-ticket work (0.05–1.0, default 1). Below 1 stretches the velocity-adjusted completion forecast to absorb meetings/support/unplanned work (0.5 = half of each day reaches planned work).'),
    maxActiveClaims: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Cap on this map's concurrently claimed nodes for the get_next_ticket pull queue. 0 = hold: the queue grants nothing and in-flight work drains naturally (default 0). On a map connected to a fleet it is the map's ceiling inside the fleet; the fleet's own maxActiveClaims (update_fleet) caps all its maps together."),
    dispatchGate: z
      .array(
        z
          .string()
          .regex(
            /^((version:[^|]+|type:bug)(\|(version:[^|]+|type:bug))*|milestone:current)$/,
            'gate entries must be "version:<versionId>" or "type:bug", or several joined by "|" (any of them), or "milestone:current" on its own',
          ),
      )
      .optional()
      .describe('Pull-queue AND-filter (REPLACE mode — the full new array). Entries: "version:<versionId>" (effective version, ancestor-inherited) and "type:bug" (node tagged "bug" or "type:bug", case-insensitive — forge-mirrored labels arrive as "type:bug"). Join terms with "|" inside one entry to accept ANY of them: ["type:bug|version:<id>"] = bugs from anywhere OR the release — with dispatchPolicy ["bugs","priority","age"] that is "bugs first, the release as fallback". Empty array = no fence. "milestone:current" (an entry on its own) hands out only the earliest milestone that still has work an agent can do (a ready, unheld, briefed leaf or one an agent is running on); tickets in later milestones wait (skipped[] reason "milestone", waitingFor names the milestone). A milestone whose open leaves all wait on people, dependencies or PR review does not hold the queue — the gate moves on to the next. Milestones are the map\'s phases (node phaseId, inherited; by position), or without phases the root\'s children in tree order. Tickets outside the gate are invisible to get_next_ticket — the fleet never sees them. So it is not silent: an "empty" pull answers gatedOut {count, unversioned}, and while the map has nothing grantable inside the gate and ready tickets outside it, its owner gets one question on the Questions card (Version them / Widen the gate / Leave it; also in waiting_on_humans and the daily mail) — asked again only when that set changes. In a gate that names a version, a new leaf created without a version gets the map\'s active version (versionId: null keeps it unversioned).'),
    dispatchPolicy: z
      .array(
        // One refine, one message naming BOTH alternatives — a union of
        // enum + regex reports only the regex branch's error for an
        // off-vocabulary key like "chaos", which reads as if mix:bugs
        // were the only accepted shape.
        //
        // Deliberate trade (#354): a refine is opaque to zod-to-json-schema,
        // so the tool's JSON schema now says only {"type":"string"} instead
        // of anyOf[enum, pattern] — agents learn the keys from .describe()
        // below, and runtime validation is unchanged. An errorMap on the
        // union would keep the schema but does not work in zod 3.25
        // (invalid_union still reports "Invalid"). Not an oversight.
        z.string().refine(
          (k) => (DISPATCH_POLICY_KEYS as readonly string[]).includes(k) || MIX_BUGS_REGEX.test(k),
          { message: 'policy entries must be "bugs", "priority", "size", "milestone", "age", or "mix:bugs=<N>" with integer N 0-100' },
        ),
      )
      .superRefine((arr, ctx) => {
        const mixAt = arr.map((k, i) => (k.startsWith(MIX_BUGS_PREFIX) ? i : -1)).filter((i) => i >= 0);
        if (mixAt.length > 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [mixAt[1]],
            message: 'at most one "mix:bugs=<N>" entry is allowed',
          });
        }
      })
      .optional()
      .describe('Pull-queue ranking keys in order (REPLACE mode): bugs = bug-tagged ("bug"/"type:bug") first, priority = priorityRank then P0–P3, size = smallest estimate first (nulls last), milestone = earlier milestone first (the map\'s phases by position, node phaseId inherited; without phases the root\'s children in tree order; no milestone = last), age = oldest first. Empty array = default ["bugs","priority","age"], or ["bugs","priority","milestone","age"] on a map with phases. May additionally contain at most ONE parametric entry "mix:bugs=<N>" (integer N 0-100): candidates are split into bugs and non-bugs, each class is sorted by the remaining keys, then interleaved deterministically at N:(100-N) — N=0 is inert (exactly the ordering without the entry), N=100 hands out all bugs first, and a drained class is back-filled gaplessly by the other. The weave phase is persisted server-side per map and advances only on actual grants, so repeated single-ticket get_next_ticket pulls walk the pattern instead of restarting it; it is internal state, not configurable.'),
    archived: z
      .boolean()
      .optional()
      .describe('Archive (true) or unarchive (false) the map. An archived map is on hold: forge webhooks and catch-up sync, issue triage, the get_next_ticket pull queue, sprint rollover and every other automated or agent-driven write (including your own tool calls) get 409 MAP_ARCHIVED until it is unarchived. People can still open and edit it in the browser. Only archive or unarchive when a person asked for it.'),
    setupCompleted: z
      .boolean()
      .optional()
      .describe('Finish (true) or reopen (false) the project setup checklist (see project_setup_status). true hides the "Set up this project" card on the map; it does not change anything else.'),
    aiPolicy: z
      .enum(['any', 'local', 'none'])
      .optional()
      .describe('Which LLM this map\'s content may reach (#375): "any" (default) follows the server-wide provider preference; "local" uses only the local OpenAI-compatible backend and never Claude (with no local backend configured, AI is off for this map); "none" disables every AI feature for this map, embeddings included. Enforced server-side on chat, breakdown/brain dump/estimate/refine/standup, semantic search, node embedding and issue triage.'),
    profilePolicy: z
      .object({
        heavyMinHours: z.number().positive().optional().describe("Heavy-class floor in hours (estimate at/above = heavy pullers only). Omitted = one day (the map's hoursPerDay)."),
        lightMaxHours: z.number().positive().optional().describe('Light-eligible ceiling in hours. Omitted = 2.'),
      })
      .strict()
      .nullable()
      .optional()
      .describe('Profile routing table for get_next_ticket (#262). Presence ACTIVATES routing: heavy-class tickets (P0 or estimate ≥ heavyMinHours) go only to profile "heavy"; profile "light" gets only tickets ≤ lightMaxHours with priority P2/P3; unestimated tickets and profile "standard"/unknown/absent fail open. Ranking is unchanged — this only filters eligibility. null (the default) = profile-blind queue, the pre-#262 behavior.'),
    fleetId: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .describe('Connect the map to a worker fleet (id from list_fleets / create_fleet); null disconnects it. A map has at most one fleet, a fleet serves many maps. Needs admin on the map, and connecting needs ownership of the fleet. The map keeps its own maxActiveClaims (its ceiling inside the fleet), gate and policy — except that a map still on hold (0) opens to 1 when it joins a fleet, unless maxActiveClaims is sent in the same call.'),
    fleetShare: z
      .number()
      .min(0.1)
      .max(100)
      .optional()
      .describe("This map's weight when its fleet picks between projects (0.1–100, default 1): a map with share 2 gets twice the pulls of a map with share 1 when both have ready work."),
    fleetCanEditCi: z
      .boolean()
      .optional()
      .describe("Let the fleet change CI workflows (.github/workflows/*, .gitea/workflows/*) in the map's repo, on any forge (default false). The fleet's workers enforce it themselves on every forge and transport (HTTPS token or SSH): the repo credentials carry it as canEditCi, and a worker refuses workflow changes when it is false. For a GitHub App repo the token also lacks the Workflows permission unless this is on. CI code can read the repo's secrets, so this is off unless the repo is new or you trust the fleet's code with them; the setup wizard and create_forge_repo turn it on for a repo they create. Changing the map's repo turns it off again. Only the map's creator can turn it on (the fleet uses their forge access); any map admin can turn it off."),
    productId: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .describe('Put the map in a product (id from list_products / create_product); null takes it out. A map belongs to at most one product, a product holds many maps. Needs admin on the map; only the product\'s owner can put a map in it (any map admin can take it out).'),
    aiEstimateDrafts: z
      .boolean()
      .optional()
      .describe("Draft estimates for committed work (#318, default true): unestimated leaves in a todo/in-progress status or in the active version get an AI estimate from the local model, marked as a draft (estimateSource 'ai') until someone sets or accepts it. false switches it off for this map. Never runs when aiPolicy is none."),
    aiBriefDrafts: z
      .boolean()
      .optional()
      .describe("Draft briefs (default true): a ready, approved ticket the pull refuses for want of a brief (no description, no linked issue, a short title) and held for no person gets a description drafted by the map's AI, marked as an AI draft (descriptionSource 'ai'), so the fleet can take it. When the AI cannot write one it asks its question on the Questions card instead. false switches it off for this map — the brief stays a person's step. Never runs when aiPolicy is none."),
    docDriftSweep: z
      .boolean()
      .optional()
      .describe("Doc-drift sweep (opt-in, default false): once a week the map's AI checks each markdown doc of the repo against the code and files ONE ticket \"Docs: <path> …\" per doc with concrete contradictions, the evidence as its brief, so the fleet fixes the doc; a clean doc produces nothing, and a doc whose ticket is still open is not checked again. Needs a repo; never runs when aiPolicy is none (local = the local model only). doc_drift_runs shows what each run checked."),
    docsFill: z
      .boolean()
      .optional()
      .describe("Fill the docs (default true for maps created from Showcase 16 on, false before): the map's first showcase draft (draft_showcase) also puts a \"Fill the docs\" ticket on the map. The fleet checks the repo's markdown for six reference pages (overview, architecture with a mermaid diagram, API, data model, setup-run-test, glossary) and writes only the missing or thin ones from the code, each citing its source files; MindBlown checks the PR like an Ask doc change and merges it on its own when the check passes. false: the first draft does not fill the docs (fill_docs can still start one)."),
    wikiEditsNeedApproval: z
      .boolean()
      .optional()
      .describe("Wiki edits need approval first (default false). false: what a person with edit permission saves in the Wiki tab (a page under docs/) goes live at once, merged from its own PR. true: it waits on the Approvals page until a person merges it. Edits by agents and API keys (propose_doc_edit) always wait, whatever this says. Only map admins can change it."),
    aiSortWikiPages: z
      .boolean()
      .optional()
      .describe("Sort new pages with AI (default true). true: soon after a wiki page is on the default branch, and once a day, the map's AI puts a page without a topic into one of the map's existing wiki topics, marked \"sorted by AI\" for editors. A page whose topic was set or taken away with set_page_topic or in the Wiki tab is never changed, and a new topic is only suggested: a person approves it in the Wiki tab. Does nothing on a map without topics or with aiPolicy none (local = the local model only). Only map admins can change it."),
    askWikiQuestions: z
      .boolean()
      .optional()
      .describe('Ask people the open questions on wiki pages (default false). true: each list item under a heading "To confirm", "Open questions" or "Offene Fragen" on a wiki page is collected (after a push to the default branch and once a day, no AI) and put to the person who seems to know, at most 3 at a time per person, in "Can you help?" in the wiki and their daily digest. The first collection is shown to map admins only until one sends it off (send_wiki_questions, or Send in the Wiki tab). These are questions for people: they are no fleet asks and never block a ticket. Only map admins can change it.'),
    holdSameFiles: z
      .boolean()
      .optional()
      .describe("Hold tickets on the same files (default true). true: a ready ticket whose scopes overlap with what a ticket in flight changes (its open PR's changed files, else its scopes) is passed over by get_next_ticket for the next ready ticket without overlap, and ready_nodes, get_next_ticket's skipped[] and the Kanban card say \"waits for <ticket>: same files (<area>)\". Overlap = the same file or a narrow area, never a common file alone (db/schema, db/migrate, src/index.ts, src/types.ts, lock files). A P0 or a ticket tagged start-anyway is never held; the hold ends when the other ticket is done, released, blocked or waits on a person for 2 hours. A ticket with no scopes gets them drafted by the map's AI (scopesSource 'ai', with the brief drafts; never over a person's scopes). false: scopes are not looked at."),
    lintAutoFix: z
      .record(z.enum(LINT_AUTO_RULES as [LintRuleId, ...LintRuleId[]]), z.boolean())
      .optional()
      .describe("The daily self-check, opt-in per rule (full replacement; a missing rule is off). Once a day plan_lint runs on every active map with at least one rule on and applies the safe fixes through plan_fix: status-progress-mismatch (a done leaf below 100 % → mark-done), stale-blocked-reason (a fleet worker's own note on a done node → clear-blocker), stalled-unclaimed (merged PR → mark-done, a worker's orphan idle 24 h → requeue). { \"stalled-unclaimed\": true } turns that one on; rules left off become asks on the Questions card instead. A map with no rule on is not in the daily run. lint_runs shows what each run did."),
    autoImportNewIssues: z
      .boolean()
      .optional()
      .describe('When true, new issues on the bound repo (GitHub or Gitea) are auto-imported into this map\'s inbox node.'),
    holidayJurisdiction: z
      .string()
      .regex(/^[A-Za-z]{2}(-[A-Za-z0-9]{1,3})?$/, 'a country code (LI, AT) or country-region (CH-ZH, DE-BY)')
      .nullable()
      .optional()
      .describe("Public-holiday calendar (#110): a country code (LI, AT, DE) or country-region (CH-ZH, CH-SG, DE-BY). Setting it — or any holidayOverrides — puts the map on a working calendar: the schedule, Gantt and planned finish dates skip weekends and these public holidays. null clears it (every day counts again, unless overrides remain). The server rejects codes it does not know."),
    workers: z
      .array(z.string())
      .max(100)
      .optional()
      .describe("Who does the map's work (#664): user ids, one per worker track — track 1 is the first id. Their personal leave (add_leave) pauses the work on their track; a node assigned to someone follows that person's leave (and goes on their track when they are listed here). Fleet-built work ignores leave. REPLACE mode — send the full list; [] = nobody's leave applies. Keep workerCount at least the number of workers."),
    holidayOverrides: z
      .object({
        add: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).describe("The map's own days off (YYYY-MM-DD), e.g. a company holiday."),
        remove: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).describe('Jurisdiction holidays this team works anyway (YYYY-MM-DD).'),
      })
      .strict()
      .optional()
      .describe('Per-map adjustments to the holiday calendar (#110), REPLACE mode — send both lists in full. Empty lists and no jurisdiction = no working calendar.'),
    deployProbe: z
      .string()
      .nullable()
      .optional()
      .describe('How to see what this map\'s project runs in production: a http(s) URL that returns the deployed commit (JSON {"commit": "<sha>"} or the plain sha, e.g. https://example.com/api/version), or "none" when it is not deployed. The server reads it periodically and compares the sha with the bound repo\'s default branch: merged, not live shows on the Fleet tab, in waiting_on_humans and the daily mail. null clears it (a map in a fleet with a repo is then asked once how it is deployed).'),
    phases: z
      .array(
        z.object({
          id: z
            .string()
            .optional()
            .describe('Stable phase id. REQUIRED for existing phases (keep it unchanged); omit for a new phase and one is generated.'),
          name: z.string().min(1).describe('Display name, e.g. "M1 – Foundation"'),
          position: z
            .number()
            .optional()
            .describe('Canonical sort position. Omitted = the entry\'s index in this array.'),
          color: z.string().optional().describe('Optional hex color'),
          targetDate: z
            .string()
            .nullable()
            .optional()
            .describe('Optional ISO target date (modeled, unused in v1)'),
        }),
      )
      .optional()
      .describe(
        'Project phase definitions (REPLACE mode — the full new array). Send the complete list to add, rename, or reorder; keep ids of existing phases stable so node.phaseId references stay valid.',
      ),
    mergeRisk: z
      .object({
        approvalAt: z.enum(['safe', 'low', 'high']).optional().describe('From this level on a reviewed fleet PR waits for a person (default "high"; "low" = low and high wait; "safe" = every PR waits).'),
        highPaths: z.array(z.string().min(1).max(200)).max(50).optional().describe("This map's own sensitive path globs (e.g. \"packages/server/src/lib/mapAccess.ts\", \"worker/merge*\"): a PR touching one is high risk. On top of the built-in list (migrations, auth, secrets, CI, agent settings, dependencies, deploy)."),
        safePaths: z.array(z.string().min(1).max(200)).max(50).optional().describe('Path globs a PR may touch and still be safe, on top of docs and tests. A high path still wins.'),
        additiveDbMayMerge: z.boolean().optional().describe('"Additive database changes may merge by themselves" (default false). On: a migration/schema change the server proves only adds (CREATE TABLE / ADD COLUMN / CREATE INDEX IF NOT EXISTS, nullable or constant-default columns, non-unique indexes, DROP NOT NULL) is no longer high by itself; such a merge is low and listed in the daily mail. Switching it ON is refused over an API key (a person does it in the map settings); keeping it on or switching it off works here.'),
      })
      .strict()
      .nullable()
      .optional()
      .describe('Merge risk levels (#740), REPLACE mode; null goes back to the defaults. After the fleet reviews a PR head, rules on the changed files set a floor level (safe: docs/tests only; high: sensitive paths or a large diff; else low), the reviewer may only raise it, and from approvalAt on the PR waits for a person (merge_pr / the Slack PR DM); low merges are listed in the daily mail. A pr-only ticket always waits. Needs admin on the map and a person — a fleet key is refused.'),
    trustPolicy: z
      .object({
        trustedUserIds: z.array(z.string()).describe('MindBlown user ids whose tickets run fully automatic. Default: the map creator.'),
        trustedForgeLogins: z.array(z.string()).describe('Forge (GitHub/Gitea) logins whose issues run fully automatic, case-insensitive. Default: the login the map\'s forge binding syncs as.'),
        levels: z
          .object({
            known: trustLevelSchema.describe('Map members not on the trusted lists.'),
            external: trustLevelSchema.describe('Everyone else, incl. forge authors not linked to a map member.'),
          })
          .strict(),
      })
      .strict()
      .nullable()
      .optional()
      .describe('Who may run the fleet on this map (#491), REPLACE mode — send the whole policy; null goes back to the defaults. A ticket\'s reporter decides its level: trusted (on the lists, or reporter unknown) runs fully automatic and is the only work ever deployed automatically; known and external follow their dispatch ("auto" | "approval") and merge ("auto" | "pr-only") knobs. Safe default for both: approval + pr-only. Needs admin on the map.'),
  },
  handler: async (backend, { mapId, name, description, wipLimit, projectStartDate, hoursPerDay, workerCount, focusFactor, maxActiveClaims, dispatchGate, dispatchPolicy, profilePolicy, fleetId, fleetShare, fleetCanEditCi, productId, autoImportNewIssues, aiPolicy, aiEstimateDrafts, aiBriefDrafts, docDriftSweep, docsFill, wikiEditsNeedApproval, aiSortWikiPages, askWikiQuestions, holdSameFiles, lintAutoFix, holidayJurisdiction, holidayOverrides, workers, deployProbe, phases, archived, setupCompleted, trustPolicy, mergeRisk }) => {
    const fields: {
      name?: string;
      description?: string | null;
      wipLimit?: number | null;
      projectStartDate?: string | null;
      hoursPerDay?: number;
      workerCount?: number;
      focusFactor?: number;
      maxActiveClaims?: number;
      dispatchGate?: string[];
      dispatchPolicy?: string[];
      profilePolicy?: { heavyMinHours?: number; lightMaxHours?: number } | null;
      fleetId?: string | null;
      fleetShare?: number;
      fleetCanEditCi?: boolean;
      productId?: string | null;
      autoImportNewIssues?: boolean;
      aiPolicy?: 'any' | 'local' | 'none';
      aiEstimateDrafts?: boolean;
      aiBriefDrafts?: boolean;
      docDriftSweep?: boolean;
      docsFill?: boolean;
      wikiEditsNeedApproval?: boolean;
      aiSortWikiPages?: boolean;
      askWikiQuestions?: boolean;
      holdSameFiles?: boolean;
      lintAutoFix?: Partial<Record<LintRuleId, boolean>>;
      holidayJurisdiction?: string | null;
      holidayOverrides?: { add: string[]; remove: string[] };
      workers?: string[];
      deployProbe?: string | null;
      phases?: Array<{ id: string; name: string; position: number; color?: string; targetDate?: string | null }>;
      archived?: boolean;
      setupCompleted?: boolean;
      trustPolicy?: TrustPolicy | null;
      mergeRisk?: Partial<MergeRiskPolicy> | null;
    } = {};
    if (name !== undefined) fields.name = name;
    if (description !== undefined) fields.description = description;
    if (wipLimit !== undefined) fields.wipLimit = wipLimit;
    if (projectStartDate !== undefined) fields.projectStartDate = projectStartDate;
    if (hoursPerDay !== undefined) fields.hoursPerDay = hoursPerDay;
    if (workerCount !== undefined) fields.workerCount = workerCount;
    if (focusFactor !== undefined) fields.focusFactor = focusFactor;
    if (maxActiveClaims !== undefined) fields.maxActiveClaims = maxActiveClaims;
    if (dispatchGate !== undefined) fields.dispatchGate = dispatchGate;
    if (dispatchPolicy !== undefined) fields.dispatchPolicy = dispatchPolicy;
    if (profilePolicy !== undefined) fields.profilePolicy = profilePolicy;
    if (fleetId !== undefined) fields.fleetId = fleetId;
    if (fleetShare !== undefined) fields.fleetShare = fleetShare;
    if (fleetCanEditCi !== undefined) fields.fleetCanEditCi = fleetCanEditCi;
    if (productId !== undefined) fields.productId = productId;
    if (autoImportNewIssues !== undefined) fields.autoImportNewIssues = autoImportNewIssues;
    if (aiPolicy !== undefined) fields.aiPolicy = aiPolicy;
    if (aiEstimateDrafts !== undefined) fields.aiEstimateDrafts = aiEstimateDrafts;
    if (aiBriefDrafts !== undefined) fields.aiBriefDrafts = aiBriefDrafts;
    if (docDriftSweep !== undefined) fields.docDriftSweep = docDriftSweep;
    if (docsFill !== undefined) fields.docsFill = docsFill;
    if (wikiEditsNeedApproval !== undefined) fields.wikiEditsNeedApproval = wikiEditsNeedApproval;
    if (aiSortWikiPages !== undefined) fields.aiSortWikiPages = aiSortWikiPages;
    if (askWikiQuestions !== undefined) fields.askWikiQuestions = askWikiQuestions;
    if (holdSameFiles !== undefined) fields.holdSameFiles = holdSameFiles;
    if (lintAutoFix !== undefined) fields.lintAutoFix = lintAutoFix;
    if (holidayJurisdiction !== undefined) fields.holidayJurisdiction = holidayJurisdiction;
    if (holidayOverrides !== undefined) fields.holidayOverrides = holidayOverrides;
    if (workers !== undefined) fields.workers = workers;
    if (deployProbe !== undefined) fields.deployProbe = deployProbe;
    if (archived !== undefined) fields.archived = archived;
    if (setupCompleted !== undefined) fields.setupCompleted = setupCompleted;
    if (trustPolicy !== undefined) fields.trustPolicy = trustPolicy;
    if (mergeRisk !== undefined) fields.mergeRisk = mergeRisk;
    if (phases !== undefined) {
      // Normalize: generate ids for new entries, default position to the
      // array index — callers reordering can just send the array in the
      // desired order without renumbering by hand. Entries carrying an
      // explicit position win the ordering (stable sort), then positions
      // are renumbered sequentially so mixed explicit/omitted input can't
      // produce duplicate positions with arbitrary tie-breaks downstream.
      fields.phases = phases
        .map((p, i) => ({
          id: p.id ?? crypto.randomUUID(),
          name: p.name,
          position: p.position ?? i,
          ...(p.color !== undefined ? { color: p.color } : {}),
          ...(p.targetDate !== undefined ? { targetDate: p.targetDate } : {}),
        }))
        .sort((a, b) => a.position - b.position)
        .map((p, i) => ({ ...p, position: i }));
    }
    if (Object.keys(fields).length === 0) return 'No fields to update.';
    const updated = await backend.updateMap(mapId, fields);
    const updatedLine = `Updated map "${updated.name}" (id: ${updated.id})`;
    const done = mergeRisk !== undefined ? [updatedLine, formatMergeRisk(updated.mergeRisk ?? null)].join('\n') : updatedLine;
    const t = updated.trustPolicy;
    if (!t) return done;
    const lists = (xs: string[]) => (xs.length ? xs.join(', ') : '(none)');
    const level = (l: TrustLevelPolicy) => `dispatch ${l.dispatch}, merge ${l.merge}`;
    return [
      done,
      `Trust policy${trustPolicy === null ? ' (defaults)' : ''}:`,
      `  trusted users: ${lists(t.trustedUserIds)}`,
      `  trusted forge logins: ${lists(t.trustedForgeLogins)}`,
      `  known: ${level(t.levels.known)}`,
      `  external: ${level(t.levels.external)}`,
    ].join('\n');
  },
});

export const deleteMapTool = defineTool({
  name: 'delete_map',
  description: 'Permanently delete a map and all its nodes',
  schema: {
    mapId: z.string().describe('The map ID to delete'),
  },
  handler: async (backend, { mapId }) => {
    await backend.deleteMap(mapId);
    return `Deleted map ${mapId}`;
  },
});

interface BaselineRow {
  id: string;
  name: string;
  createdAt: string;
  nodes?: Record<string, { plannedStart?: string; plannedEnd?: string }>;
}

export const freezeBaselineTool = defineTool({
  name: 'freeze_baseline',
  description:
    "Freeze the map's schedule as projected right now (every node's bar as the Gantt draws it) as a named baseline. Later the Gantt shows drift against it as ghost bars. Use before a replan, at a release kickoff, or when a plan is committed. name is optional (default 'Baseline <date>'). A map keeps its 10 newest baselines; freezing an 11th drops the oldest.",
  schema: {
    mapId: z.string().describe('The map ID'),
    name: z.string().optional().describe("Baseline name, e.g. 'Q4 kickoff'. Default: 'Baseline <today>'."),
  },
  handler: async (backend, { mapId, name }) => {
    const b = await backend.freezeBaseline(mapId, name);
    const dropped = b.dropped && b.dropped.length > 0 ? ` Dropped the oldest to stay at 10: ${b.dropped.map((n) => `"${n}"`).join(', ')}.` : '';
    return `Froze baseline "${b.name}" (${b.id}) at ${b.createdAt.slice(0, 16).replace('T', ' ')} — ${b.nodeCount} projected bars.${dropped}`;
  },
});

export const listBaselinesTool = defineTool({
  name: 'list_baselines',
  description: "List a map's frozen baselines (see freeze_baseline): id, name, when, and the planned finish each one committed to.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const detail = await backend.getMap(mapId);
    const rows = (detail.map.baselines ?? []) as BaselineRow[];
    if (rows.length === 0) return 'No baselines yet — freeze_baseline creates one.';
    const lines = rows.map((b) => {
      const ends = Object.values(b.nodes ?? {})
        .map((n) => n.plannedEnd)
        .filter((d): d is string => typeof d === 'string')
        .sort();
      const finish = ends.length > 0 ? `planned finish ${ends[ends.length - 1]}` : 'hand-set dates only (frozen before projected baselines)';
      return `- "${b.name}" (${b.id}) — ${b.createdAt.slice(0, 10)}, ${finish}`;
    });
    return [`${rows.length} baseline(s):`, ...lines].join('\n');
  },
});

/** What an agent calls to finish each setup step. */
const SETUP_HOW: Record<SetupStepId, string> = {
  describe: 'update_map(description): what it is, who it is for, what done looks like.',
  repo: 'create_forge_repo (MCP) or the setup wizard for a new repo; for an existing one connect_forge_repo (or connect_github_repo), then import_issues to bring in the open issues.',
  plan: 'bulk_create_nodes or ai_braindump under the root, built from the description and the imported issues (ask the person the ai_plan_questions first and pass their answers).',
  fleet: 'list_fleets, then update_map(fleetId, maxActiveClaims: 0) — connected but on hold until the start step. Skip it when people do the work.',
  start: 'update_map(maxActiveClaims: 1) once the person agrees the fleet may begin.',
};

export const projectSetupStatusTool = defineTool({
  name: 'project_setup_status',
  description:
    "The setup checklist of a project (guided onboarding): describe it → connect the repo → lay out the plan → pick who does the work (fleet) → start. Shows each step done or open and the tool that finishes it. Use it to walk a person through a new project in conversation, one step at a time; the repo comes before the plan so the plan can build on the repo's issues. When every step they want is done, update_map(setupCompleted: true) closes the checklist on the map.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const { map, nodes } = await backend.getMap(mapId);
    const setup = projectSetup(
      {
        description: map.description,
        rootNodeId: map.rootNodeId,
        fleetId: map.fleetId ?? null,
        fleetName: map.fleetName ?? null,
        maxActiveClaims: map.maxActiveClaims ?? 0,
        forgeKind: map.forgeKind ?? null,
        forgeProblem: map.forgeProblem ?? null,
        githubRepoOwner: map.githubRepoOwner ?? null,
        githubRepoName: map.githubRepoName ?? null,
        setupCompletedAt: map.setupCompletedAt ?? null,
      },
      nodes,
    );
    const lines = [
      `Setup of "${map.name}": ${setup.steps.filter((s) => s.done).length}/${setup.steps.length} steps done${setup.completed ? ' (checklist closed)' : ''}.`,
      ...setup.steps.map((s, i) => {
        const head = `${i + 1}. [${s.done ? 'x' : ' '}] ${s.label}${s.optional ? ' (optional)' : ''} — ${s.detail}`;
        return s.done ? head : `${head}\n   How: ${SETUP_HOW[s.id]}`;
      }),
    ];
    lines.push(setup.next ? `Next: ${setup.next.label}.` : 'Every step is done.');
    if (!setup.completed && !setup.next) lines.push('Close the checklist with update_map(setupCompleted: true).');
    return lines.join('\n');
  },
});

export const exportMarkdownTool = defineTool({
  name: 'export_markdown',
  description:
    "The map — or one subtree — as a Markdown timeline for someone who is not on the project: header (progress, projected end), a summary table (milestone | status | projected dates | waiting on), then one section per top-level child in schedule order with its status, projected dates, what it is waiting on (blocked leaves and leaves tagged `external`, with who owns them), the open work linked to its issues, and done milestones collapsed to what was delivered. Parked branches (update_node parked:true) are left out of the dates and listed at the end under \"Later\" without dates. Returns the Markdown itself, so you can paste it into any wiki or document through that tool's own MCP. detail 'summary' (default) shows no node ids or effort numbers; 'full' adds them.",
  schema: {
    mapId: z.string().describe('The map ID'),
    rootNodeId: z.string().optional().describe('Render only this subtree; its children become the sections. Default: the whole map.'),
    detail: z.enum(['summary', 'full']).optional().describe('"summary" (default) for outside readers; "full" adds node ids and effort.'),
    timeZone: z.string().optional().describe('IANA time zone of the reader (e.g. "Europe/Zurich") for the "generated" stamp. Default UTC.'),
  },
  handler: async (backend, { mapId, rootNodeId, detail, timeZone }) => {
    return backend.exportMarkdown(mapId, { rootNodeId, detail, timeZone });
  },
});

export const publishToWikiTool = defineTool({
  name: 'publish_to_wiki',
  description:
    "Publish the map's Markdown timeline (see export_markdown) to the workspace's Outline wiki. The first publish creates the page in the configured collection; every later one updates that same page. One-way: the page says it is generated and links back to the map — edits belong in the map. Needs the workspace's wiki connection (Outline URL, API token, collection), set by the workspace owner in Import / Export → Publish to wiki.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const r = await backend.publishToWiki(mapId);
    return `${r.created ? 'Created' : 'Updated'} the wiki page: ${r.documentUrl} (published ${r.publishedAt}).`;
  },
});

export const mapTools = [listMapsTool, getMapTool, createMapTool, updateMapTool, deleteMapTool, freezeBaselineTool, listBaselinesTool, projectSetupStatusTool, exportMarkdownTool, publishToWikiTool];
