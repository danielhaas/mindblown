# MindBlown MCP Guide

Connect AI agents to MindBlown via the Model Context Protocol.

---

## What is MCP?

The [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) is an open standard that lets AI assistants interact with external tools and data sources. MindBlown's MCP server exposes all project management capabilities -- reading maps, creating nodes, managing sprints, tracking progress -- so that AI agents like Claude can help you plan and manage projects.

The MCP server runs as a local process using stdio transport. It communicates with the MindBlown API over HTTP.

---

## Prerequisites

Before setting up the MCP server, make sure MindBlown is running:

```bash
# 1. Start the database (PostgreSQL)
docker run -d --name mindblown-db \
  -e POSTGRES_USER=mindblown \
  -e POSTGRES_PASSWORD=mindblown \
  -e POSTGRES_DB=mindblown \
  -p 5433:5432 postgres:16

# 2. Start the backend API
cd packages/server
pnpm build && node dist/index.js
# API will be running on http://localhost:3001

# 3. Build the MCP server
cd packages/mcp
pnpm build
```

Verify the backend is running:

```bash
curl http://localhost:3001/api/health
# Should return: {"status":"ok", ...}
```

---

## Setup

### Step 1: Get a JWT token

Register or log in via the API to get a token:

```bash
# Register a new user
curl -s -X POST http://localhost:3001/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email": "you@example.com", "password": "your-password", "name": "Your Name"}'

# Or log in with an existing account
curl -s -X POST http://localhost:3001/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email": "you@example.com", "password": "your-password"}'
```

Both return a JSON response with a `token` field. Copy that token -- you'll need it in the next step.

> **Note:** Tokens expire after 7 days by default. When your token expires, log in again and update the config.

### Step 2: Configure your AI client

#### Claude Code (recommended)

The easiest way is using the CLI command:

```bash
claude mcp add mindblown \
  --transport stdio \
  --scope user \
  -e MINDBLOWN_API_URL=http://localhost:3001 \
  -e MINDBLOWN_TOKEN=<your-jwt-token> \
  -- node /absolute/path/to/mindblown/packages/mcp/dist/index.js
```

- `--scope user` makes it available in **all** your Claude Code sessions (any project directory)
- `--scope project` would add it to `.mcp.json` in the current project only

Verify it's connected:

```bash
claude mcp list
# Should show: mindblown: node ... - ✓ Connected
```

**Important:** After adding the MCP server, **restart any running Claude Code sessions**. MCP servers are loaded at session startup.

#### Claude Code (manual config)

If you prefer to edit the config file directly, add to `~/.claude.json`:

```json
{
  "mcpServers": {
    "mindblown": {
      "command": "node",
      "args": ["/absolute/path/to/mindblown/packages/mcp/dist/index.js"],
      "env": {
        "MINDBLOWN_API_URL": "http://localhost:3001",
        "MINDBLOWN_TOKEN": "<your-jwt-token>"
      }
    }
  }
}
```

> **Warning:** The config goes in `~/.claude.json` (the root-level dotfile), NOT `~/.claude/settings.json` or `~/.claude/mcp.json` -- those are different files.

#### Cursor

Add to your Cursor MCP settings (Settings > MCP Servers):

```json
{
  "mcpServers": {
    "mindblown": {
      "command": "node",
      "args": ["/absolute/path/to/mindblown/packages/mcp/dist/index.js"],
      "env": {
        "MINDBLOWN_API_URL": "http://localhost:3001",
        "MINDBLOWN_TOKEN": "<your-jwt-token>"
      }
    }
  }
}
```

#### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "mindblown": {
      "command": "node",
      "args": ["/absolute/path/to/mindblown/packages/mcp/dist/index.js"],
      "env": {
        "MINDBLOWN_API_URL": "http://localhost:3001",
        "MINDBLOWN_TOKEN": "<your-jwt-token>"
      }
    }
  }
}
```

#### Any MCP-compatible client

MindBlown uses **stdio transport**. Configure your client with:

- **Command:** `node`
- **Args:** `["/path/to/mindblown/packages/mcp/dist/index.js"]`
- **Environment variables:**
  - `MINDBLOWN_API_URL` -- URL of the MindBlown API (default: `http://localhost:3001`)
  - `MINDBLOWN_TOKEN` -- JWT authentication token

