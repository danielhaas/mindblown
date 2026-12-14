# Self-Hosting MindBlown

This guide covers deploying MindBlown on your own infrastructure.

---

## Requirements

- **Node.js** 20 or later
- **PostgreSQL** 16 or later
- **pnpm** 9 or later (for building from source)
- **Docker and Docker Compose** (optional, for containerized deployment)

---

## Option A: Docker (Recommended)

The simplest way to run MindBlown in production.

### 1. Clone the repository

```bash
git clone https://github.com/your-org/mindblown.git
cd mindblown
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and set production values (see [Environment Variables](#environment-variables) below). At minimum, change `JWT_SECRET`.

### 3. Start everything

```bash
docker compose up -d
```

This starts:
- **PostgreSQL 16** on port 5433
- **MindBlown API** on port 3001

The database is automatically migrated and seeded on first start.

### 4. Verify

```bash
curl http://localhost:3001/api/health
```

You should see `{"status":"ok","timestamp":"..."}`.

### Rebuilding after updates

```bash
git pull
docker compose build
docker compose up -d
```

---

## Option B: Manual

### 1. Set up PostgreSQL

Install PostgreSQL 16+ and create a database:

```bash
sudo -u postgres createuser mindblown
sudo -u postgres createdb mindblown -O mindblown
sudo -u postgres psql -c "ALTER USER mindblown WITH PASSWORD 'your-secure-password';"
```

### 2. Clone and install

```bash
git clone https://github.com/your-org/mindblown.git
cd mindblown
pnpm install
```

### 3. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:

```env
DATABASE_URL=postgresql://mindblown:your-secure-password@localhost:5432/mindblown
PORT=3001
JWT_SECRET=your-random-secret-at-least-32-characters
JWT_EXPIRES_IN=7d
```

### 4. Build

```bash
pnpm build
```

### 5. Start the API server

```bash
cd packages/server
node dist/index.js
```

The database tables are created automatically on first start.

### 6. Build and serve the frontend

```bash
cd packages/mindmap
pnpm build
```

The built files are in `packages/mindmap/dist/`. Serve them with any static file server (nginx, caddy, etc.) or use the API server's static file serving if configured.

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `postgresql://mindblown:mindblown@localhost:5433/mindblown` | PostgreSQL connection string |
| `PORT` | `3001` | API server port |
| `JWT_SECRET` | `mindblown-dev-secret-change-in-production` | Secret for signing JWT tokens. **Change this in production.** Use a random string of at least 32 characters. |
| `JWT_EXPIRES_IN` | `7d` | Token expiration time. Accepts values like `7d`, `24h`, `30m`. |
| `MINDBLOWN_API_URL` | `http://localhost:3001` | MCP server only: URL of the MindBlown API |
| `MINDBLOWN_TOKEN` | (empty) | MCP server only: JWT token for API authentication |
| `KUMA_FORGE_CATCHUP_PUSH_URL` | (empty) | Optional Uptime-Kuma/Gatus push URL for the forge catch-up heartbeat (the older `KUMA_GITHUB_CATCHUP_PUSH_URL` still works) |
| `KUMA_FORGE_AUTH_FAILURE_PUSH_URL` | (empty) | Optional push URL for the forge auth-failure alarm (`KUMA_GITHUB_AUTH_FAILURE_PUSH_URL` still works) |
| `KUMA_FORGE_DRIFT_PUSH_URL` | (empty) | Optional push URL for the drift audit (`KUMA_GITHUB_DRIFT_PUSH_URL` still works) |

---

## AI Backends (optional)

MindBlown runs without any LLM. AI features are switched on by configuring a backend; anything not offered by the configured backend is hidden in the UI and answered with `503 AI_NOT_CONFIGURED` by the API and the MCP tools. Private installs that must not talk to public LLM providers simply leave both variables unset, or point `AI_BASE_URL` at a model inside their own network.