### Step 3: Verify

Start a new session in your AI client and ask:

> "List my MindBlown maps"

The AI should call the `list_maps` tool and return your projects. If the AI doesn't recognize MindBlown, see the [Troubleshooting](#troubleshooting) section.

---

## What can the AI do?

Once connected, the AI can fully manage your projects through natural conversation. The server provides detailed instructions to the AI about MindBlown's domain model, so it understands concepts like the planning loop, weighted rollup, and health signals.

### Quick examples

| You say | What happens |
|---------|-------------|
| "What's the status of my project?" | AI reads the map tree and health report, gives an executive summary |
| "Create a task for API authentication under the Backend branch" | AI calls `create_node` with the right parent |
| "Estimate all unestimated tasks" | AI uses `ai_estimate` (calibrated) or the `estimate_tasks` prompt for reasoning |
| "Mark the Design System as 75% complete" | AI calls `set_progress` on the leaf node |
| "What's blocking us?" | AI calls `risk_scan` and analyzes dependencies and overdue items |
| "Create a sprint for next week with the top priority tasks" | AI creates a cycle and assigns appropriate nodes |
| "Break this epic into subtasks" | AI calls `ai_breakdown` to generate a child tree |
| "Generate a standup update" | AI calls `ai_standup` (narrative) or uses the `daily_standup` prompt |
| "What if we cut this feature?" | AI calls `scope_simulate` with a remove patch |

---

## Available Tools (61)

### Map Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `list_maps` | List all maps with progress and health | (none) |
| `get_map` | Get tree with computed fields; optionally filter nodes | `mapId`, `status?`, `priority?`, `healthSignal?`, `tag?` |
| `create_map` | Create a new map/project | `name`, `description?` |
| `update_map` | Update name, description, WIP limit, or Gantt anchors | `mapId`, `name?`, `description?`, `wipLimit?`, `projectStartDate?`, `hoursPerDay?` |
| `delete_map` | Permanently delete a map and its nodes | `mapId` |
| `project_setup_status` | The new-project checklist (describe → repo → plan → fleet → start) with the tool that finishes each open step; `update_map(setupCompleted: true)` closes it | `mapId` |
| `setup_status` | The setup catalogue: every capability of the map (admins) and of you, on / off / not available yet by its rule, with why, the click path that switches it on and the deep link (`/?map=<id>&settings=<anchor>`; see the user guide, *Setup catalogue*). Returns each half you may read and names the other | `mapId?` (omit = only your own) |
| `list_suggestions` | Your setup suggestions: a setting nudged only when real data showed it would have helped (see the user guide, *Setup suggestions*), each with the tool that sets it up | `mapId?` (omit = every map) |
| `dismiss_suggestion` | Not now (7 days; back only if the data still shows it) or Never for one of your suggestions | `mapId`, `key`, `choice` (`not-now` \| `never`) |

### Node Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `create_node` | Create a node under a parent. A `needs-human` / `needs-<name>` tag needs `nextStep` and `doneMeans` (below) | `mapId`, `parentId`, `text`, `description?`, `tags?`, `nextStep?`, `doneMeans?`, `effortEstimate?`, `priority?`, `status?`, `dueDate?`, `startDate?`, `versionId?` |
| `update_node` | Update any field on a node. Adding a `needs-human` / `needs-<name>` tag needs `nextStep` and `doneMeans` (below) | `mapId`, `nodeId`, `text?`, `description?`, `nextStep?`, `doneMeans?`, `effortEstimate?`, `percentComplete?`, `status?`, `priority?`, `dueDate?`, `startDate?`, `tags?`, `assigneeIds?`, `versionId?`, `isMilestone?` |
| `delete_node` | Delete a node and its descendants | `mapId`, `nodeId` |
| `move_node` | Move a node to a new parent | `mapId`, `nodeId`, `newParentId`, `index?` |
| `search_nodes` | Search by text with optional structured filters | `mapId`, `query`, `status?`, `priority?`, `tag?` |
| `change_history` | Read the append-only change log for a map | `mapId`, `nodeId?`, `eventType?`, `fieldName?`, `sinceDays?`, `limit?` |

**A ticket for a person says what to do.** A tag that holds a ticket for a person (`needs-human`, `needs-<name>`, `kira-skip` …) puts it on that person's to-do list. `create_node`, `update_node`, `bulk_create_nodes` and `bulk_update_nodes` refuse to add one to a leaf unless the description then has both "Next step (a person): …" and "Done means: …". Pass `nextStep` (one concrete action) and `doneMeans` (when it is done); the tool writes the lines. A ticket that already has the tag is not checked, nor is a parent. `flag_blocker` with kind `person-step` needs `doneMeans` too. The web app and the REST API do not refuse: what is missing there, the map's AI drafts.

### Attachment Tools

Files and links hung on nodes. `get_map` shows them on each node's line (`files: spec.pdf (att <id>)`); these tools list them across the map, read a stored file's text, and add or remove them. For a file that belongs to the whole map, use the map's root node id -- the Files tab shows those as "Map".

| Tool | Description | Parameters |
|------|-------------|------------|
| `list_attachments` | Every file and link in the map (or a subtree), newest first, with the node it hangs on and the attachment id | `mapId`, `nodeId?`, `kind?` |
| `attach_link` | Hang a link on a node; also the second step after a multipart upload to `POST /api/media` (pass `kind: 'file'`) | `mapId`, `nodeId`, `url`, `title?`, `kind?`, `mimeType?`, `sizeBytes?` |
| `attach_file` | Upload a small file (up to 8 MB, base64) and hang it on a node in one step. Larger files: multipart `POST /api/media` with an API key, then `attach_link` | `mapId`, `nodeId`, `filename`, `contentType?`, `contentBase64` |
| `remove_attachment` | Take one attachment off a node by its id. The stored file stays readable for anyone with the link | `mapId`, `nodeId`, `attachmentId` |
| `read_attachment` | The contents of a stored file as text, one page at a time: text files, source, CSV/JSON verbatim, PDFs extracted. Images, video, archives, office files and links are refused with the URL to open instead. Files up to 32 MB; pages default to 20 000 characters and the result names the offset to continue from | `mapId`, `nodeId`, `attachmentId`, `offset?`, `maxChars?` |

### Bulk Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `bulk_update_nodes` | Update many nodes at once (flat or nested form) | `mapId`, `updates` |
| `bulk_create_nodes` | Create many nodes; later nodes can reference earlier `tempId`s as parents | `mapId`, `nodes` |
| `bulk_set_estimate` | Set effort estimates on many leaves | `mapId`, `estimates` |
| `bulk_set_progress` | Set percent complete on many leaves | `mapId`, `updates` |
| `bulk_set_actual_effort` | Record actual effort on many leaves | `mapId`, `updates` |
| `bulk_assign_to_sprint` | Assign many nodes to a sprint | `cycleId`, `nodeIds` |
| `bulk_assign_to_version` | Assign many nodes to a version (empty string to unassign) | `mapId`, `versionId`, `nodeIds` |
| `bulk_link_issues` | Link many nodes to issues (shared default owner/repo) | `mapId`, `owner?`, `repo?`, `links` |

### Task Property Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `set_estimate` | Set effort estimate on a leaf | `mapId`, `nodeId`, `estimate` |
| `set_actual_effort` | Record actual effort spent on a leaf (feeds estimation feedback loop) | `mapId`, `nodeId`, `actualEffort` |
| `set_progress` | Set percent complete on a leaf | `mapId`, `nodeId`, `percent` (0-100) |
| `set_status` | Set status on a node; warns if over WIP limit | `mapId`, `nodeId`, `status` |
| `set_priority` | Set priority on a node | `mapId`, `nodeId`, `priority` (P0-P3) |