| Variable | Description |
|----------|-------------|
| `AI_BASE_URL` | OpenAI-compatible base URL of a local model server, e.g. `http://ollama.internal:11434/v1` (Ollama, vLLM, llama.cpp, LM Studio). |
| `AI_MODEL` | Chat model on that server. Default `qwen2.5:14b`. |
| `AI_EMBED_BASE_URL` | OpenAI-compatible embeddings endpoint. Defaults to `AI_BASE_URL`. Set it alone on a Claude-only install that wants semantic search from a local embedding model. |
| `AI_EMBED_MODEL` | Embedding model on that server. Default `nomic-embed-text`. |
| `AI_API_KEY` | Bearer token for `AI_BASE_URL`. Ollama ignores one; vLLM started with `--api-key`, LiteLLM and hosted OpenAI-compatible endpoints answer 401 without it. |
| `AI_EMBED_API_KEY` | Bearer token for `AI_EMBED_BASE_URL`. Defaults to `AI_API_KEY` when the embeddings share the chat host, otherwise to none. |
| `AI_MAX_CONCURRENCY` | Parallel requests to the local backend. Default 1 (Ollama serves one request per model); raise it on vLLM. |
| `AI_THINKING` | `off` switches a thinking model's reasoning phase off via `chat_template_kwargs.enable_thinking=false` (vLLM, llama.cpp with Qwen3). Turns a 10 s JSON draft into under a second on qwen3.6-27b. Leave unset on Ollama. |
| `AI_PRIORITY` | The local backend supports request priority (vLLM started with `--scheduling-policy priority`). `on` sends `priority: -10` on requests a person waits for (in-app chat), so they run ahead of background jobs (drafts, triage, embeddings), which stay at 0; an integer sends that value instead. Unset by default: a vLLM on the default `fcfs` policy rejects any non-zero priority. |
| `AI_REASONING_EFFORT` | `low` / `medium` / `high` for a thinking model whose reasoning you keep (LM Studio): sent as `reasoning_effort` and adds 4096 tokens of output headroom. Leave unset on Ollama, which rejects the parameter. |
| `ANTHROPIC_API_KEY` | Claude API key. Enables the Claude backend (public internet). |
| `ANTHROPIC_MODEL` | Claude model for chat. |
| `TRIAGE_PROVIDER` | Backend for GitHub issue triage: `auto` (default, follows the admin-selected chat provider), `anthropic` or `ollama`. Falls back to whatever is configured. |
| `TRIAGE_MODEL` | Claude model for triage (default `claude-haiku-4-5`). A local backend always triages with its `AI_MODEL`. |
| `TRIAGE_AUTO_APPLY_CONFIDENCE` | Confidence (0–100) at which a Claude `place` decision auto-creates the node. Default 75. |
| `TRIAGE_LOCAL_AUTO_APPLY_CONFIDENCE` | Same lever for decisions made by a local model. Default 101 = never auto-apply; lower it once you trust the model. |
| `TRIAGE_LOCAL_AUTO_CONFIRM_SKIP_CONFIDENCE` | Local-model counterpart of `TRIAGE_AUTO_CONFIRM_SKIP_CONFIDENCE`. Default 101 = every local skip waits for review. |

What each mode offers today:

| Feature | No LLM | Local model (`AI_BASE_URL`) | Claude (`ANTHROPIC_API_KEY`) |
|---------|--------|-----------------------------|------------------------------|
| Mindmap, views, GitHub sync, MCP tools, fleet dispatch | yes | yes | yes |
| AI chat panel | – | yes | yes |
| Breakdown, brain dump, estimate, refine structure, standup | – | yes | yes |
| Semantic search (embeddings) | – | yes | only with `AI_EMBED_BASE_URL` pointing at a local embedding model |
| GitHub issue triage | – | yes (review-only by default) | yes |

### Per-map AI policy

The provider choice above is server-wide. A map can narrow it in its settings (gear icon on the map → "AI policy for this map"), or via the `update_map` MCP tool's `aiPolicy`:

| Policy | Effect |
|--------|--------|
| `any` (default) | Follows the server-wide provider. |
| `local` | Only the local model is ever used for this map. If no local backend is configured the AI features are off for the map — it never falls back to Claude. |
| `none` | No AI at all for this map: chat, structured features, semantic search, node embeddings and issue triage are all off, and `/api/ai/*` answers `503 AI_POLICY` for it. |

Enforced on the server, so it holds for the web UI, the REST API and MCP clients alike. `GET /api/ai/config?mapId=<id>` reports a map's effective capabilities. Use `local` or `none` for projects whose content must not reach a public LLM while other maps on the same server keep using Claude.

With both configured, chat, triage and the structured features use the admin-selected provider (Settings → AI Provider) and every feature is available. The chat's semantic-search tool is offered to Claude and to local models of roughly 30B parameters and up; smaller local models pick between text and semantic search at random, so they only get text search. A map with triage enabled on a server without any LLM logs one warning at startup and routes incoming issues straight to the inbox. Triage decisions made by a local model are never auto-applied unless `TRIAGE_LOCAL_AUTO_APPLY_CONFIDENCE` is lowered; they queue in the Triage panel for review.