### Dependency Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `add_dependency` | Add a dependency (blocks circular + self-refs) | `mapId`, `fromNodeId`, `toNodeId`, `type` (FS/SS/FF/SF) |
| `remove_dependency` | Remove a dependency | `mapId`, `nodeId`, `targetNodeId` |

### Version Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `list_versions` | List all versions for a map | `mapId` |
| `create_version` | Create a new version/release | `mapId`, `name`, `description?`, `targetDate?` |
| `update_version` | Change a version's name, description, target date, or status (null clears) | `versionId`, `name?`, `description?`, `targetDate?`, `status?` |
| `assign_to_version` | Assign one node to a version (empty string to unassign) | `mapId`, `nodeId`, `versionId` |

**Order warnings.** Releases are ordered by target date, and the forecast chains them in that order. If a `create_version` / `update_version` call leaves a target date that contradicts the intended order (e.g. V1 re-dated past V1.5), the tool result still reports success but appends one `⚠ Order warning: "V1.5" (2026-09-28) is dated before "V1" (2026-12-18) but sorts after it …` line per contradicting pair. Treat it as a prompt to re-check the dates — the forecast will use the date order as it stands. The write is never rejected.

### Milestone Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `list_milestones` | List milestones, optionally filtered by version | `workspaceId`, `versionId?` |
| `create_milestone` | Create a milestone within a version | `workspaceId`, `name`, `versionId?`, `description?`, `targetDate?` |

### Sprint / Cycle Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `list_cycles` | List sprints for a workspace | `workspaceId` |
| `create_cycle` | Create a sprint, optionally within a version | `workspaceId`, `name`, `startDate`, `endDate`, `versionId?` |
| `update_cycle` | Change a sprint's name, dates, status, or version | `cycleId`, `name?`, `startDate?`, `endDate?`, `status?`, `versionId?` |
| `assign_to_sprint` | Assign a node to a sprint | `cycleId`, `nodeId` |
| `unassign_from_sprint` | Remove a node from a sprint | `cycleId`, `nodeId` |
| `rollover_sprint` | Move incomplete items between sprints | `fromCycleId`, `toCycleId` |

### Schedule & Forecast Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `get_schedule` | Computed schedule and critical path; optionally scoped to a version | `mapId`, `versionId?` |
| `remaining_work` | How much is left for a map/subtree/version/milestone | `mapId`, `nodeId?`, `versionId?`, `milestoneId?` |
| `completion_forecast` | Planned + velocity-adjusted finish date vs target | `mapId`, `nodeId?`, `versionId?`, `milestoneId?` |
| `burnup` | Scope-flow + scope-creep detector over a time window | `mapId`, `sinceDays?`, `showDaily?` |
| `get_wip_status` | Current in-progress leaf count vs the map's WIP limit | `mapId` |
| `get_estimation_accuracy` | Actual vs estimated effort across completed leaves | `mapId`, `cycleId?`, `versionId?`, `assigneeId?` |

### Management Intelligence Tools

| Tool | Description | Parameters |
|------|-------------|------------|
| `status_digest` | Markdown status digest: done / in progress / behind / changes | `mapId`, `sinceDays?` |
| `alert_digest` | Threshold-triggered alerts (slipped milestones, overdue, unassigned P0/P1) | `mapId` |
| `risk_scan` | Stalled WIP, no-estimate leaves, overruns, fragile critical path | `mapId`, `nodeId?`, `versionId?`, `milestoneId?`, `stalledDays?` |
| `plan_lint` | Plan-quality coach: 11 hygiene checks (unestimated/oversized leaves, stale progress, overdue-unreplanned, calibration drift, missing done-criteria, stale plan, missing dependencies, uncovered/unscheduled must-requirements, stale acceptances), each with a teaching why + fix | `mapId`, `nodeId?`, `versionId?`, `cycleId?`, `stalledDays?`, `rule?`, `limit?` |
| `scope_simulate` | In-memory what-if: before/after totals for a list of add/remove/update patches | `mapId`, `patches` |