`GET /api/ai/config` reports the effective flags as `capabilities` and is served even in no-LLM mode.

---

## Issue tracker: GitHub or Gitea (optional)

MindBlown syncs nodes with the issues of one repository per workspace. Two forges are supported with the same feature set — import, issue-from-node, close on done, catch-up reconcile, drift audit, triage label writeback, and the PR gates that drive nodes to done when a pull request merges:

| | GitHub | Gitea / Forgejo (self-hosted) |
|---|---|---|
| Auth | GitHub App installation (recommended) or a personal access token | Personal access token |
| Connect | Settings → GitHub → *Install the app* or *Use legacy token* | Settings → GitHub → *Forge: Gitea*, instance URL + token |
| Webhooks | Delivered by the App, or a repository webhook for token setups | Repository webhook |
| Not available | — | Check-suite status on PR gates (Gitea has no `check_suite` event); close reasons (`not_planned`) |

### Signing in with Gitea instead of pasting a token

Register an OAuth2 application on the Gitea instance (*Settings → Applications → Manage OAuth2 Applications*, confidential, redirect URI `https://<your-mindblown>/api/auth/gitea/callback`) and set on the server:

| Variable | Description |
|----------|-------------|
| `GITEA_URL` | Instance root, e.g. `https://git.example.com` |
| `GITEA_OAUTH_CLIENT_ID` / `GITEA_OAUTH_CLIENT_SECRET` | The application's credentials |
| `PUBLIC_URL` | This server's public origin (the callback is built from it; falls back to `FRONTEND_URL`) |
| `ENCRYPTION_KEY` | Already required for GitHub sign-in; the user's Gitea tokens are stored encrypted with it |

The GitHub panel then shows **Sign in with Gitea** and, once signed in, a picker of the repositories that user can see; **Use this repository** binds the workspace (allowed for MindBlown admins, the workspace owner and map admins of that workspace). Tokens are refreshed automatically; revoking the grant on Gitea (or *Disconnect Gitea account*) stops the sync until someone signs in again or connects with a token.

The sign-in state is bound to the browser with a cookie on `/api/auth/gitea`, so the app and the API must be served from the same host (as in the setup above); a callback arriving without that cookie is rejected with `reason=state_not_from_this_browser`.

### Connecting a Gitea repository with a token

1. In Gitea, create an access token for a user who can read and write the repository (*Settings → Applications*, scopes `repository: read and write`, `issue: read and write`).
2. In MindBlown open the map's GitHub panel, choose **Forge: Gitea / Forgejo**, enter the instance URL (`https://git.example.com` — the API is reached under `/api/v1` automatically), the token, owner and repository name, and press **Test connection**. The check reads the repository and reports whether the token can write to it.
3. Press **Connect**. This binds the map you connected from to the repository; other maps of the workspace are not bound and do not sync with it. The MCP tool `connect_forge_repo` does the same with `kind: "gitea"`, `apiBaseUrl` and `mapId`.
4. Connecting (token or sign-in) also creates the repository webhook: target `https://<your-mindblown>/api/webhooks/github` (from `PUBLIC_URL`, else `FRONTEND_URL` — with neither set the webhook is not created and the panel says so), content type JSON, a generated secret that MindBlown stores with the connection, and the issue and pull-request events. The **Webhook** box in the panel shows whether the repository has it and can repair it (**Set up webhook** / **Repair webhook**, or `POST /api/integrations/forge/webhook { workspaceId }`). Creating webhooks needs a token with admin rights on the repository; without them the box lists the steps to add it by hand in *Settings → Webhooks*. Without a webhook MindBlown only polls every 5 minutes and never sees pull requests.
5. If MindBlown lives on a private address, allow it in Gitea's `app.ini`: `[webhook] ALLOWED_HOST_LIST = private` (or the host name) — otherwise Gitea refuses to create the webhook.

Issue numbers and labels behave as on GitHub. Labels that don't exist on the repository are created when MindBlown publishes a node as an issue; the triage writeback (`triage:placed` / `triage:skipped`) expects them to exist and logs a warning otherwise, exactly as on GitHub.

Existing GitHub installs need no change: connections created before the Gitea support default to github.com.