### Issue Tracker Tools (GitHub or Gitea)

| Tool | Description | Parameters |
|------|-------------|------------|
| `create_forge_repo` | Create a new repo with the caller's own GitHub/Gitea sign-in (README-seeded, private by default) and connect it to the map | `mapId`, `name`, `owner?`, `kind?`, `private?`, `description?` |
| `connect_forge_repo` | Connect a GitHub or Gitea repo to a workspace | `workspaceId`, `owner`, `repo`, `token`, `webhookSecret?`, `kind?`, `apiBaseUrl?`, `webBaseUrl?` |
| `import_issues` | Import issues into a functional tree; auto-creates versions/milestones | `mapId`, `parentNodeId?`, `includeAll?`, `owner?`, `repo?` |
| `link_issue` | Link a node to an existing issue | `mapId`, `nodeId`, `owner`, `repo`, `issueNumber` |
| `unlink_issue` | Remove a node's issue link without touching the issue | `mapId`, `nodeId`, `externalId?` |
| `create_issue_from_node` | Promote a node to a new issue and link it | `mapId`, `nodeId` |
| `forge_sync_overview` | Three-way diff: synced / only in MindBlown / only in the forge | `mapId`, `includeClosed?`, `format?` |

The pre-Gitea names (`connect_github_repo`, `import_github_issues`, `link_github_issue`, `bulk_link_github_issue`, `unlink_github_issue`, `create_github_issue_from_node`, `github_sync_overview`) still work as deprecated aliases.

### AI Tools (v0.7.0)

| Tool | Description | Parameters |
|------|-------------|------------|
| `ai_breakdown` | Break a node into suggested child tasks via the LLM; creates them by default | `mapId`, `nodeId`, `count?`, `hint?`, `apply?` |
| `ai_plan_questions` | Up to three questions to ask before drafting a plan (none when the description covers it); answers go to `ai_braindump` | `mapId`, `prose` |
| `ai_braindump` | Turn freeform prose into a nested tree under a parent node | `mapId`, `parentId`, `prose`, `maxDepth?`, `apply?` |
| `ai_estimate` | Calibrated effort estimate using past velocity + sample leaves | `mapId`, `text?`, `nodeId?`, `hint?` |
| `semantic_search` | Embedding-based search ranked by cosine similarity | `mapId`, `q`, `limit?` |
| `ai_standup` | Three-section narrative (Done / In progress / Blockers) over a look-back window | `mapId`, `sinceHours?` |

The AI tools talk to the `/api/ai/*` endpoints on the MindBlown server. `ai_breakdown` and `ai_braindump` both have an `apply` flag -- default `true` creates the nodes, `false` returns only a preview. `ai_estimate` uses up to 30 recently-completed leaves as calibration samples and multiplies the raw LLM guess by the map's fudge factor so the answer lines up with `completion_forecast` projections. `semantic_search` silently skips nodes without an embedding -- coverage depends on whether embeddings have been backfilled for the map.

---

## Available Resources (6)

Resources provide read-only data that the AI can access for context.

| Resource URI | Description |
|-------------|-------------|
| `mindblown://maps` | List of all maps with summary stats (name, progress, health, effort unit) |
| `mindblown://maps/{mapId}` | Full map tree as formatted text with status, progress, and effort for every node |
| `mindblown://maps/{mapId}/health` | Health report: lists all at-risk and behind nodes with reasons |
| `mindblown://maps/{mapId}/schedule` | Schedule with critical path and projected dates |
| `mindblown://maps/{mapId}/sprints` | Sprint overview with progress per sprint |
| `mindblown://nodes/{nodeId}` | Single node with all properties and computed fields |

---