### Issues from outside authors

On a public repository anyone can open an issue, and ingest turns each new issue into a todo node an agent fleet can pull. So a new issue whose author is not trusted lands with the `needs-human` tag: it is created, placed and visible, but the pull queue holds it until a person removes the tag. Label changes on the issue don't strip the tag; once you remove it, it stays removed.

Trusted authors are the repository owner plus the logins in `FORGE_TRUSTED_LOGINS` (comma-separated, case-insensitive), e.g. `FORGE_TRUSTED_LOGINS=fleet-bot,my-app[bot]`. Issues that were already ingested are not touched. This is a stopgap until per-map trust levels land (#495).

Limits worth knowing:

- Connecting a self-hosted forge (and the *Test connection* call for one) is an admin action done from a web session: the server fetches the URL you type with the token you type, so API keys — including the MCP HTTP transport — are refused for that. Connecting github.com is open to any authenticated user, as before.
- A Gitea token scoped to the repository only cannot list organisation-level labels; those still resolve by name when MindBlown adds them, but a label MindBlown creates itself is always created on the repository.
- One forge per workspace. A repository named `owner/repo` on both GitHub and Gitea in the same installation would share issue identities (`owner/repo#N`) — keep the names distinct.
- Gitea has no close reason and its timeline does not attribute a merge-close to a commit. The abandoned-PR reopen and the closed-issue audit therefore only act on closes made by MindBlown's own login: set `MINDBLOWN_BOT_LOGIN` to the user whose token you connected, otherwise every close looks like a human decision and is left alone (the safe direction).

## Public holidays (optional)

A map can schedule on a working calendar: pick a country or country-region in the Gantt's **Holidays** control (or `update_map holidayJurisdiction: "CH-ZH"`). Holidays are resolved on the server from the bundled [date-holidays](https://github.com/commenthol/date-holidays) package — nothing is fetched at runtime, so it works air-gapped. Only official public holidays count; add half-days and bank days as the map's own days off.

Holiday data © date-holidays contributors, licensed [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) (code: ISC).

## Slack DMs (optional)

Each person can get a Slack DM for every question filed under their answerer name and every ticket they may approve, on every map they can view. The DM is edited once the item no longer waits. This runs alongside Pushover and the daily mail.

1. Create a Slack app in your workspace (api.slack.com/apps → *From scratch*), add the bot scope `chat:write`, and install it. Under *App Home*, allow users to send messages from the Messages tab.
2. Set `SLACK_BOT_TOKEN=xoxb-…` on the API server and restart it. Without it, nothing is sent and the Slack section is hidden in Settings.
3. Each person opens **Settings → Slack**, enters their Slack member ID (Slack: profile → ⋮ → Copy member ID) and types back the six-digit code the bot DMs them. One Slack account links one MindBlown user.

What is already open when someone links is not sent. Only items that start waiting after that arrive as DMs. Unticking a map in Settings mutes it. Agents can do the same with the `slack_dm` MCP tool.

**Daily digest in Slack.** A linked person can also tick **Daily digest in Slack** (off by default; MCP `slack_dm` with `digest: true`). They then get the daily mail's content — open questions, approvals, stale pull requests, merged-not-live, plan hygiene — as one DM, at the same hour (`DIGEST_MAIL_HOUR` in `DIGEST_MAIL_TZ`, default 08:00 Europe/Zurich). It is independent of the mail: either, both or neither can be on, and it works without SMTP. Muted maps are left out of it. Each person gets it at most once a day, also across restarts; a failed send is retried on the next 10-minute tick, up to three times that day.

### Answering from Slack (optional)

With a signing secret, the DMs carry buttons: one per offered answer, **Answer…** (free text) and **Later** on a question; **Approve** / **Reject** on a ticket waiting for approval.

1. In the Slack app: *Interactivity & Shortcuts* → on, Request URL `https://<your host>/api/slack/interactions`.
2. Copy *Basic Information → Signing Secret* to `SLACK_SIGNING_SECRET=…` on the API server and restart it. The log says `buttons on`.

A map's admins also get its deploy state: merged commits not live past the alert threshold (the same that goes to Pushover — the map's deploy probe, or this server's own checkout), closed once they are live; and the finished outside tickets waiting for a deploy signal, with **Mark deployed** (the Fleet tab's button: the reporters are asked to check the fix). A drift not read yet since a restart, or a probe that failed, leaves those DMs as they are. PRs the fleet left for a person (Needs a human merge / No CI / CI red / Merge conflict) come as a DM to each person who may merge them (the map's trusted list, with edit), with **View PR** and — where a merge can go through — **Review & merge…**: a dialog with the PR as the forge has it right now (head, every check, the files) and a **Merge** pinned to that head; a PR that changed meanwhile, red CI, a conflict or a protected branch is refused and the reason shown. A click acts as the MindBlown user the Slack account is linked to, with that user's rights at that moment — the same checks and writes as the web app. An unlinked account, a missing right (edit on the map; the trusted list for approvals), an item already answered elsewhere, or a ticket edited since the DM was sent: the clicker gets a reply only they see, and nothing is written. Slack signs every request; one with a wrong signature or a timestamp more than five minutes off is refused. The proxy configs below already forward `/api/*`, which includes this URL. DMs sent before the secret was set keep their plain links.

App manifest with every part (DMs, buttons, team channels, asking MindBlown):

```yaml
display_information:
  name: MindBlown
features:
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false   # people may write to the bot (asking MindBlown)
  bot_user:
    display_name: MindBlown
    always_online: true
oauth_config:
  scopes:
    bot:
      - chat:write
      - channels:read   # team channels: who is in a channel (connecting it; no DM for a question its post @-mentions)
      - groups:read     # the same for private channels
      - app_mentions:read   # asking MindBlown: @MindBlown in a channel
      - im:history          # asking MindBlown: a message in the bot's DM
      - channels:history    # a reply in MindBlown's thread without @MindBlown
      - groups:history      # the same in private channels
settings:
  interactivity:
    is_enabled: true
    request_url: https://<your host>/api/slack/interactions
  event_subscriptions:
    request_url: https://<your host>/api/slack/events
    bot_events:
      - app_mention
      - message.im
      - message.channels
      - message.groups
```

### Asking MindBlown from Slack (optional)

`@MindBlown what is blocked?` in a channel, or any message in the bot's DM, goes to the in-app AI chat as the person who wrote it — their linked MindBlown account, their rights, the map's AI policy — and the answer comes back in a thread under the message. A conversation is remembered: in a channel, the thread under the first question (a reply there is answered without @MindBlown while the conversation is less than 30 minutes quiet and the writer is linked, unless it @mentions a colleague; later, @mention the bot again. Every other channel message is dropped unread); in the DM, replies come as plain messages and the conversation runs until 30 minutes of quiet or until another map is named. A follow-up stays on the conversation's map. Answers link the tickets and maps they name back to MindBlown. A new ticket asked for ("new ticket: payments fail on expired cards") goes through ticket intake, as in the web dialog: the bot shows the draft, any existing ticket it duplicates and its questions, and creates it only after you say yes. Conversations idle for a week are deleted. In a DM it may be asked about any map the person can view; in a channel only about the maps connected to that channel — the answer is read by everyone there, who already get those maps' activity — and another map is refused with "ask me in a DM". Among those, the chat works on the map the message names ("Loke-Support: what's open?"), else the only one, else the one the person asked about last; otherwise the reply asks which.

1. In the Slack app: *Event Subscriptions* → on, Request URL `https://<your host>/api/slack/events` (Slack checks it at once — the API must be running with `SLACK_SIGNING_SECRET`), and under *Subscribe to bot events* add `app_mention`, `message.im`, `message.channels` and `message.groups` (the last two: replies in MindBlown's threads without @MindBlown — Slack then sends every message of the channels the bot is in; MindBlown keeps only those replies).
2. *App Home* → *Show Tabs* → *Messages Tab*: tick "Allow users to send Slash commands and messages from the messages tab" (otherwise nobody can write to the bot).
3. Reinstall the app (the events add the scopes `app_mentions:read`, `im:history`, `channels:history` and `groups:history`).

A Slack account that is not linked gets a reply saying how to link it, and nothing runs.

### Team channels (optional)

A map's activity can also go to a team's Slack channel. A channel is a target of the map's outgoing webhooks, so it uses the same events, the same scope (`map`, or `workspace` for the workspace owner), the same once-per-item dedupe and the same retries.

1. Give the app the scopes `channels:read` and `groups:read` (OAuth & Permissions → Bot Token Scopes, then reinstall the app), and invite the bot to the channel: `/invite @MindBlown`. The scopes let MindBlown check that whoever connects a channel is a member of it (system admins are not checked), and who gets a question in the channel instead of a DM (below).
2. Copy the channel ID: open the channel → its name → *About* → *Channel ID* at the bottom.
3. Subscribe it, as an admin of the map: in the map's **Settings → Slack channels** (paste the channel ID, tick the events, *Connect channel*; the same place changes events, pauses, sends a test message or removes it), or MCP `create_webhook` with `slackChannel: "C0123ABCD"` (and, for example, `events: ["node.question", "node.blocked", "node.done"]`), or `POST /api/maps/:id/webhooks` with `{ "slackChannel": "C0123ABCD", "events": [...] }`. `ping_webhook` posts a test message; a channel the bot is not in fails with `not_in_channel`.

Questions arrive as messages of their own with the answer buttons. A channel that starts hearing a map's questions (connected, moved to another channel, resumed, or Questions ticked) first gets the questions already open on the map, most pressing first, up to 25; one it already shows is never posted twice. A click acts as the person who clicked: their Slack account must be linked in MindBlown, and they need edit access to the map. When a question is answered anywhere (web, MCP, a DM or the channel), its channel message is edited to say who answered what. A question for someone whose linked Slack account is in the channel @-mentions them there, and they get no DM of it — the channel post is their copy, and Slack notifies them as for a DM; a DM already sent for it is closed ("No longer waiting on you") by the next minute sweep. The same holds for steps. Someone not in the channel, a map without one, or a channel whose members MindBlown cannot read (scope missing, bot not invited) gets the DM as before. Membership is read from Slack and kept for 10 minutes. Other events are one line each, and several arriving at once are posted as one digest message. Slack allows about one message per second per channel; each channel has its own queue.

Tickets waiting for approval (the `ticket.proposed` event, *Tickets waiting for approval* in Settings) are opt-in: a channel or URL webhook gets them only when its events name `ticket.proposed` — one set to every event (an empty list) does not, since they carry the reporter's text and, in a channel, live buttons. They arrive as messages of their own with **Approve** and **Reject**, like the personal approval DM. One message per ticket and proposal: a ticket sent back for approval after an untrusted edit is posted again. A click acts as the person who clicked and needs their approval right — a linked Slack account, edit access to the map and a place on its trusted list; anyone else gets a reply only they can see, and nothing is written. A ticket edited since the message was posted is not approved: the message is refreshed to the current text instead. When the ticket is approved or rejected anywhere (web, a DM or the channel), the message is edited to say who decided, without buttons; one whose ticket stops waiting otherwise (deleted, finished, moved to another map) is closed by the minute sweep.

**Group by ticket** (one thread per ticket). With this on, the channel shows one line per active ticket instead of one per event. The ticket's first event posts a parent message with its state, e.g. "▶️ Fix the refund retry — in progress", linked to the ticket. That line is edited whenever the state changes: in progress → blocked, waiting on a person or waiting for approval → PR #N open → PR #N merged → done. The events themselves (started, released, status changed, blocked, behind, done) are replies in the ticket's thread, with the same texts as before, and several events of one ticket arriving together are one reply. Questions and approvals are replies too, also sent to the channel, so they still show there with their buttons and are edited once answered or decided. Events that belong to no ticket (nothing left to pick up, fleet idle) stay top-level. A thread ends when its ticket is done or deleted, and the parent shows the final state. When the ticket comes back later (after it was done, or after 24 h without a post in its thread), or someone deleted its parent in Slack, it gets a new parent. Moving or removing the connection also ends its threads. A reply in a ticket's thread that @mentions nobody goes to MindBlown's chat about that ticket, under the same rules as other thread replies: a linked writer, at most 30 minutes after the last post in the thread, and only maps connected to the channel (for a workspace-wide connection: the ticket's map, if the writer can see it). The toggle is per connection: tick or untick *Group by ticket* under the channel in **Settings → Slack channels**, or set `groupByTicket` in `create_webhook` / `update_webhook` or in `POST` / `PATCH /api/maps/:id/webhooks`. New connections have it on. Connections made before it existed keep one message per event until someone ticks it.

Channel members do not need MindBlown accounts and see the map's activity, which is why only an admin of the map may connect a channel.

### Trying it out

After setup, one pass through each part:

1. **Link:** Settings → Slack → your member ID → the code the bot DMs you. The bot says "MindBlown is linked".
2. **Questions:** flag a blocker question on a ticket of a map with a fleet; the DM arrives within a minute. Click an option — the ticket's description gets the decision line and the DM says who answered.
3. **Channel:** a map's Settings → Slack channels → paste a channel ID (invite the bot first) → *Send test*. Flag another question: it appears in the channel too, and answering it anywhere edits the message.
4. **Ask:** `@MindBlown what is blocked?` in that channel, or any question in the bot's DM. The answer comes back in a thread; a follow-up in the thread remembers the first.
5. **Approvals:** tick *Tickets waiting for approval* on the channel; a ticket from someone outside the trusted list arrives with Approve / Reject.
6. **PRs:** a PR waiting on a person arrives as a DM; *Review & merge…* shows its head and checks and merges exactly that head.
7. **Digest:** tick *Daily digest in Slack*; it arrives at the mail's hour the next day.

## Reverse Proxy (nginx)

For production, put MindBlown behind a reverse proxy with SSL.

### Example nginx configuration

```nginx
upstream mindblown_api {
    server 127.0.0.1:3001;
}

server {
    listen 80;
    server_name mindblown.example.com;
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    server_name mindblown.example.com;

    ssl_certificate /etc/letsencrypt/live/mindblown.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mindblown.example.com/privkey.pem;

    # Frontend static files
    root /opt/mindblown/packages/mindmap/dist;
    index index.html;

    # API proxy
    location /api/ {
        proxy_pass http://mindblown_api;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # WebSocket proxy
    location /ws/ {
        proxy_pass http://mindblown_api;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 86400;
    }

    # Webhook endpoint (GitHub)
    location /api/webhooks/ {
        proxy_pass http://mindblown_api;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # SPA fallback — serve index.html for frontend routes
    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

---

## Systemd Service

Create a service file to auto-start the API server.

### /etc/systemd/system/mindblown.service

```ini
[Unit]
Description=MindBlown API Server
After=network.target postgresql.service
Requires=postgresql.service

[Service]
Type=simple
User=mindblown
WorkingDirectory=/opt/mindblown
Environment=NODE_ENV=production
EnvironmentFile=/opt/mindblown/.env
ExecStart=/usr/bin/node packages/server/dist/index.js
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable mindblown
sudo systemctl start mindblown
sudo systemctl status mindblown
```

View logs:

```bash
journalctl -u mindblown -f
```

---

## Backup

### Database backup

```bash
pg_dump -U mindblown -h localhost -d mindblown > mindblown_backup_$(date +%Y%m%d_%H%M%S).sql
```

### Restore from backup

```bash
psql -U mindblown -h localhost -d mindblown < mindblown_backup_20250901_120000.sql
```

Uploaded files are not in the database. They live under `MEDIA_DIR` (default `packages/server/.media`; see `deploy/README.md`), and a restore needs that directory too. `./scripts/backup.sh` writes both.

### Automated daily backup (cron)

```bash
crontab -e
```

Add:

```
0 2 * * * pg_dump -U mindblown -h localhost -d mindblown | gzip > /backups/mindblown_$(date +\%Y\%m\%d).sql.gz
```

---

## Updating

```bash
cd /opt/mindblown
git pull
pnpm install
pnpm build
sudo systemctl restart mindblown
```

If using Docker:

```bash
cd /opt/mindblown
git pull
docker compose build
docker compose up -d
```

Database migrations run automatically on server start -- no manual migration step needed.

`GET /api/version` returns the commit the running server was started on (`{"commit": "<sha>", "builtAt": "<ISO>"}`, no auth). Set it as the deploy probe of the map bound to your MindBlown repo (`update_map deployProbe: "https://<your-mindblown>/api/version"`) and its Fleet tab shows which merges are not live yet. For mind.project.li: `https://mind.project.li/api/version`.

---

## Troubleshooting

**Server won't start: "Failed to initialize database"**
Check that PostgreSQL is running and `DATABASE_URL` is correct. Verify the database exists and the user has access.

**WebSocket connections fail behind proxy**
Make sure your reverse proxy is forwarding the `Upgrade` and `Connection` headers. See the nginx example above.

**JWT token expired**
The default expiration is 7 days. Adjust `JWT_EXPIRES_IN` if needed. Users need to log in again after expiration.

**Port 5433 already in use**
Docker Compose maps PostgreSQL to port 5433 to avoid conflicts with a local PostgreSQL on 5432. Either stop the conflicting service or change the port mapping in `docker-compose.yml`.