## Available Prompts (5)

Prompts are pre-built templates that guide the AI through common workflows.

| Prompt | Description | Parameters |
|--------|-------------|------------|
| `project_status` | Summarize overall project health -- progress, on-track areas, concerns, recommended actions | `mapId` |
| `sprint_review` | Review sprint progress -- velocity, what went well, what is at risk, blockers | `cycleId` |
| `estimate_tasks` | Suggest effort estimates for all unestimated leaf tasks, with reasoning based on already-estimated tasks | `mapId` |
| `identify_risks` | Analyze project risks -- health issues, dependency bottlenecks, overdue items, with severity ranking and mitigation | `mapId` |
| `daily_standup` | Generate a standup update -- what was done (last 24h changes), what is in progress, blockers | `mapId` |

---

## Example Conversations

### "What's the project status?"

**You:** What is the current status of my Website Redesign project?

**AI:** Let me check your project.

*AI calls `list_maps` to find the map, then `get_map` with the map ID, then reads the `mindblown://maps/{mapId}/health` resource.*

**AI:** Here is the status of Website Redesign:

- **Overall:** 23% complete, 47 days of effort estimated
- **Design (75%):** Nearly done. Wireframes complete, visual design at 80%, design system at 25%.
- **Frontend (10%):** Just getting started. Component library at 15%, page templates at 5%.
- **Backend (0%):** Not started. This is the biggest risk -- 12 days of work with no progress yet.
- **Content (30%):** Copywriting in progress, photography barely started.

The Backend branch is flagged as **at risk** because it has zero progress and significant effort remaining. I recommend prioritizing API endpoints this week.

---

### "Estimate all unestimated tasks"

**You:** Can you suggest estimates for the unestimated tasks in my project?

**AI:** Let me look at your tasks.

*AI uses the `estimate_tasks` prompt, which loads all leaf nodes and identifies unestimated ones.*

**AI:** I found 4 unestimated leaf tasks. Based on the complexity of already-estimated tasks in this project (effort unit: days):

| Task | Suggested Estimate | Reasoning |
|------|--------------------|-----------|
| Set up CI/CD | 2 days | Similar to "Database Migration" (estimated at 2d) -- standard pipeline setup |
| Write API docs | 3 days | Your API has 6 endpoint groups; similar scope to "Copywriting" (estimated at 5d) but more structured |
| Load testing | 1 day | Scripted test runs, comparable to the simpler tasks in your project |
| User acceptance testing | 3 days | Requires coordinating with stakeholders; similar to "Visual Design" review cycles |

Want me to apply these estimates? I can use `bulk_update_nodes` to set them all at once.

**You:** Yes, apply them.

*AI calls `bulk_update_nodes` with the 4 updates.*

**AI:** Done. All 4 tasks are now estimated. Your project total effort updated from 47 days to 56 days.

---

### "Set up version planning"

**You:** We're planning two releases -- V1 is the MVP due in June, V2 adds advanced features for Q4. Set that up.

**AI:** Let me create the version structure.

*AI calls `create_version` twice, then `create_milestone` for key deliverables.*

**AI:** Done. I created:

- **V1** (target: June 30) with milestones:
  - "Core System MVP" -- the minimum viable product
  - "Billing Module" -- payment processing
- **V2** (target: December 15) with milestones:
  - "Advanced Reporting" -- analytics dashboard
  - "API Platform" -- public API for integrations

Now I'll tag the relevant tasks. Looking at your map, the Backend and Design branches seem like V1 work, and the API Platform branch is V2.

*AI calls `update_node` on each relevant node to set `versionId` and `milestoneId`.*

**AI:** Tagged 18 nodes with version and milestone. The tree structure stays the same (organized by functional area), but now you can track what ships in each release. Use `list_versions` or `list_milestones` anytime to check release scope.

---

### "Create a sprint for next week"

**You:** Create a sprint for next week within V1 and assign the highest-priority unfinished tasks.

**AI:** Let me check your current tasks and set that up.

*AI calls `list_versions` to get the V1 ID, then `get_map` to see all nodes, then `create_cycle` with next week's dates and the V1 versionId.*

**AI:** I created **Sprint 5** (April 7 - April 11) within V1.

Now let me find the best V1 tasks to include. Looking at unfinished P0 and P1 tasks tagged for V1:

- "API Endpoints" (P0, 7 days, 0% complete) -- too large for a 1-week sprint alone
- "Component Library" (P1, 8 days, 15% complete) -- in progress, 6.8 days remaining
- "Design System" (P1, 4 days, 25% complete) -- in progress, 3 days remaining

I recommend assigning "Design System" (3 days remaining) and splitting "API Endpoints" into smaller tasks if possible. The sprint has 5 working days of capacity.

*AI calls `assign_to_sprint` for "Design System".*

**AI:** Assigned "Design System" to Sprint 5. Want me to break down "API Endpoints" into smaller tasks that could fit in this sprint?

---

### "What's blocking us?"

**You:** What are the current blockers and risks?

*AI uses the `identify_risks` prompt to analyze health signals, dependency bottlenecks, and overdue items.*

**AI:** I found 3 risks:

1. **Backend branch at risk (severity: high)** -- 12 days of work with 0% progress. "API Endpoints" blocks "Page Templates" (FS dependency). If API work doesn't start this week, Frontend will be blocked.

2. **Dependency bottleneck on "Design System" (severity: medium)** -- 3 other tasks depend on it (Component Library, Page Templates, and Photography). It is only 25% complete. Any delay here cascades to 3 downstream tasks.

3. **"Photography" overdue (severity: low)** -- due date was March 28, currently at 10%. Low impact since it is not on the critical path, but should be rescheduled or reassigned.

Recommended priority: Start Backend API work immediately (risk 1), then unblock Design System (risk 2).

---

## Troubleshooting

### Tools not appearing in AI client

This is the most common issue. Check these in order:

1. **Restart the AI session.** MCP servers are loaded at session startup. If you added the config while a session was running, it won't see the server until you restart.

2. **Verify the config is in the right file:**
   - Claude Code: `~/.claude.json` (for user scope) or `.mcp.json` (for project scope)
   - NOT `~/.claude/settings.json` or `~/.claude/mcp.json` -- these are different files
   - Run `claude mcp list` to verify: you should see `mindblown: ... - ✓ Connected`

3. **Check the MCP server can start:**
   ```bash
   MINDBLOWN_API_URL=http://localhost:3001 MINDBLOWN_TOKEN=<token> \
     node /path/to/mindblown/packages/mcp/dist/index.js
   ```
   If it hangs silently, that's correct (it's waiting for stdio input). Press Ctrl+C.

4. **Verify the backend is running:**
   ```bash
   curl http://localhost:3001/api/health
   ```

### "Error: connect ECONNREFUSED"

The MCP server cannot reach the MindBlown API. Make sure:
- The backend is running (`node packages/server/dist/index.js`)
- `MINDBLOWN_API_URL` points to the correct host and port (default: `http://localhost:3001`)
- If running in Docker, use the container network address, not `localhost`

### "API Error (401): Unauthorized"

Your JWT token has expired or is invalid.
- Tokens expire after 7 days by default (configurable via `JWT_EXPIRES_IN`)
- Generate a new token by logging in again:
  ```bash
  curl -s -X POST http://localhost:3001/api/auth/login \
    -H "Content-Type: application/json" \
    -d '{"email": "you@example.com", "password": "your-password"}'
  ```
- Update `MINDBLOWN_TOKEN` in your MCP config and restart your AI client

### "MCP server failed to start"

- Verify the MCP server is built: `cd packages/mcp && pnpm build`
- Check the path in your MCP config is absolute and correct
- Verify Node.js 20+ is installed: `node --version`

### "No maps found" when maps exist

The token might belong to a user without access. Check that the user associated with the token has permission to view the maps in question.
