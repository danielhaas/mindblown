import pg from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { DATABASE_URL } from './connection.js';

const { Pool } = pg;

/**
 * Ensure all tables exist by running a simple create-if-not-exists approach.
 * In production, use drizzle-kit push or migrate for proper migrations.
 * For dev, we create tables directly from the schema.
 */
export async function runMigrations(): Promise<void> {
  console.log('[db] Running migrations...');

  // Every DDL below takes ACCESS EXCLUSIVE. If anything else holds a lock
  // on the table when one fires — the nightly pg_dump, a psql someone left
  // open — the ALTER blocks and every query queues behind it, so the API
  // never finishes booting and systemd restart-loops. On mind.project.li
  // that takes the whole agent fleet down. A timeout turns that into a
  // loud, fast, retryable failure instead of a silent hang.
  //
  // A pool of its own, with the timeout applied at connect time. `SET
  // lock_timeout` would not do: it is session-scoped, and `db.execute()`
  // acquires a connection, runs, and releases it — the setting would bind
  // to whichever connection served that one statement and survive only by
  // the accident of LIFO reuse, degrading silently to "wait forever",
  // which is the exact failure it is here to prevent. Scoped to migrations
  // rather than set on the app pool, because a 3 s ceiling on every lock
  // wait is a different decision than this one.
  const migrationPool = new Pool({
    connectionString: DATABASE_URL,
    max: 1,
    options: '-c lock_timeout=3s',
  });
  const db = drizzle(migrationPool);
  try {
    await runDdl(db);
  } finally {
    await migrationPool.end();
  }
}

/** Anything that can run a raw statement — the node-postgres pool in
 *  production, an in-process PGlite in tests (src/test/pgliteDb.ts). */
export interface DdlExecutor {
  execute(query: SQL): Promise<unknown>;
}

export async function runDdl(db: DdlExecutor): Promise<void> {

  // Create tables using raw SQL (matching the Drizzle schema)
  // This is the pragmatic approach for a dev setup — drizzle-kit push
  // handles production migrations.

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      avatar_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS workspaces (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      owner_id UUID NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS maps (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL,
      description TEXT,
      root_node_id UUID,
      effort_unit TEXT NOT NULL DEFAULT 'days',
      status_workflow JSONB NOT NULL DEFAULT '[{"id":"todo","name":"Todo","category":"todo","color":"#9ca3af","position":0},{"id":"in_progress","name":"In Progress","category":"in_progress","color":"#3b82f6","position":1},{"id":"done","name":"Done","category":"done","color":"#22c55e","position":2}]',
      custom_field_defs JSONB NOT NULL DEFAULT '[]',
      default_layout TEXT NOT NULL DEFAULT 'tree_lr',
      health_threshold REAL NOT NULL DEFAULT 0.2,
      baselines JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_by UUID NOT NULL REFERENCES users(id),
      archived_at TIMESTAMPTZ
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS nodes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      parent_id UUID,
      children_order JSONB NOT NULL DEFAULT '[]',
      text TEXT NOT NULL,
      description JSONB,
      x REAL,
      y REAL,
      collapsed BOOLEAN NOT NULL DEFAULT false,
      effort_estimate REAL,
      percent_complete REAL,
      status TEXT,
      assignee_ids JSONB NOT NULL DEFAULT '[]',
      priority TEXT,
      due_date DATE,
      start_date DATE,
      tags JSONB NOT NULL DEFAULT '[]',
      custom_fields JSONB NOT NULL DEFAULT '{}',
      dependencies JSONB NOT NULL DEFAULT '[]',
      cycle_id UUID,
      external_links JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_by UUID NOT NULL REFERENCES users(id)
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS cycles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── Versions ──────────────────────────────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS versions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'planning',
      target_date DATE,
      sort_order REAL NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── Add version_id to cycles (sprints belong to a version) ────
  await db.execute(sql`
    ALTER TABLE cycles ADD COLUMN IF NOT EXISTS version_id UUID REFERENCES versions(id)
  `);

  // ── versions.updated_at (#331) ────────────────────────────────
  // Nullable on purpose: a null says "not touched since the audit trail
  // began", which is more honest than backfilling created_at.
  await db.execute(sql`
    ALTER TABLE versions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ
  `);

  // ── Add version_id to nodes ───────────────────────────────────
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS version_id UUID REFERENCES versions(id)
  `);

  // ── Scope versions and cycles to a map (not just a workspace) ──
  // Versions and sprints are per-map, matching the way nodes are
  // organized. Added 2026-04-22. Backfill logic:
  //   1. For versions with node refs: mode of nodes.map_id.
  //   2. Otherwise: oldest map in the same workspace.
  //   3. For cycles: inherit from version if set, else same fallback.
  // After backfill we null out cross-map node.version_id / cycle_id
  // refs so the new (nodes.map_id, version.map_id) invariant holds.
  await db.execute(sql`
    ALTER TABLE versions ADD COLUMN IF NOT EXISTS map_id UUID REFERENCES maps(id) ON DELETE CASCADE
  `);
  await db.execute(sql`
    ALTER TABLE cycles ADD COLUMN IF NOT EXISTS map_id UUID REFERENCES maps(id) ON DELETE CASCADE
  `);

  await db.execute(sql`
    UPDATE versions v
    SET map_id = sub.map_id
    FROM (
      SELECT DISTINCT ON (n.version_id) n.version_id, n.map_id, COUNT(*) OVER (PARTITION BY n.version_id, n.map_id) AS cnt
      FROM nodes n
      WHERE n.version_id IS NOT NULL
      ORDER BY n.version_id, cnt DESC, n.map_id
    ) sub
    WHERE v.id = sub.version_id AND v.map_id IS NULL
  `);

  await db.execute(sql`
    UPDATE versions v
    SET map_id = (
      SELECT m.id FROM maps m
      WHERE m.workspace_id = v.workspace_id
      ORDER BY m.created_at ASC
      LIMIT 1
    )
    WHERE v.map_id IS NULL
  `);

  await db.execute(sql`
    UPDATE cycles c
    SET map_id = v.map_id
    FROM versions v
    WHERE c.version_id = v.id AND c.map_id IS NULL
  `);

  await db.execute(sql`
    UPDATE cycles c
    SET map_id = sub.map_id
    FROM (
      SELECT DISTINCT ON (n.cycle_id) n.cycle_id, n.map_id, COUNT(*) OVER (PARTITION BY n.cycle_id, n.map_id) AS cnt
      FROM nodes n
      WHERE n.cycle_id IS NOT NULL
      ORDER BY n.cycle_id, cnt DESC, n.map_id
    ) sub
    WHERE c.id = sub.cycle_id AND c.map_id IS NULL
  `);

  await db.execute(sql`
    UPDATE cycles c
    SET map_id = (
      SELECT m.id FROM maps m
      WHERE m.workspace_id = c.workspace_id
      ORDER BY m.created_at ASC
      LIMIT 1
    )
    WHERE c.map_id IS NULL
  `);

  // Null out cross-map node refs so the invariant holds.
  await db.execute(sql`
    UPDATE nodes n
    SET version_id = NULL
    WHERE n.version_id IS NOT NULL
      AND (SELECT map_id FROM versions v WHERE v.id = n.version_id) <> n.map_id
  `);
  await db.execute(sql`
    UPDATE nodes n
    SET cycle_id = NULL
    WHERE n.cycle_id IS NOT NULL
      AND (SELECT map_id FROM cycles c WHERE c.id = n.cycle_id) <> n.map_id
  `);

  // Versions/cycles with no workspace maps at all stay NULL; leaving the
  // column nullable for that edge case (orphan workspace). In practice
  // every prod workspace has at least one map, so the guards here are belt-
  // and-braces — not a runtime hot path.
  await db.execute(sql`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM versions WHERE map_id IS NULL) THEN
        ALTER TABLE versions ALTER COLUMN map_id SET NOT NULL;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM cycles WHERE map_id IS NULL) THEN
        ALTER TABLE cycles ALTER COLUMN map_id SET NOT NULL;
      END IF;
    END $$
  `);

  // ── Add password_hash and public_token columns (idempotent) ────
  await db.execute(sql`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT
  `);

  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS public_token TEXT
  `);

  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS wip_limit REAL
  `);

  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS actual_effort REAL
  `);

  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS blocked_reason TEXT
  `);

  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS project_start_date DATE
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS hours_per_day REAL NOT NULL DEFAULT 8
  `);

  // ── Map Permissions ───────────────────────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS map_permissions (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      permission TEXT NOT NULL,
      PRIMARY KEY (map_id, user_id)
    )
  `);

  // ── Comments ──────────────────────────────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS comments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id),
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── Integrations ──────────────────────────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS integrations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspaces(id),
      provider TEXT NOT NULL,
      config JSONB NOT NULL DEFAULT '{}',
      enabled BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── GitHub App Installations ────────────────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS github_installations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      installation_id TEXT NOT NULL,
      account_login TEXT NOT NULL,
      account_type TEXT NOT NULL,
      account_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── User GitHub Identities (OAuth) ────────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS user_github_identities (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE UNIQUE,
      github_user_id TEXT NOT NULL,
      github_login TEXT NOT NULL,
      avatar_url TEXT,
      encrypted_access_token TEXT NOT NULL,
      encrypted_refresh_token TEXT,
      token_expires_at TIMESTAMPTZ,
      scopes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── Change Events (append-only mutation log) ───────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS change_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      node_id UUID,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL,
      field_name TEXT,
      old_value JSONB,
      new_value JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_change_events_map_created ON change_events(map_id, created_at DESC)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_change_events_node ON change_events(node_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_change_events_event_type ON change_events(event_type)`);

  // ── Add GitHub repo binding columns to maps ───────────────────
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS github_installation_id TEXT
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS github_repo_owner TEXT
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS github_repo_name TEXT
  `);

  // ── GitHub Repo Sync State ─────────────────────────────────────
  // Per-repo "last successful catch-up reconcile" timestamp. The
  // periodic catch-up uses this as the `since=` filter on GitHub's
  // issues API so we only refetch things that have changed since the
  // last clean sweep. Keyed by (owner, repo) — a single repo may be
  // shared across maps/workspaces, but we sync it once per cycle.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS github_repo_sync (
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      last_synced_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (owner, repo)
    )
  `);

  // ── Pending Invites ────────────────────────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS pending_invites (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      permission TEXT NOT NULL,
      invited_by UUID NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(map_id, email)
    )
  `);

  // Onboarding 1/6: the invite's role label (display only), who invited, the welcome's dismissal.
  await db.execute(sql`ALTER TABLE map_permissions ADD COLUMN IF NOT EXISTS role_label TEXT`);
  await db.execute(sql`ALTER TABLE map_permissions ADD COLUMN IF NOT EXISTS invited_by UUID REFERENCES users(id) ON DELETE SET NULL`);
  await db.execute(sql`ALTER TABLE map_permissions ADD COLUMN IF NOT EXISTS welcome_seen_at TIMESTAMPTZ`);
  await db.execute(sql`ALTER TABLE pending_invites ADD COLUMN IF NOT EXISTS role_label TEXT`);
  // My page 1/7: the idea-giver flag — the map opens on My page for them (a lens, not access).
  await db.execute(sql`ALTER TABLE map_permissions ADD COLUMN IF NOT EXISTS idea_giver BOOLEAN NOT NULL DEFAULT false`);
  // My page 3/7: the member the map's external documents came from (at most one per map).
  await db.execute(sql`ALTER TABLE map_permissions ADD COLUMN IF NOT EXISTS external_docs_source BOOLEAN NOT NULL DEFAULT false`);

  // Create indexes (idempotent)
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_nodes_map_id ON nodes(map_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_nodes_parent_id ON nodes(parent_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_integrations_workspace_id ON integrations(workspace_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_comments_node_id ON comments(node_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_map_permissions_map_id ON map_permissions(map_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_map_permissions_user_id ON map_permissions(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_versions_workspace_id ON versions(workspace_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_cycles_version_id ON cycles(version_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_nodes_version_id ON nodes(version_id)`);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_pending_invites_email ON pending_invites(email)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_pending_invites_map_id ON pending_invites(map_id)`);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_github_installations_user_id ON github_installations(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_github_installations_installation_id ON github_installations(installation_id)`);
  // One row per (user, installation): the status refresh upserts on it, and
  // two overlapping refreshes must not both insert. Drop old duplicates first.
  await db.execute(sql`
    DELETE FROM github_installations a USING github_installations b
    WHERE a.user_id = b.user_id AND a.installation_id = b.installation_id
      AND (a.updated_at, a.id) < (b.updated_at, b.id)
  `);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS uq_github_installations_user_installation ON github_installations(user_id, installation_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_user_github_identities_user_id ON user_github_identities(user_id)`);
  // #369: one identity per (user, forge kind). The original one-per-user
  // unique constraint gives way to a composite unique index.
  await db.execute(sql`ALTER TABLE user_github_identities ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'github'`);
  await db.execute(sql`ALTER TABLE user_github_identities DROP CONSTRAINT IF EXISTS user_github_identities_user_id_unique`);
  await db.execute(sql`ALTER TABLE user_github_identities DROP CONSTRAINT IF EXISTS user_github_identities_user_id_key`);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS uq_user_github_identities_user_kind ON user_github_identities(user_id, kind)`);

  // ── System settings (key/value store) ─────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── Admin flag on users ───────────────────────────────────────
  await db.execute(sql`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false
  `);

  // ── Token revocation on password change (#315) ─────────────────
  // JWTs are stateless; a JWT whose `iat` predates this is refused.
  await db.execute(sql`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ
  `);

  // First-run bootstrap: if no user is an admin yet, promote the
  // oldest-registered REAL user. We explicitly skip users in the seed
  // domain (@mindblown.dev) so the example workspace's demo account
  // doesn't accidentally become the admin on a fresh deploy.
  await db.execute(sql`
    UPDATE users SET is_admin = true
    WHERE id = (
      SELECT id FROM users
      WHERE email NOT LIKE '%@mindblown.dev'
      ORDER BY created_at ASC
      LIMIT 1
    )
    AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin = true)
  `);

  // ── Optimistic locking counter on nodes ───────────────────────
  // Bumps on every successful update. Clients pass their last-seen
  // value; server rejects mismatches with 409 so concurrent edits
  // don't silently clobber each other.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1
  `);

  // ── Node embeddings (semantic search) ─────────────────────────
  // Stored as jsonb float array — pgvector isn't available on the
  // prod Postgres image, so similarity is computed in JS. Fine for
  // the map sizes we're targeting (< 10k nodes). `embedding_text`
  // tracks the exact text the vector was computed from so we know
  // when to re-embed vs reuse.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS embedding JSONB
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS embedding_text TEXT
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS embedding_updated_at TIMESTAMPTZ
  `);

  // ── Release Snapshots (daily history for trend indicators) ────
  // Written by the hourly snapshot job (upserts today's row per
  // (map, version)) and on-demand via ?refresh=1 on the forecast
  // endpoint. Used by the Releases view to show "+5d this week"
  // trend deltas. version_id deliberately lacks a FK so deleted
  // versions leave their history behind as read-only audit trail.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS release_snapshots (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      version_id UUID NOT NULL,
      version_name TEXT NOT NULL,
      snapshot_date DATE NOT NULL,
      target_date DATE,
      planned_finish_date DATE,
      velocity_adjusted_finish_date DATE,
      remaining_effort REAL NOT NULL,
      total_effort REAL NOT NULL,
      leaves REAL NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (map_id, version_id, snapshot_date)
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_release_snapshots_map_date
    ON release_snapshots(map_id, snapshot_date DESC)
  `);

  // ── Auto-ingest of new GitHub issues into a map's "Inbox" node ──
  // Per-map opt-in flag + cached inbox node id. Default off so existing
  // maps don't repopulate "what shipped last month" on the next
  // catchup tick when this feature lands. The frontend defaults the
  // toggle to checked on first GitHub connect, so new connections
  // get auto-import naturally. No FK on the node id — when the user
  // deletes the inbox node, ensureInboxNode() lazy-recreates.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS auto_import_new_issues BOOLEAN NOT NULL DEFAULT false
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS github_inbox_node_id UUID
  `);

  // ── Parent-epic auto-progress flag on nodes (#57) ─────────────
  // Default 'off' so existing nodes keep manual progress; flip to
  // 'children' to opt into auto-rollup from GitHub child-PR patterns.
  // No backfill needed — the default covers every existing row.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS auto_progress TEXT NOT NULL DEFAULT 'off'
  `);

  // ── Parked branches (#655) ────────────────────────────────────
  // Default false: every existing node stays planned.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS parked BOOLEAN NOT NULL DEFAULT false
  `);

  // ── API Keys (per-user, GitHub-PAT style) ────────────────────
  // Plaintext format: `mb_<32-char base64url>`. We store only the scrypt
  // hash (salt+key, same format as the password_hash column) plus the
  // first 8 plaintext chars in `key_prefix` so the UI can show a
  // recognizable stub. revoked_at = NULL means active; expires_at = NULL
  // means never expires. last_used_at is updated best-effort on each
  // successful validation so users can audit dormant keys.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS api_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_api_keys_user_id_active
    ON api_keys(user_id) WHERE revoked_at IS NULL
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_api_keys_key_prefix
    ON api_keys(key_prefix)
  `);

  // ── AI Triage (#92, #93) ──────────────────────────────────────
  // Per-map opt-in flag + per-issue decision table. Default false so
  // existing maps keep their flat-under-inbox behavior when this column
  // lands. The decisions table is keyed on (map_id, external_id) so
  // re-triage upserts cleanly. `placed_node_id` is FK-less on purpose —
  // when the auto-created node is later deleted, the decision row stays
  // as audit trail (matches release_snapshots.version_id convention).
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS triage_enabled BOOLEAN NOT NULL DEFAULT false
  `);

  // Per-map AI policy (#375): which LLM a map's content may reach.
  // 'any' = server preference, 'local' = local backend only, 'none' = no AI.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS ai_policy TEXT NOT NULL DEFAULT 'any'
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS triage_decisions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      external_id TEXT NOT NULL,
      issue_title TEXT NOT NULL,
      issue_state TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      confidence INTEGER NOT NULL,
      placed_node_id UUID,
      decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_by TEXT NOT NULL,
      reviewed BOOLEAN NOT NULL DEFAULT false,
      reviewed_at TIMESTAMPTZ,
      reviewed_by UUID REFERENCES users(id),
      UNIQUE (map_id, external_id)
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS triage_decisions_map_unreviewed_idx
    ON triage_decisions(map_id) WHERE reviewed = false
  `);

  // ── suggested_parent_node_id (#TBD) ───────────────────────────
  // The LLM's most recent suggested parent for `place` decisions —
  // distinct from `placed_node_id` (which is set only when a node was
  // actually created). On low-confidence places the operator must
  // review; without this column the suggestion is only embedded in the
  // `reason` text and the Override modal opens with empty selection.
  // FK-less on purpose (mirrors placed_node_id) — when the suggested
  // node is later deleted, the row stays and the UI shows a "stale
  // suggestion" badge. Operator overrides do NOT update this column;
  // it always reflects the latest LLM suggestion so the audit history
  // can show "Claude suggested X, operator chose Y".
  await db.execute(sql`
    ALTER TABLE triage_decisions ADD COLUMN IF NOT EXISTS suggested_parent_node_id UUID
  `);

  // ── suggested_version_id (release-lane pick) ──────────────────
  // Sibling of suggested_parent_node_id: the LLM's latest lane
  // suggestion, persisted so deferred decisions don't lose it and the
  // operator-confirm paths can honor it instead of defaulting to the
  // active lane. Same FK-less convention.
  await db.execute(sql`
    ALTER TABLE triage_decisions ADD COLUMN IF NOT EXISTS suggested_version_id UUID
  `);
  // The issue author (#492): an operator placing the issue later stamps the
  // node's approval from it. Older rows stay NULL — placed, they wait.
  await db.execute(sql`
    ALTER TABLE triage_decisions ADD COLUMN IF NOT EXISTS issue_reporter JSONB
  `);

  // ── Triage cost opt (#142) — body-hash idempotency ────────────
  // SHA-256 of the canonical (title + body + sorted labels + state)
  // tuple used for the last successful auto-triage call. When a webhook
  // arrives whose hash matches this column, the LLM call is skipped
  // entirely. Existing rows keep `NULL` until their next auto-triage
  // populates the column (lazy migration — no backfill). Operator
  // reclassify accepts `force=true` to bypass the hash short-circuit.
  await db.execute(sql`
    ALTER TABLE triage_decisions ADD COLUMN IF NOT EXISTS last_input_hash TEXT
  `);

  // ── Phase 3 (#96) — opt-in GitHub label write-back per map ────
  // When true, finalized triage decisions write `triage:placed` /
  // `triage:skipped` labels back to the source GitHub issue. Default
  // false so existing maps don't suddenly mutate their bound repos.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS triage_label_writeback BOOLEAN NOT NULL DEFAULT false
  `);

  // ── Phase 3 (#96) — triage decision history (audit log) ───────
  // Append-only history of every mutation on a triage_decisions row.
  // ON DELETE CASCADE: when a decision row is removed (cascade from
  // map delete, manual cleanup), its history rides along.
  // changed_by is TEXT (not a users FK) so the 'auto' sentinel doesn't
  // need a synthetic user row, and so dropping an operator user
  // doesn't truncate their audit trail.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS triage_decision_history (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      decision_id UUID NOT NULL REFERENCES triage_decisions(id) ON DELETE CASCADE,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      changed_by TEXT NOT NULL,
      change_type TEXT NOT NULL,
      previous_decision TEXT,
      new_decision TEXT NOT NULL,
      previous_confidence INTEGER,
      new_confidence INTEGER,
      previous_parent_node_id UUID,
      new_parent_node_id UUID,
      reason TEXT
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS triage_decision_history_decision_idx
    ON triage_decision_history(decision_id)
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS triage_decision_history_changed_at_idx
    ON triage_decision_history(changed_at DESC)
  `);

  // ── Drop Milestone entity (collapsed into Version) ────────────
  // Historical: milestones were a first-class entity and nodes carried
  // both milestone_id and an is_milestone boolean checkpoint flag.
  // In practice teams used only versions, so the two concepts were
  // collapsed. These drops run every startup; once applied they're
  // no-ops.
  await db.execute(sql`DROP INDEX IF EXISTS idx_nodes_milestone_id`);
  await db.execute(sql`DROP INDEX IF EXISTS idx_milestones_workspace_id`);
  await db.execute(sql`DROP INDEX IF EXISTS idx_milestones_version_id`);
  await db.execute(sql`ALTER TABLE nodes DROP COLUMN IF EXISTS milestone_id`);
  await db.execute(sql`ALTER TABLE nodes DROP COLUMN IF EXISTS is_milestone`);
  await db.execute(sql`DROP TABLE IF EXISTS milestones CASCADE`);

  // ── Soft delete (#107) ────────────────────────────────────────
  // Non-null = in Trash. Partial index keeps the hot WHERE deleted_at
  // IS NULL path index-free (most rows) while making Trash queries
  // fast and small.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_nodes_deleted_at
    ON nodes(deleted_at) WHERE deleted_at IS NOT NULL
  `);

  // ── Gantt slice 1 (#109): priorityRank ──────────────────────────
  // Fractional ranking for drag-to-reorder within a sibling group.
  // REAL (float) for midpoint insertion. null = no explicit rank.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS priority_rank REAL
  `);
  // children_scheduling (#109) was DROPPED in v0.17.0 — the priority-
  // inheritance scheduler doesn't need a per-parent sequential/parallel
  // flag. Children are scheduled by global priority, with inheritance
  // ensuring blockers run before their dependents.
  await db.execute(sql`
    ALTER TABLE nodes DROP COLUMN IF EXISTS children_scheduling
  `);

  // ── Orchestration substrate (#111): work-queue + soft-conflict detection ──
  // claimed_by_session: session ID that has claimed this node for active work.
  //   null = unclaimed (available for dispatch). TEXT to accommodate arbitrary
  //   session-ID formats (UUID, human-readable handles, etc.).
  // claimed_at: ISO timestamp when the current claim was set. Used by the
  //   stale-claim sweeper to auto-release claims with no progress updates
  //   after N hours (default 4h, configurable per map via staleClaimHours).
  // scopes: JSONB text[] of free-form scope tags for conflict detection.
  //   Examples: 'apps/workflows', 'model:Mandate', 'migration:workflows'.
  //   Empty array = no declared scopes (no conflict-detection for this node).
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS claimed_by_session TEXT
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS scopes JSONB NOT NULL DEFAULT '[]'
  `);
  // Partial index on claimed_by_session: the stale-claim sweeper and
  // conflict_scan only care about claimed rows; the partial index keeps
  // those scans fast and bounded without touching the large unclaimed
  // majority.
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_nodes_claimed_by_session
    ON nodes(claimed_by_session) WHERE claimed_by_session IS NOT NULL
  `);

  // ── stale_claim_hours per map (#111) ────────────────────────────
  // Each map can configure how long a claim may sit idle before the
  // sweeper auto-clears it. Default 4 hours. Stored as a REAL (fractional
  // hours allowed) on the maps table so operators can fine-tune per
  // project without a global env-var.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS stale_claim_hours REAL NOT NULL DEFAULT 4
  `);

  // ── Scheduler view knob: workerCount (v0.17.1) ──────────────────
  // Per-map number of parallel work tracks. View-only projection knob —
  // the underlying priorities + estimates + deps are unchanged. Default
  // 1 = strict serial single-worker view.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS worker_count REAL NOT NULL DEFAULT 1
  `);

  // ── Forecast capacity knob: focusFactor ────────────────────────
  // Per-map fraction of calendar time reaching planned-ticket work (0.05–1.0).
  // Discounts the velocity-adjusted completion forecast. Default 1 = no
  // leakage, so existing maps forecast exactly as before until it is set.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS focus_factor REAL NOT NULL DEFAULT 1
  `);

  // ── One-shot data migrations ───────────────────────────────────
  // Tracks data flips that should run exactly once per database.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS data_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // (The 'flip_children_scheduling_default_v1' data migration from
  // v0.16.1 is a no-op now that the column has been dropped; the marker
  // row stays in data_migrations as historical record.)

  // ── nodes.completed_at (v0.17.6) ───────────────────────────────
  // Timestamp of when a node was marked done. Written by updateNode on
  // status→done category or percentComplete→100 transitions; cleared on
  // un-done. Used by the Gantt to position done bars at real close dates.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ
  `);

  // One-shot backfill: for every currently-done node without a
  // completedAt, derive a best-effort timestamp from history. Priority:
  //   1. Latest change_event where field_name in ('status','percentComplete')
  //   2. Fallback: the node's updated_at
  // Items completed before the change_events table started getting
  // populated (or by bulk imports that bypass updateNode) land at
  // updated_at — imperfect but past, which is the point.
  await db.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'backfill_completed_at_v1') THEN
        UPDATE nodes n
        SET completed_at = COALESCE(
          (
            SELECT MAX(ce.created_at) FROM change_events ce
            WHERE ce.node_id = n.id
              AND ce.event_type = 'node.field_changed'
              AND ce.field_name IN ('status', 'percentComplete')
          ),
          n.updated_at
        )
        WHERE n.percent_complete >= 100
          AND n.completed_at IS NULL
          AND n.deleted_at IS NULL;
        INSERT INTO data_migrations (id) VALUES ('backfill_completed_at_v1');
      END IF;
    END $$;
  `);

  // linked_pr: mirror of the GitHub PR state attached to this node's
  // linked issue (number, head/base branches, reviews, checks,
  // mergeable). Populated by PR webhook handlers so dispatch/review
  // automation can read PR state without polling the GH API.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS linked_pr JSONB
  `);

  // reported_by (#490): who asked for the node — a MindBlown user or the
  // forge issue author. Set once on insert. No backfill: the issue
  // author was never stored, so existing rows stay NULL (unknown).
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS reported_by JSONB
  `);

  // approval (#492): the approval stamp the pull queue gates on. The
  // one-shot backfill needs the trust policy logic, so it runs in TS after
  // the migrations (services/approvalBackfill.ts, data_migrations
  // 'backfill_node_approval_v1').
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS approval JSONB
  `);

  // ── Requirements register ──────────────────────────────────────
  // requirement_id: stable business requirement ID (e.g. 'MAN-01');
  // non-null marks the node as a requirement. requirement_priority:
  // MoSCoW 'must' | 'should' | 'could'. Per-map uniqueness of
  // requirement_id is enforced application-level in db/nodes.ts.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS requirement_id TEXT
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS requirement_priority TEXT
  `);
  // DB-level backstop for per-map requirement_id uniqueness. The
  // application-level precheck in db/nodes.ts gives friendly errors on
  // the sequential path, but concurrent creates (MCP pipelines tool
  // calls) can both pass the precheck — observed in verification. The
  // partial index closes that race; 23505 on this index is mapped back
  // to RequirementIdConflictError in db/nodes.ts.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS requirement_text TEXT
  `);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS nodes_map_requirement_id_unique
      ON nodes (map_id, requirement_id)
      WHERE requirement_id IS NOT NULL AND deleted_at IS NULL
  `);
  // verification_text: how to verify (markdown) rendered on
  // the review surface. verification_url: deep link (e.g. staging URL).
  // verification_video_url: short demo recording for reviewers who would
  // rather watch than read. All three business prose like requirement_text
  // — never GitHub-synced.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS verification_text TEXT
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS verification_url TEXT
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS verification_video_url TEXT
  `);
  // verification_video_poster_url: still frame the player shows before the
  // clip is started. Nullable with no backfill on purpose — the two rows
  // that carry a video today keep working without one (they just show the
  // recording's own first frame, which is what they do now).
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS verification_video_poster_url TEXT
  `);

  // attachments: files and links a person hung on the node. Deliberately
  // not external_links — the GitHub sync owns that column and rewrites it,
  // so a pasted URL there would be walked over by the next sync pass.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'
  `);

  // ── Requirement acceptances (sign-off) ──────────────────────────
  // Append-only sign-off history per requirement node per user.
  // Active acceptance = revoked_at IS NULL; the partial unique index
  // guarantees at most one active acceptance per (node, user) even
  // under concurrent accepts.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS requirement_acceptances (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id),
      accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      progress_at_acceptance REAL NOT NULL,
      node_revision_at_acceptance INTEGER NOT NULL,
      revoked_at TIMESTAMPTZ
    )
  `);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS requirement_acceptances_active_unique
      ON requirement_acceptances (node_id, user_id)
      WHERE revoked_at IS NULL
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS requirement_acceptances_map_idx
      ON requirement_acceptances (map_id)
  `);
  // decision: 'accepted' | 'rejected' — the verdict of the sign-off row.
  // Default 'accepted' keeps all pre-existing rows valid. comment: the
  // reviewer's reasoning; the route makes it mandatory for rejections.
  await db.execute(sql`
    ALTER TABLE requirement_acceptances
      ADD COLUMN IF NOT EXISTS decision TEXT NOT NULL DEFAULT 'accepted'
  `);
  await db.execute(sql`
    ALTER TABLE requirement_acceptances ADD COLUMN IF NOT EXISTS comment TEXT
  `);
  // gate: 'it' | 'business' — which question the verdict answers. Every
  // pre-split row was a business sign-off (that was the only kind), so the
  // DEFAULT backfills them correctly with no data migration.
  await db.execute(sql`
    ALTER TABLE requirement_acceptances
      ADD COLUMN IF NOT EXISTS gate TEXT NOT NULL DEFAULT 'business'
  `);
  // Widen the active-verdict invariant to (node, user, gate): one live
  // verdict per gate, so the same person can sign IT and Business
  // separately. Create the wider index BEFORE dropping the narrower one —
  // the other order leaves a window on every API restart where concurrent
  // accepts are unprotected. The old index is stricter, so both coexist
  // happily for the moment in between.
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS requirement_acceptances_active_gate_unique
      ON requirement_acceptances (node_id, user_id, gate)
      WHERE revoked_at IS NULL
  `);
  await db.execute(sql`
    DROP INDEX IF EXISTS requirement_acceptances_active_unique
  `);

  // ── Phase column (nodes.phase_id + maps.phases) ────────────────
  // maps.phases: PhaseDef[] jsonb — {id, name, position, color?,
  // targetDate?} (statusWorkflow idiom). nodes.phase_id: nullable TEXT
  // referencing a PhaseDef.id; stable ids make phase renames free.
  // Deliberately lightweight — a phase is a label with an order, not an
  // entity (unlike the April-removed Milestones).
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS phase_id TEXT
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS phases JSONB NOT NULL DEFAULT '[]'
  `);

  // ── Lint dismissals (plan-health panel) ────────────────────────
  // node_id NULL = rule muted map-wide. Non-FK node_id by convention
  // (see triage_decisions.placed_node_id) so node deletion leaves the
  // dismissal row inert rather than cascading.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS lint_dismissals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      node_id UUID,
      rule_id TEXT NOT NULL,
      dismissed_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS lint_dismissals_map_idx ON lint_dismissals (map_id)
  `);

  // ── Leidang fleet telemetry (cockpit Fleet card) ────────────────
  // fleet_status: last-known rollup per (map, host), overwritten on push.
  // fleet_ticks: orchestrator decisions, trimmed to a retention window on
  // insert. Both are snapshots MindBlown receives, never a register.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS fleet_status (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      host TEXT NOT NULL,
      generated_at TIMESTAMPTZ NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      payload JSONB NOT NULL,
      PRIMARY KEY (map_id, host)
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS fleet_ticks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      tick_at TIMESTAMPTZ NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      payload JSONB NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS fleet_ticks_map_received_idx ON fleet_ticks (map_id, received_at DESC)
  `);

  // ── Forecast scoreboard (ticket model + ship-date ground truth) ──
  // released_at is the empirical anchor: set when a version's status
  // transitions into 'released', it lets the scorecard grade every
  // historical snapshot's predictions against what actually happened.
  await db.execute(sql`
    ALTER TABLE versions ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ
  `);
  await db.execute(sql`
    ALTER TABLE release_snapshots ADD COLUMN IF NOT EXISTS ticket_model_finish_date DATE
  `);
  await db.execute(sql`
    ALTER TABLE release_snapshots ADD COLUMN IF NOT EXISTS remaining_tickets REAL
  `);

  // ── Pull queue: Leidang dispatch knobs ─────────────────────────
  // max_active_claims: fleet-wide claim cap for get_next_ticket; 0 = hold
  // (grants nothing) so existing maps stay closed until they opt in.
  // dispatch_gate: AND-filter (`version:<id>` / `type:bug`), empty = open.
  // dispatch_policy: ordered ranking keys, empty = default bugs,priority,age.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS max_active_claims INTEGER NOT NULL DEFAULT 0
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS dispatch_gate JSONB NOT NULL DEFAULT '[]'
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS dispatch_policy JSONB NOT NULL DEFAULT '[]'
  `);

  // ── Pull queue: profile routing table (#262) ───────────────────
  // profile_policy: {heavyMinHours?, lightMaxHours?}. NULL (the default)
  // keeps get_next_ticket profile-blind — existing maps, including the
  // live prod map, see zero behavior change until an operator sets it.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS profile_policy JSONB
  `);

  // ── Pull queue: persisted mix:bugs weave phase ─────────────────
  // dispatch_mix_acc: Bresenham accumulator (0–99) for the dispatchPolicy
  // `mix:bugs=<N>` entry, advanced only on an actual grant inside the
  // get_next_ticket transaction. Must persist across pulls: a per-call
  // accumulator restarts the pattern at slot 1 on every pull, and slot 1
  // is a non-bug for every N < 100. Internal state, not a knob — not
  // exposed via REST/MCP/UI and not audited. DEFAULT 0 = pattern start.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS dispatch_mix_acc INTEGER NOT NULL DEFAULT 0
  `);
  // Defense in depth (#354): both read paths already clamp, the database
  // now refuses anything outside the accumulator's range too. Postgres has
  // no ADD CONSTRAINT IF NOT EXISTS — guard on pg_constraint.
  await db.execute(sql`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'maps_dispatch_mix_acc_range') THEN
        ALTER TABLE maps ADD CONSTRAINT maps_dispatch_mix_acc_range CHECK (dispatch_mix_acc BETWEEN 0 AND 99);
      END IF;
    END $$
  `);

  // ── Asks inbox (the fleet's human questions, answered in the UI) ──
  // One row per collector item; the open set is replaced on every push,
  // answered rows survive until the collector stops sending them.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS asks (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      ask_id TEXT NOT NULL,
      payload JSONB NOT NULL,
      pushed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status TEXT NOT NULL DEFAULT 'open',
      answer JSONB,
      answered_by TEXT,
      answered_at TIMESTAMPTZ,
      writes JSONB NOT NULL DEFAULT '[]'::jsonb,
      worker_pending BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (map_id, ask_id)
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS asks_map_status_idx ON asks (map_id, status)
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS asks_pushes (
      map_id UUID PRIMARY KEY REFERENCES maps(id) ON DELETE CASCADE,
      pushed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      meta JSONB NOT NULL
    )
  `);

  // ── Per-map forge repo (#421) ──────────────────────────────────
  // A PAT/OAuth forge row is per workspace; until #421 every map of the
  // workspace inherited its repo. Now a map is bound only when its own
  // github_repo_owner/name name the row's repo. One-shot: give that
  // binding to the maps that really use the repo today — not archived,
  // not App-bound, no repo of their own yet, and holding at least one
  // live node linked to an issue of it. Newest enabled row per workspace,
  // the same row the resolver picks.
  await db.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'bind_maps_to_workspace_forge_repo_v1') THEN
        WITH rows AS (
          SELECT DISTINCT ON (workspace_id)
                 workspace_id, config->>'owner' AS owner, config->>'repo' AS repo
          FROM integrations
          WHERE enabled AND provider IN ('github', 'gitea')
            AND coalesce(config->>'owner', '') <> '' AND coalesce(config->>'repo', '') <> ''
          ORDER BY workspace_id, updated_at DESC NULLS LAST
        )
        UPDATE maps m
        SET github_repo_owner = r.owner, github_repo_name = r.repo
        FROM rows r
        WHERE m.workspace_id = r.workspace_id
          AND m.github_installation_id IS NULL
          AND m.github_repo_owner IS NULL
          AND m.archived_at IS NULL
          AND EXISTS (
            SELECT 1
            FROM nodes n,
                 jsonb_array_elements(CASE WHEN jsonb_typeof(n.external_links) = 'array' THEN n.external_links ELSE '[]'::jsonb END) l
            WHERE n.map_id = m.id AND n.deleted_at IS NULL
              AND split_part(l->>'externalId', '#', 1) = r.owner || '/' || r.repo
          );
        INSERT INTO data_migrations (id) VALUES ('bind_maps_to_workspace_forge_repo_v1');
      END IF;
    END $$;
  `);

  // ── Issue-link lookups (#310) ──────────────────────────────────
  // Webhooks and the catch-up find nodes by `external_links @> [{externalId}]`;
  // jsonb_path_ops answers containment and is small.
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS nodes_external_links_gin ON nodes USING gin (external_links jsonb_path_ops)
  `);

  // ── Document ownership (#292) ───────────────────────────────────
  // A document belongs to the map it was first attached on. Backfill from
  // existing attachments: earliest live node wins.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS media_owners (
      media_id TEXT PRIMARY KEY,
      map_id UUID NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`
    INSERT INTO media_owners (media_id, map_id)
    SELECT DISTINCT ON (m[1]) m[1], n.map_id
    FROM nodes n,
         jsonb_array_elements(CASE WHEN jsonb_typeof(n.attachments) = 'array' THEN n.attachments ELSE '[]'::jsonb END) a,
         regexp_matches(a->>'url', '/api/media/([0-9a-f]{40})/') m
    WHERE n.deleted_at IS NULL
    ORDER BY m[1], n.created_at
    ON CONFLICT (media_id) DO NOTHING
  `);

  // ── AI estimate drafts (#318) ───────────────────────────────────
  // nodes.estimate_source: 'ai' marks an estimate the draft job wrote;
  // maps.ai_estimate_drafts: the per-map switch (default on).
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS estimate_source TEXT
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS ai_estimate_drafts BOOLEAN NOT NULL DEFAULT TRUE
  `);

  // ── AI brief drafts (19.11.2026) ────────────────────────────────
  // nodes.description_source: 'ai' marks a brief the draft job wrote;
  // maps.ai_brief_drafts: the per-map switch (default on);
  // brief_drafts: one row per node the job tried, keyed by the title it
  // read — drafted, or the AI's question when it could not write one.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS description_source TEXT
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS ai_brief_drafts BOOLEAN NOT NULL DEFAULT TRUE
  `);

  // ── Idea outcome note (My page 2/7, 21.12.2026) ─────────────────
  // One line on how what was built differs from the idea, and why;
  // its source 'ai' = a draft a person has not approved yet.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS idea_outcome_note TEXT
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS idea_outcome_note_source TEXT
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS brief_drafts (
      node_id UUID PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      text_hash TEXT NOT NULL,
      outcome TEXT NOT NULL,
      question TEXT,
      provider TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── AI drafts of a review's sections (Delegate 3/3) ─────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS review_drafts (
      node_id UUID PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      text_hash TEXT NOT NULL,
      idea TEXT,
      built TEXT,
      tested TEXT,
      provider TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── AI drafts of a to-do's "Your step" / "Done means" (Questions 11) ──
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS step_drafts (
      node_id UUID PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      text_hash TEXT NOT NULL,
      status_only BOOLEAN NOT NULL DEFAULT FALSE,
      step TEXT,
      done_means TEXT,
      provider TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── Public holidays (#110) ──────────────────────────────────────
  // NULL jurisdiction + empty overrides = no working calendar, so every
  // existing map schedules exactly as before.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS holiday_jurisdiction TEXT
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS holiday_overrides JSONB NOT NULL DEFAULT '{"add":[],"remove":[]}'::jsonb
  `);

  // ── Deploy probe (merged, not live) ─────────────────────────────
  // URL returning the deployed commit, 'none', or NULL = not set yet.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS deploy_probe TEXT
  `);

  // ── Fleets (#477) ───────────────────────────────────────────────
  // A fleet is the capacity several maps share; a map connects to 0..1.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS fleets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      owner_id UUID NOT NULL REFERENCES users(id),
      max_active_claims INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS fleet_id UUID REFERENCES fleets(id) ON DELETE SET NULL
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS fleet_share REAL NOT NULL DEFAULT 1
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS maps_fleet_id_idx ON maps (fleet_id)
  `);
  // Fleet pull (#478): weighted round-robin credit per connected map.
  await db.execute(sql`
    ALTER TABLE fleets ADD COLUMN IF NOT EXISTS pull_deficits JSONB NOT NULL DEFAULT '{}'::jsonb
  `);
  // Auto-check: blocked tickets go to the fleet without a click. On by
  // default for a new fleet since 12.11.2026 (gamora-loke was created with it
  // off and an interrupted ticket sat blocked); existing rows keep their value,
  // so the column is added as false and only the default moves to true.
  await db.execute(sql`
    ALTER TABLE fleets ADD COLUMN IF NOT EXISTS auto_check_blockers BOOLEAN NOT NULL DEFAULT false
  `);
  await db.execute(sql`
    ALTER TABLE fleets ALTER COLUMN auto_check_blockers SET DEFAULT true
  `);
  // One-shot: every map a fleet already works on gets a fleet of its own —
  // a pull cap above hold, or any telemetry row. Named after the map, owned
  // by the oldest admin (the operator who runs the satellites — a map's
  // creator can be an automated account, which then couldn't hand the fleet
  // over without SQL), falling back to the map's creator on an instance with
  // no admin. The fleet cap starts at 0 = no fleet-wide limit (#478): the
  // map keeps its own cap, which the orchestrator rewrites every tick — a
  // copy on the fleet would go stale and, once the pull enforces the fleet
  // cap, block every raise. Afterwards each existing satellite has a fleet
  // and nothing behaves differently (one map per fleet). The CTE is
  // materialized once (volatile gen_random_uuid, referenced twice), so
  // insert and update see the same ids.
  await db.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'fleets_from_active_maps_v1') THEN
        WITH src AS (
          SELECT m.id AS map_id, gen_random_uuid() AS fleet_id, m.name, m.created_by, m.max_active_claims
          FROM maps m
          WHERE m.fleet_id IS NULL
            AND (m.max_active_claims > 0
                 OR EXISTS (SELECT 1 FROM fleet_status s WHERE s.map_id = m.id)
                 OR EXISTS (SELECT 1 FROM fleet_ticks t WHERE t.map_id = m.id))
        ), ins AS (
          INSERT INTO fleets (id, name, owner_id, max_active_claims)
          SELECT fleet_id, name,
                 COALESCE((SELECT u.id FROM users u WHERE u.is_admin ORDER BY u.created_at ASC LIMIT 1), created_by),
                 0
          FROM src
          RETURNING id
        )
        UPDATE maps SET fleet_id = src.fleet_id
        FROM src
        WHERE maps.id = src.map_id;
        INSERT INTO data_migrations (id) VALUES ('fleets_from_active_maps_v1');
      END IF;
    END $$;
  `);
  // One-shot (#478): instances that ran the backfill above before it
  // started at 0 hold a copy of the map's cap on each migrated fleet —
  // reset it to 0 (no fleet-wide limit). Migrated fleets are matched by the
  // backfill's own timestamp: its DO block is one statement, so NOW() — the
  // fleets' created_at and the marker's applied_at — is the same instant.
  // That holds even for a map renamed since. A fleet whose owner changed it
  // since (updated_at moved) keeps the cap they set.
  await db.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'migrated_fleet_caps_unlimited_v1') THEN
        UPDATE fleets f SET max_active_claims = 0
        WHERE f.max_active_claims <> 0
          AND f.updated_at = f.created_at
          AND f.created_at = (SELECT applied_at FROM data_migrations WHERE id = 'fleets_from_active_maps_v1');
        INSERT INTO data_migrations (id) VALUES ('migrated_fleet_caps_unlimited_v1');
      END IF;
    END $$;
  `);

  // ── Fleet telemetry keyed by fleet (#479) ─────────────────────
  // A host reports once for every project it serves, and one orchestrator
  // judges the whole fleet: fleet_status moves to (fleet_id, host),
  // fleet_ticks to fleet_id. map_id stays as "the map route it came in
  // through" (nullable, SET NULL). Existing rows move onto their map's
  // fleet (the backfill above gave every map with telemetry one); rows of
  // a map without a fleet are snapshots nothing can read any more — gone.
  // Two maps of one fleet reporting the same host keep the newest row.
  await db.execute(sql`ALTER TABLE fleet_status ADD COLUMN IF NOT EXISTS fleet_id UUID REFERENCES fleets(id) ON DELETE CASCADE`);
  await db.execute(sql`ALTER TABLE fleet_ticks ADD COLUMN IF NOT EXISTS fleet_id UUID REFERENCES fleets(id) ON DELETE CASCADE`);
  await db.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'fleet_telemetry_by_fleet_v1') THEN
        UPDATE fleet_status s SET fleet_id = m.fleet_id FROM maps m WHERE m.id = s.map_id AND s.fleet_id IS NULL;
        UPDATE fleet_ticks t SET fleet_id = m.fleet_id FROM maps m WHERE m.id = t.map_id AND t.fleet_id IS NULL;
        DELETE FROM fleet_status WHERE fleet_id IS NULL;
        DELETE FROM fleet_ticks WHERE fleet_id IS NULL;
        DELETE FROM fleet_status a USING fleet_status b
          WHERE a.fleet_id = b.fleet_id AND a.host = b.host
            AND (a.received_at < b.received_at OR (a.received_at = b.received_at AND a.map_id < b.map_id));
        ALTER TABLE fleet_status DROP CONSTRAINT IF EXISTS fleet_status_pkey;
        ALTER TABLE fleet_status ALTER COLUMN fleet_id SET NOT NULL, ALTER COLUMN map_id DROP NOT NULL;
        ALTER TABLE fleet_status ADD PRIMARY KEY (fleet_id, host);
        ALTER TABLE fleet_status DROP CONSTRAINT IF EXISTS fleet_status_map_id_fkey;
        ALTER TABLE fleet_status ADD CONSTRAINT fleet_status_map_id_fkey FOREIGN KEY (map_id) REFERENCES maps(id) ON DELETE SET NULL;
        ALTER TABLE fleet_ticks ALTER COLUMN fleet_id SET NOT NULL, ALTER COLUMN map_id DROP NOT NULL;
        ALTER TABLE fleet_ticks DROP CONSTRAINT IF EXISTS fleet_ticks_map_id_fkey;
        ALTER TABLE fleet_ticks ADD CONSTRAINT fleet_ticks_map_id_fkey FOREIGN KEY (map_id) REFERENCES maps(id) ON DELETE SET NULL;
        INSERT INTO data_migrations (id) VALUES ('fleet_telemetry_by_fleet_v1');
      END IF;
    END $$;
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS fleet_ticks_fleet_received_idx ON fleet_ticks (fleet_id, received_at DESC)
  `);

  // ── Asks keyed by fleet (#479) ────────────────────────────────
  // One orchestrator collects the questions of the whole fleet. asks and
  // asks_pushes gain fleet_id; map_id becomes nullable (a fleet-level ask
  // concerns no project). Uniqueness moves to (fleet, ask, map) with NULLS
  // NOT DISTINCT (PG 15): two projects' collectors may reuse an ask id.
  // Rows move onto their map's fleet; a map without a fleet has no reader
  // left for them — gone, like the telemetry above.
  await db.execute(sql`ALTER TABLE asks ADD COLUMN IF NOT EXISTS fleet_id UUID REFERENCES fleets(id) ON DELETE CASCADE`);
  await db.execute(sql`ALTER TABLE asks_pushes ADD COLUMN IF NOT EXISTS fleet_id UUID REFERENCES fleets(id) ON DELETE CASCADE`);
  await db.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'asks_by_fleet_v1') THEN
        UPDATE asks a SET fleet_id = m.fleet_id FROM maps m WHERE m.id = a.map_id AND a.fleet_id IS NULL;
        UPDATE asks_pushes p SET fleet_id = m.fleet_id FROM maps m WHERE m.id = p.map_id AND p.fleet_id IS NULL;
        DELETE FROM asks WHERE fleet_id IS NULL;
        DELETE FROM asks_pushes WHERE fleet_id IS NULL;
        ALTER TABLE asks DROP CONSTRAINT IF EXISTS asks_pkey;
        ALTER TABLE asks ALTER COLUMN fleet_id SET NOT NULL, ALTER COLUMN map_id DROP NOT NULL;
        ALTER TABLE asks ADD CONSTRAINT asks_fleet_ask_map_uq UNIQUE NULLS NOT DISTINCT (fleet_id, ask_id, map_id);
        ALTER TABLE asks_pushes DROP CONSTRAINT IF EXISTS asks_pushes_pkey;
        ALTER TABLE asks_pushes ALTER COLUMN fleet_id SET NOT NULL, ALTER COLUMN map_id DROP NOT NULL;
        ALTER TABLE asks_pushes ADD CONSTRAINT asks_pushes_fleet_map_uq UNIQUE NULLS NOT DISTINCT (fleet_id, map_id);
        INSERT INTO data_migrations (id) VALUES ('asks_by_fleet_v1');
      END IF;
    END $$;
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS asks_fleet_status_idx ON asks (fleet_id, status)`);

  // ── Fleet service users (#481) ────────────────────────────────
  // Each fleet gets its own identity: a users row of kind 'fleet' (no
  // password — it can't sign in), reached only through API keys its
  // owner issues. Its grants follow the fleet's connections: edit on each
  // connected map, never admin, nothing elsewhere (db/maps.ts keeps that
  // in step on connect / disconnect / move).
  // One-shot backfill for the fleets that exist: a fresh user each, with
  // edit on its connected maps. The shared fleet@ user and its own grants
  // are left alone (Dan's call, 19.10.2026) — its keys keep working, and
  // clients move to per-fleet keys at their own pace.
  await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'person'`);
  // One person, one answerer: the name a user's asks are filed under (core answererName).
  await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS answerer_name TEXT`);
  await db.execute(sql`ALTER TABLE fleets ADD COLUMN IF NOT EXISTS service_user_id UUID REFERENCES users(id) ON DELETE SET NULL`);
  await db.execute(sql`
    DO $$
    DECLARE f RECORD; uid UUID;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'fleet_service_users_v1') THEN
        FOR f IN SELECT id, name FROM fleets WHERE service_user_id IS NULL LOOP
          INSERT INTO users (email, name, kind) VALUES ('fleet-' || f.id || '@fleets.invalid', 'Fleet: ' || f.name, 'fleet') RETURNING id INTO uid;
          UPDATE fleets SET service_user_id = uid WHERE id = f.id;
          INSERT INTO map_permissions (map_id, user_id, permission)
            SELECT m.id, uid, 'edit' FROM maps m WHERE m.fleet_id = f.id
            ON CONFLICT DO NOTHING;
        END LOOP;
        INSERT INTO data_migrations (id) VALUES ('fleet_service_users_v1');
      END IF;
    END $$;
  `);

  // ── Fleet pairings (#506) ──────────────────────────────────────
  // A machine pairs itself with a short code its owner confirms; see
  // services/fleetPairing.ts. Hashes only; rows are short-lived.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS fleet_pairings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      code_hash TEXT NOT NULL UNIQUE,
      secret_hash TEXT NOT NULL,
      hostname TEXT NOT NULL,
      agent TEXT,
      model TEXT,
      slots INTEGER NOT NULL DEFAULT 1,
      expires_at TIMESTAMPTZ NOT NULL,
      confirmed_at TIMESTAMPTZ,
      confirmed_by UUID REFERENCES users(id) ON DELETE CASCADE,
      fleet_id UUID REFERENCES fleets(id) ON DELETE CASCADE,
      replace_keys BOOLEAN NOT NULL DEFAULT FALSE,
      collected_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── nodes.started_at ───────────────────────────────────────────
  // When work on a node started — stamped by updateNode on the first move
  // into an 'in_progress' category or percentComplete > 0. Kanban shows it
  // on In-Progress cards.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ
  `);
  // One-shot backfill for nodes in flight right now: the first status /
  // percentComplete change on record, else the claim time, else updated_at.
  // Imprecise for a node that went back and forth, but in the past — so an
  // open card doesn't read "started just now" on deploy day.
  await db.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'backfill_started_at_v1') THEN
        UPDATE nodes n
        SET started_at = COALESCE(
          (
            SELECT MIN(ce.created_at) FROM change_events ce
            WHERE ce.node_id = n.id
              AND ce.event_type = 'node.field_changed'
              AND ce.field_name IN ('status', 'percentComplete')
          ),
          n.claimed_at,
          n.updated_at
        )
        FROM maps m
        WHERE m.id = n.map_id
          AND n.started_at IS NULL
          AND n.deleted_at IS NULL
          AND (
            (n.percent_complete > 0 AND n.percent_complete < 100)
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(m.status_workflow) = 'array' THEN m.status_workflow ELSE '[]'::jsonb END
              ) s
              WHERE s->>'category' = 'in_progress'
                AND (s->>'id' = n.status OR lower(s->>'name') = lower(n.status))
            )
          );
        INSERT INTO data_migrations (id) VALUES ('backfill_started_at_v1');
      END IF;
    END $$;
  `);

  // ── Repo credential handouts (#507) ────────────────────────────
  // Every time a fleet key fetched a project's repo credentials — which
  // fleet, which map, which repo, when. No token. Kept 30 days.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS fleet_repo_handouts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      repo TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS fleet_repo_handouts_fleet_idx ON fleet_repo_handouts (fleet_id, created_at DESC)
  `);

  // ── Trust policy (#491) ─────────────────────────────────────────
  // NULL = the map runs on the defaults (creator + binding login trusted,
  // approval + pr-only for everyone else), computed on read.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS trust_policy JSONB
  `);

  // ── nodes.expected_done_at ─────────────────────────────────────
  // The worker's own ETA (set_progress etaMinutes / update_node
  // expectedDoneAt). Kanban shows it on In-Progress cards.
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS expected_done_at TIMESTAMPTZ
  `);

  // ── nodes lead time (#654) ─────────────────────────────────────
  // A wait on someone outside the team: lead_time (map effort unit),
  // requested_at (when we asked) and waiting_on (who).
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS lead_time REAL
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS requested_at DATE
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS waiting_on TEXT
  `);

  // ── maps.setup_completed_at (guided onboarding) ─────────────────
  // NULL = a new project still showing its setup checklist. Every map from
  // before the checklist counts as set up, once.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS setup_completed_at TIMESTAMPTZ
  `);
  await db.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM data_migrations WHERE id = 'backfill_setup_completed_at_v1') THEN
        UPDATE maps SET setup_completed_at = NOW() WHERE setup_completed_at IS NULL;
        INSERT INTO data_migrations (id) VALUES ('backfill_setup_completed_at_v1');
      END IF;
    END $$;
  `);

  // ── maps.fleet_can_edit_ci ──────────────────────────────────────
  // The fleet's repo token may change CI workflows. Off for every existing
  // map; the setup wizard turns it on for a repo it creates.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS fleet_can_edit_ci BOOLEAN NOT NULL DEFAULT FALSE
  `);

  // ── Approval pushes (#493) ──────────────────────────────────────
  // Per-map last push and per-node 24 h reminder, so a restart does not
  // re-send (services/approvalNotifications.ts).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS approval_notifications (
      map_id UUID PRIMARY KEY REFERENCES maps(id) ON DELETE CASCADE,
      last_pushed_at TIMESTAMPTZ NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS approval_reminders (
      node_id UUID PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      reminded_at TIMESTAMPTZ NOT NULL
    )
  `);

  // ── AI read of proposed tickets ─────────────────────────────────
  // The verdict on the text with this hash (services/approvalReview.ts).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS approval_reviews (
      node_id UUID PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      text_hash TEXT NOT NULL,
      verdict TEXT NOT NULL,
      reason TEXT NOT NULL,
      questions JSONB NOT NULL,
      provider TEXT NOT NULL,
      reviewed_at TIMESTAMPTZ NOT NULL
    )
  `);
  // Ask the reporter: when the questions went on the issue.
  await db.execute(sql`ALTER TABLE approval_reviews ADD COLUMN IF NOT EXISTS asked_at TIMESTAMPTZ`);
  // The questions as posted; the worker gets these, not the AI's draft.
  await db.execute(sql`ALTER TABLE approval_reviews ADD COLUMN IF NOT EXISTS asked_questions JSONB`);
  // #844: the other tickets of the map the read also saw.
  await db.execute(sql`ALTER TABLE approval_reviews ADD COLUMN IF NOT EXISTS linked_refs JSONB`);
  await db.execute(sql`ALTER TABLE approval_reviews ADD COLUMN IF NOT EXISTS asked_text_hash TEXT`);
  // #844: a trusted person's note for the read.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS approval_ai_notes (
      node_id UUID PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      note TEXT NOT NULL,
      set_by UUID REFERENCES users(id) ON DELETE SET NULL,
      set_at TIMESTAMPTZ NOT NULL
    )
  `);

  // ── The reporter's check ────────────────────────────────────────
  // An outside reporter checks the deployed fix before the issue closes
  // (services/reporterCheck.ts).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS reporter_checks (
      node_id UUID PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      issue_ref TEXT NOT NULL,
      issue_url TEXT NOT NULL,
      reporter TEXT NOT NULL,
      state TEXT NOT NULL,
      outcome TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      asked_at TIMESTAMPTZ,
      reminded_at TIMESTAMPTZ,
      reply_at TIMESTAMPTZ,
      reply_url TEXT,
      reply_excerpt TEXT,
      done_at TIMESTAMPTZ,
      merge_sha TEXT
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS reporter_checks_open_idx ON reporter_checks (map_id) WHERE state <> 'done'`);

  // ── Daily mail with open questions (#597) ───────────────────────
  // The day of a person's last digest round, and their opt-out
  // (services/digestMail.ts). No row = mail on, never sent.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS digest_mails (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      last_sent_on DATE,
      enabled BOOLEAN NOT NULL DEFAULT TRUE
    )
  `);
  // Failed sends on `failed_on` (#602): a failed mail is retried on the
  // next tick, up to a cap per day.
  await db.execute(sql`ALTER TABLE digest_mails ADD COLUMN IF NOT EXISTS failed_on DATE`);
  await db.execute(sql`ALTER TABLE digest_mails ADD COLUMN IF NOT EXISTS failures INTEGER NOT NULL DEFAULT 0`);

  // ── Outgoing webhooks ───────────────────────────────────────────
  // A URL subscribed to one map's events (map_id) or a whole workspace's
  // (map_id NULL), HMAC-signed with `secret` (services/webhooks.ts).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS webhook_subscriptions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      map_id UUID REFERENCES maps(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events JSONB NOT NULL DEFAULT '[]'::jsonb,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      description TEXT,
      created_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_delivery_at TIMESTAMPTZ,
      last_status INTEGER,
      last_error TEXT
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS webhook_subscriptions_scope_idx ON webhook_subscriptions (workspace_id, map_id)
  `);
  // The dedupe ledger (same event + map + key at most once per 24 h unless
  // reset) and the hourly sent/suppressed counts per map and event.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS webhook_sent (
      event TEXT NOT NULL,
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      dedupe_key TEXT NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (event, map_id, dedupe_key)
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS webhook_event_stats (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      event TEXT NOT NULL,
      hour TIMESTAMPTZ NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0,
      suppressed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (map_id, event, hour)
    )
  `);

  // ── Wiki publish (#637) ─────────────────────────────────────────
  // The wiki document each map's timeline goes to, so a second publish
  // updates it instead of creating another (services/wikiPublish.ts).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS map_wiki_documents (
      map_id UUID PRIMARY KEY REFERENCES maps(id) ON DELETE CASCADE,
      provider TEXT NOT NULL DEFAULT 'outline',
      document_id TEXT NOT NULL,
      document_url TEXT NOT NULL,
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      published_by UUID REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  // ── Notes to the agent (claude-fleet#92) ───────────────────────
  // kind: 'comment' | 'fleet-note' — a fleet note is a person's note to the
  // agent running the ticket; the worker polls them (kind + since) and marks
  // each one delivered_at once it handed it over. The default keeps every
  // existing comment a plain comment.
  await db.execute(sql`
    ALTER TABLE comments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'comment'
  `);
  await db.execute(sql`
    ALTER TABLE comments ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ
  `);
  // A note to the agent holds the ticket's PR from a person's merge until the
  // fleet's new commit (core noteHold.ts). withdrawn_at/by: a person with
  // edit withdrew it (the hold ends, the agent does not get it).
  // missed_by_pr: the PR merged while no worker had picked it up — its
  // author is asked whether it still needs a follow-up.
  await db.execute(sql`
    ALTER TABLE comments ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ
  `);
  await db.execute(sql`
    ALTER TABLE comments ADD COLUMN IF NOT EXISTS withdrawn_by UUID REFERENCES users(id) ON DELETE SET NULL
  `);
  await db.execute(sql`
    ALTER TABLE comments ADD COLUMN IF NOT EXISTS missed_by_pr INTEGER
  `);
  // stuck_on_pr: the fleet picked the note up and pushed nothing for 6 h
  // while it held the PR — its author is asked to withdraw it or send
  // another (services/stuckNotes.ts).
  await db.execute(sql`
    ALTER TABLE comments ADD COLUMN IF NOT EXISTS stuck_on_pr INTEGER
  `);

  // ── Blocker kinds (every blocker reaches a person) ─────────────
  // blocked_at: when the reason was set (an unkinded blocker is classified
  // an hour later); blocker_info: its kind — question / external, null =
  // unkinded. Blockers from before stay without a clock: the hourly run
  // leaves them to the one-time scripts/classify-blockers.ts (dry run first).
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ
  `);
  await db.execute(sql`
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS blocker_info JSONB
  `);

  // ── Daily self-check (lint/daily.ts) ──────────────────────────
  // maps.lint_auto_fix: rule id → false switches a rule's auto-fix off.
  // lint_runs: one row per map and local day — what the run fixed, asked
  // and counted; its asks are the lint-<rule>-<node> rows on the
  // Questions card until the next run replaces them.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS lint_auto_fix JSONB NOT NULL DEFAULT '{}'::jsonb
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS lint_runs (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      day TEXT NOT NULL,
      ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      fixed JSONB NOT NULL DEFAULT '[]'::jsonb,
      asked JSONB NOT NULL DEFAULT '[]'::jsonb,
      digest JSONB NOT NULL DEFAULT '{}'::jsonb,
      error TEXT,
      PRIMARY KEY (map_id, day)
    )
  `);
  // ── Doc-drift sweep (services/docDrift.ts) ─────────────────────
  // maps.doc_drift_sweep: the per-map opt-in (default off);
  // doc_drift_runs: one row per run — the docs checked and what came of each.
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS doc_drift_sweep BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS doc_drift_runs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      trigger TEXT NOT NULL,
      provider TEXT,
      docs_total INTEGER NOT NULL DEFAULT 0,
      docs JSONB NOT NULL DEFAULT '[]'::jsonb,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      error TEXT
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS doc_drift_runs_map_idx ON doc_drift_runs (map_id, ran_at)
  `);
  // Showcase 14: the run checks the published showcase too — its sections and what came of each.
  await db.execute(sql`
    ALTER TABLE doc_drift_runs ADD COLUMN IF NOT EXISTS showcase JSONB NOT NULL DEFAULT '[]'::jsonb
  `);
  // ── Docs written from questions (Showcase 15) ──────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS doc_changes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      asked_by UUID REFERENCES users(id) ON DELETE SET NULL,
      topic TEXT NOT NULL,
      path TEXT NOT NULL,
      heading TEXT NOT NULL,
      created BOOLEAN NOT NULL DEFAULT FALSE,
      section TEXT NOT NULL,
      sources JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL,
      "check" JSONB,
      reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
      pr_number INTEGER,
      pr_url TEXT,
      branch TEXT,
      head_sha TEXT,
      merge_commit TEXT,
      revert_pr_number INTEGER,
      revert_pr_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      merged_at TIMESTAMPTZ
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS doc_changes_map_idx ON doc_changes (map_id, created_at)`);
  // ── Fill the docs (Showcase 16) ────────────────────────────────
  // maps.docs_fill: the maps that exist get FALSE (added with that default),
  // maps created from now on TRUE (the default set after). doc_changes.source:
  // 'ask' (Showcase 15) or 'fill' (a page of the fleet's docs fill).
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS docs_fill BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`ALTER TABLE maps ALTER COLUMN docs_fill SET DEFAULT TRUE`);
  await db.execute(sql`ALTER TABLE doc_changes ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'ask'`);
  // ── Personal leave (#664) ──────────────────────────────────────
  // user_leave: a person's days off; maps.workers: who does the map's
  // work, one user id per worker track. Empty = nobody's leave applies,
  // so every existing map schedules exactly as before.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS user_leave (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS user_leave_user_idx ON user_leave (user_id, start_date)
  `);
  await db.execute(sql`
    ALTER TABLE maps ADD COLUMN IF NOT EXISTS workers JSONB NOT NULL DEFAULT '[]'::jsonb
  `);
  // ── Slack DMs (#690) ───────────────────────────────────────────
  // slack_links: a person's verified Slack account; slack_messages: the
  // DM per waiting item, edited once it stops waiting (services/slack.ts).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS slack_links (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      slack_user_id TEXT NOT NULL,
      verified_at TIMESTAMPTZ,
      code_hash TEXT,
      code_expires_at TIMESTAMPTZ,
      code_attempts INTEGER NOT NULL DEFAULT 0,
      muted_map_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      seeded_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // One Slack account, one person — a Slack click (#691) must name exactly one user.
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS slack_links_verified_slack_user_idx
      ON slack_links (slack_user_id) WHERE verified_at IS NOT NULL
  `);
  // Codes sent, kept a day: the throttle on starting a link (unlinking keeps it).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS slack_link_starts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      slack_user_id TEXT NOT NULL,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS slack_link_starts_user_idx ON slack_link_starts (user_id, at)
  `);
  // The daily digest as one DM (#712): the opt-in, and the day of the last
  // round + failures today — the same once-a-day bookkeeping as digest_mails.
  await db.execute(sql`ALTER TABLE slack_links ADD COLUMN IF NOT EXISTS digest BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`ALTER TABLE slack_links ADD COLUMN IF NOT EXISTS digest_sent_on DATE`);
  await db.execute(sql`ALTER TABLE slack_links ADD COLUMN IF NOT EXISTS digest_failed_on DATE`);
  await db.execute(sql`ALTER TABLE slack_links ADD COLUMN IF NOT EXISTS digest_failures INTEGER NOT NULL DEFAULT 0`);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS slack_link_starts_slack_user_idx ON slack_link_starts (slack_user_id, at)
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS slack_messages (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_key TEXT NOT NULL,
      channel TEXT,
      ts TEXT,
      summary TEXT NOT NULL,
      posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolved_at TIMESTAMPTZ,
      PRIMARY KEY (user_id, item_key)
    )
  `);

  // A question posted to a Slack channel target (#692), edited once answered.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS slack_channel_posts (
      subscription_id UUID NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
      item_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      ts TEXT NOT NULL,
      summary TEXT NOT NULL,
      posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolved_at TIMESTAMPTZ,
      PRIMARY KEY (subscription_id, item_key)
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS slack_channel_posts_key_idx ON slack_channel_posts (item_key)`);

  // One thread per ticket in a Slack channel: the toggle (existing connections keep top-level posts) and the threads.
  await db.execute(sql`ALTER TABLE webhook_subscriptions ADD COLUMN IF NOT EXISTS group_by_ticket BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS slack_ticket_threads (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      subscription_id UUID NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL,
      node_text TEXT NOT NULL,
      channel TEXT NOT NULL,
      parent_ts TEXT,
      state_line TEXT NOT NULL,
      opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_post_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at TIMESTAMPTZ
    )
  `);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS slack_ticket_threads_open_idx ON slack_ticket_threads (subscription_id, node_id) WHERE closed_at IS NULL
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS slack_ticket_threads_parent_idx ON slack_ticket_threads (channel, parent_ts)`);
  // A posted parent whose parent_ts write failed: kept on the claim, so any process (also after a restart) takes it up.
  await db.execute(sql`ALTER TABLE slack_ticket_threads ADD COLUMN IF NOT EXISTS pending_parent_ts TEXT`);

  // A conversation with the bot in Slack (#707): a channel thread or the DM, its turns for the chat.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS slack_threads (
      channel TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      map_id UUID REFERENCES maps(id) ON DELETE CASCADE,
      messages JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (channel, thread_key)
    )
  `);

  // Setup suggestions (#723): per person, map and suggestion — the last
  // sweep's finding, when first shown, Not now (until) and Never.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS setup_suggestions (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      suggestion_key TEXT NOT NULL,
      suggestion JSONB NOT NULL,
      holds BOOLEAN NOT NULL DEFAULT TRUE,
      detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      shown_at TIMESTAMPTZ,
      not_now_until TIMESTAMPTZ,
      never BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (user_id, map_id, suggestion_key)
    )
  `);
  // The last forecast read of a map (#723): the estimate-drafts suggestion's "somebody relies on it".
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS forecast_reads (
      map_id UUID PRIMARY KEY REFERENCES maps(id) ON DELETE CASCADE,
      read_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // A fleet with workers on several hosts has one collector per host, each
  // pushing only its own questions: a push replaces only the rows it pushed.
  await db.execute(sql`ALTER TABLE asks ADD COLUMN IF NOT EXISTS pushed_by TEXT`);

  // ── Merge risk levels (#740) ─────────────────────────────────────
  // maps.merge_risk: NULL = defaults (only high waits). merge_reviews: one
  // row per review of a PR head, the newest per head counts.
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS merge_risk JSONB`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS merge_reviews (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      floor_tier TEXT NOT NULL,
      reviewer_tier TEXT NOT NULL,
      tier TEXT NOT NULL,
      reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
      summary TEXT,
      decision TEXT NOT NULL,
      reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS merge_reviews_node_idx ON merge_reviews (node_id, created_at)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS merge_reviews_map_idx ON merge_reviews (map_id, created_at)`);

  // ── Showcase: a map's guided read-through (core showcase.ts) ────
  // At most one per map; chapters, dives per chapter, reader suggestions.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS showcases (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL UNIQUE REFERENCES maps(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'draft',
      audiences JSONB NOT NULL DEFAULT '[]'::jsonb,
      source_commit TEXT,
      published_by UUID REFERENCES users(id) ON DELETE SET NULL,
      published_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS showcase_chapters (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      showcase_id UUID NOT NULL REFERENCES showcases(id) ON DELETE CASCADE,
      position INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      reading_minutes REAL NOT NULL DEFAULT 0,
      body TEXT NOT NULL DEFAULT '',
      example TEXT,
      sources JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS showcase_chapters_showcase_idx ON showcase_chapters (showcase_id, position)`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS showcase_dives (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      chapter_id UUID NOT NULL REFERENCES showcase_chapters(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      sources JSONB NOT NULL DEFAULT '[]'::jsonb,
      state TEXT NOT NULL DEFAULT 'private',
      created_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS showcase_dives_chapter_idx ON showcase_dives (chapter_id)`);
  // Showcase 9/12: how often readers opened a dive, so the owner can promote popular private ones.
  await db.execute(sql`ALTER TABLE showcase_dives ADD COLUMN IF NOT EXISTS opens INTEGER NOT NULL DEFAULT 0`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS showcase_suggestions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      showcase_id UUID NOT NULL REFERENCES showcases(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      chapter_id UUID REFERENCES showcase_chapters(id) ON DELETE CASCADE,
      paragraph INTEGER,
      dive_id UUID REFERENCES showcase_dives(id) ON DELETE CASCADE,
      text TEXT,
      suggested_by UUID REFERENCES users(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
      decided_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS showcase_suggestions_showcase_idx ON showcase_suggestions (showcase_id, status)`);
  // A draft's open questions (core showcaseDraft.ts) — asks to the map owner.
  await db.execute(sql`ALTER TABLE showcases ADD COLUMN IF NOT EXISTS open_questions JSONB NOT NULL DEFAULT '[]'::jsonb`);
  // Showcase 10/12: freshness — each section's confirmed commit and its "may be out of date" flag; the last merge compared.
  await db.execute(sql`ALTER TABLE showcases ADD COLUMN IF NOT EXISTS freshness_checked_at TIMESTAMPTZ`);
  await db.execute(sql`ALTER TABLE showcases ADD COLUMN IF NOT EXISTS freshness_merge TEXT`);
  await db.execute(sql`ALTER TABLE showcase_chapters ADD COLUMN IF NOT EXISTS source_commit TEXT`);
  await db.execute(sql`ALTER TABLE showcase_chapters ADD COLUMN IF NOT EXISTS stale JSONB`);
  await db.execute(sql`ALTER TABLE showcase_dives ADD COLUMN IF NOT EXISTS source_commit TEXT`);
  await db.execute(sql`ALTER TABLE showcase_dives ADD COLUMN IF NOT EXISTS stale JSONB`);
  // Showcase 13: the quick version, written from the README, docs and map — the fleet's draft replaces it.
  await db.execute(sql`ALTER TABLE showcases ADD COLUMN IF NOT EXISTS quick BOOLEAN NOT NULL DEFAULT false`);
  // Dive in (Showcase 7/12): a chapter's suggested topics nobody wrote yet, and a reader's reused copy.
  await db.execute(sql`ALTER TABLE showcase_chapters ADD COLUMN IF NOT EXISTS dive_topics JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await db.execute(sql`ALTER TABLE showcase_dives ADD COLUMN IF NOT EXISTS reused_from UUID REFERENCES showcase_dives(id) ON DELETE SET NULL`);
  // "This is wrong" → a change ticket on a paragraph or a dive (Showcase 8/12).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS showcase_change_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      showcase_id UUID NOT NULL REFERENCES showcases(id) ON DELETE CASCADE,
      chapter_id UUID NOT NULL REFERENCES showcase_chapters(id) ON DELETE CASCADE,
      paragraph INTEGER,
      dive_id UUID REFERENCES showcase_dives(id) ON DELETE CASCADE,
      node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
      done_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS showcase_change_requests_showcase_idx ON showcase_change_requests (showcase_id)`);
  // Proposals (Contributions 1/5): a proposal's extra data beside its node, and its +1s.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS node_proposals (
      node_id UUID PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      anchor JSONB,
      decline_reason TEXT,
      merged_into UUID REFERENCES nodes(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS node_proposals_map_idx ON node_proposals (map_id)`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS proposal_supporters (
      node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (node_id, user_id)
    )
  `);

  // Contributions 5/5: closing the loop — the decision and the ship each told once; the crediting wiki change.
  await db.execute(sql`ALTER TABLE node_proposals ADD COLUMN IF NOT EXISTS decision_notified_at TIMESTAMPTZ`);
  await db.execute(sql`ALTER TABLE node_proposals ADD COLUMN IF NOT EXISTS shipped_at TIMESTAMPTZ`);
  await db.execute(sql`ALTER TABLE node_proposals ADD COLUMN IF NOT EXISTS ship_doc_change_id UUID REFERENCES doc_changes(id) ON DELETE SET NULL`);
  // Contributor follow-through: the decider's optional note on a merge (what became of the part that did not fit).
  await db.execute(sql`ALTER TABLE node_proposals ADD COLUMN IF NOT EXISTS merge_note TEXT`);
  // Abuse controls: spam (hidden from everyone but editors) and the duplicate flag set at filing.
  await db.execute(sql`ALTER TABLE node_proposals ADD COLUMN IF NOT EXISTS spam_at TIMESTAMPTZ`);
  await db.execute(sql`ALTER TABLE node_proposals ADD COLUMN IF NOT EXISTS duplicate_of UUID REFERENCES nodes(id) ON DELETE SET NULL`);

  // Wiki 4/5: "This is wrong" on a paragraph of a wiki page — no showcase, no chapter;
  // the map, the page and the paragraph's text instead. A text fix there is a doc
  // change (doc_changes.source 'wrong') whose revert puts `replaced` back.
  await db.execute(sql`ALTER TABLE showcase_change_requests ALTER COLUMN showcase_id DROP NOT NULL`);
  await db.execute(sql`ALTER TABLE showcase_change_requests ALTER COLUMN chapter_id DROP NOT NULL`);
  await db.execute(sql`ALTER TABLE showcase_change_requests ADD COLUMN IF NOT EXISTS map_id UUID REFERENCES maps(id) ON DELETE CASCADE`);
  await db.execute(sql`ALTER TABLE showcase_change_requests ADD COLUMN IF NOT EXISTS doc_path TEXT`);
  await db.execute(sql`ALTER TABLE showcase_change_requests ADD COLUMN IF NOT EXISTS quote TEXT`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS showcase_change_requests_map_idx ON showcase_change_requests (map_id)`);
  await db.execute(sql`ALTER TABLE doc_changes ADD COLUMN IF NOT EXISTS replaced TEXT`);
  // Onboarding 4/6: a revert's reason, who and when — the wiki's Decisions page lists it.
  await db.execute(sql`ALTER TABLE doc_changes ADD COLUMN IF NOT EXISTS revert_reason TEXT`);
  await db.execute(sql`ALTER TABLE doc_changes ADD COLUMN IF NOT EXISTS reverted_by UUID REFERENCES users(id) ON DELETE SET NULL`);
  await db.execute(sql`ALTER TABLE doc_changes ADD COLUMN IF NOT EXISTS reverted_at TIMESTAMPTZ`);
  // Onboarding 2/6: repo files hidden from readers (core readerVisibility). NULL = the defaults.
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS reader_visibility JSONB`);

  // Onboarding 3/6: asks routed to the team member who knows.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ask_routes (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      ask_id TEXT NOT NULL,
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      who_knows TEXT,
      urgent BOOLEAN NOT NULL DEFAULT false,
      source TEXT NOT NULL,
      routed_by UUID REFERENCES users(id) ON DELETE SET NULL,
      routed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      notified_at TIMESTAMPTZ,
      PRIMARY KEY (map_id, ask_id)
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS ask_routes_user_idx ON ask_routes (user_id)`);

  // Onboarding 5/6: the weekly "what changed" message — the map's switch and
  // weekday, and per (person, map) the opt-out and the last round.
  // Existing maps start OFF (nobody gets an unasked weekly mail on the first Friday after deploy);
  // maps created from now on start ON — the SET DEFAULT only affects later inserts.
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS weekly_digest BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`ALTER TABLE maps ALTER COLUMN weekly_digest SET DEFAULT TRUE`);
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS weekly_digest_day INTEGER`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS weekly_digests (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      last_sent_on DATE,
      failed_on DATE,
      failures INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, map_id)
    )
  `);

  // My page 7/7: the idea-giver's short mail — their switch, the once-a-day round, the last check.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS idea_giver_mails (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      last_sent_on DATE,
      checked_at TIMESTAMPTZ,
      failed_on DATE,
      failures INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, map_id)
    )
  `);

  // Onboarding 6/6: what a person says they know about on a map, and whether they hide their contributions (People page).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS map_member_profiles (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      knows_about TEXT,
      hide_contributions BOOLEAN NOT NULL DEFAULT false,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (map_id, user_id)
    )
  `);

  // The Wiki setup card: the steps the owner dismissed on this map.
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS wiki_setup_dismissed JSONB`);

  // Merged PRs the post-merge flow ran for (sync/mergedPrCatchup.ts): the
  // Gitea merge catch-up skips them.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS forge_merged_prs (
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      source TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (repo, pr_number)
    )
  `);

  // Reader Asks (#811): each "Ask about this project", kept for the asker
  // and the map's admins; docs/doc_change_id: the answer into the wiki (#814).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS reader_asks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL,
      tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
      steps INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      provider TEXT,
      model TEXT,
      page TEXT,
      chapter_id UUID,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      docs TEXT,
      docs_note TEXT,
      doc_change_id UUID REFERENCES doc_changes(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS reader_asks_map_idx ON reader_asks (map_id, created_at)`);
  // #819: thumbs up / down on a reader's answer; a thumbs down files a ticket.
  await db.execute(sql`ALTER TABLE reader_asks ADD COLUMN IF NOT EXISTS rating TEXT`);
  await db.execute(sql`ALTER TABLE reader_asks ADD COLUMN IF NOT EXISTS rating_note TEXT`);
  await db.execute(sql`ALTER TABLE reader_asks ADD COLUMN IF NOT EXISTS rated_at TIMESTAMPTZ`);
  await db.execute(sql`ALTER TABLE reader_asks ADD COLUMN IF NOT EXISTS rating_node_id UUID`);

  // ── "Merge when CI passes" (services/prMergeApprovals.ts) ────────
  // A person's approval of a PR head while CI runs — in the DB so a restart
  // keeps it. At most one per ticket.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS pr_merge_approvals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      method TEXT,
      approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      claimed_at TIMESTAMPTZ,
      slack_channel TEXT,
      slack_ts TEXT,
      slack_summary TEXT,
      CONSTRAINT pr_merge_approvals_node_key UNIQUE (node_id)
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS pr_merge_approvals_repo_idx ON pr_merge_approvals (repo, pr_number)`);
  // The base moved since the PR's checks ran: MindBlown updated the branch and merges after the new head's checks.
  await db.execute(sql`ALTER TABLE pr_merge_approvals ADD COLUMN IF NOT EXISTS base_updated_at TIMESTAMPTZ`);

  // ── Obsolete questions: the AI check (services/askObsoleteCheck.ts) ──
  // The verdict per ask, keyed to the ticket state it read. A badge only.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ask_obsolete_checks (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      ask_id TEXT NOT NULL,
      node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      node_updated_at TIMESTAMPTZ NOT NULL,
      question_hash TEXT NOT NULL,
      verdict TEXT NOT NULL,
      reason TEXT NOT NULL,
      provider TEXT NOT NULL,
      checked_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (map_id, ask_id)
    )
  `);
  // #844: what the tickets the ticket mentions said when read — a change there reads the ask again.
  await db.execute(sql`ALTER TABLE ask_obsolete_checks ADD COLUMN IF NOT EXISTS linked_hash TEXT`);
  // Failed AI reads per ask: a backoff so the daily cap moves on.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ask_obsolete_failures (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      ask_id TEXT NOT NULL,
      failures INTEGER NOT NULL,
      last_failed_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (map_id, ask_id)
    )
  `);

  // ── What a check of an ask found (Questions 3) ───────────────────
  // A recommendation or a moot verdict, with reason, evidence, when and by whom.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ask_checks (
      fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
      map_id UUID REFERENCES maps(id) ON DELETE CASCADE,
      ask_id TEXT NOT NULL,
      verdict TEXT NOT NULL,
      recommendation TEXT,
      reason TEXT NOT NULL,
      evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
      fingerprint TEXT NOT NULL,
      checked_at TIMESTAMPTZ NOT NULL,
      checked_by TEXT NOT NULL,
      CONSTRAINT ask_checks_fleet_ask_map_uq UNIQUE NULLS NOT DISTINCT (fleet_id, ask_id, map_id)
    )
  `);

  // ── The check pass asked to look again (Questions 6, Discuss) ─────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ask_rechecks (
      fleet_id UUID NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
      map_id UUID REFERENCES maps(id) ON DELETE CASCADE,
      ask_id TEXT NOT NULL,
      question TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      requested_at TIMESTAMPTZ NOT NULL,
      CONSTRAINT ask_rechecks_fleet_ask_map_uq UNIQUE NULLS NOT DISTINCT (fleet_id, ask_id, map_id)
    )
  `);

  // ── Products (Products epic) ─────────────────────────────────────
  // What several maps together build; a map belongs to 0..1 product.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS products (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL,
      owner_id UUID NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES products(id) ON DELETE SET NULL`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS maps_product_id_idx ON maps (product_id)`);

  // ── Wiki bookmarks (Wiki bookmarks 2/3) ─────────────────────────
  // user_id set = a reader's own list; NULL = the map's team list (3/3).
  // One bookmark per (map, user, page, heading), NULLs counted equal.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_bookmarks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      doc_path TEXT NOT NULL,
      heading_id TEXT,
      label TEXT NOT NULL,
      position DOUBLE PRECISION NOT NULL DEFAULT 0,
      created_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS wiki_bookmarks_map_user_idx ON wiki_bookmarks (map_id, user_id)`);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS wiki_bookmarks_unique_idx ON wiki_bookmarks
      (map_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), doc_path, COALESCE(heading_id, ''))
  `);

  // ── Wiki topics ─────────────────────────────────────────────────
  // The map's ordered topic list, the topic of each page by path, and the
  // one suggestion that waits for a person. Deleting a topic deletes only
  // the rows that say which pages had it: those pages are unsorted again.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_topics (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      position INTEGER NOT NULL
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS wiki_topics_map_idx ON wiki_topics (map_id, position)`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_page_topics (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      doc_path TEXT NOT NULL,
      topic_id UUID NOT NULL REFERENCES wiki_topics(id) ON DELETE CASCADE,
      PRIMARY KEY (map_id, doc_path)
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_topic_suggestions (
      map_id UUID PRIMARY KEY REFERENCES maps(id) ON DELETE CASCADE,
      id UUID NOT NULL DEFAULT gen_random_uuid(),
      topics JSONB NOT NULL,
      pages JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── One topic list for a product's wiki ─────────────────────────
  // While shared_wiki_topics is on, the product's maps use its list; their
  // own rows above stay untouched.
  await db.execute(sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS shared_wiki_topics BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`ALTER TABLE wiki_topics ALTER COLUMN map_id DROP NOT NULL`);
  await db.execute(sql`ALTER TABLE wiki_topics ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES products(id) ON DELETE CASCADE`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS wiki_topics_product_idx ON wiki_topics (product_id, position)`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_product_page_topics (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      doc_path TEXT NOT NULL,
      topic_id UUID REFERENCES wiki_topics(id) ON DELETE CASCADE,
      set_by TEXT NOT NULL DEFAULT 'person',
      asked_for TEXT,
      PRIMARY KEY (map_id, doc_path)
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_product_topic_suggestions (
      scope_id UUID PRIMARY KEY,
      product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      id UUID NOT NULL DEFAULT gen_random_uuid(),
      topics JSONB NOT NULL,
      pages JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── Wiki edits go live at once ──────────────────────────────────
  // On = what a person saves in the Wiki tab waits for approval first.
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS wiki_edits_need_approval BOOLEAN NOT NULL DEFAULT FALSE`);

  // ── New wiki pages sort themselves ──────────────────────────────
  // Who set a page's topic; every row from before was set by a person. A
  // row without a topic: a person cleared it, or the AI found none that fits.
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS ai_sort_wiki_pages BOOLEAN NOT NULL DEFAULT TRUE`);
  await db.execute(sql`ALTER TABLE wiki_page_topics ADD COLUMN IF NOT EXISTS set_by TEXT NOT NULL DEFAULT 'person'`);
  await db.execute(sql`ALTER TABLE wiki_page_topics ADD COLUMN IF NOT EXISTS asked_for TEXT`);
  await db.execute(sql`ALTER TABLE wiki_page_topics ALTER COLUMN topic_id DROP NOT NULL`);

  // ── Wiki setup proposes the structure ───────────────────────────
  await db.execute(sql`ALTER TABLE wiki_topic_suggestions ADD COLUMN IF NOT EXISTS start_here JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await db.execute(sql`ALTER TABLE wiki_product_topic_suggestions ADD COLUMN IF NOT EXISTS start_here JSONB NOT NULL DEFAULT '[]'::jsonb`);

  // ── Pages that cover the same subject ───────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_overlap_checks (
      product_id UUID PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at TIMESTAMPTZ,
      error TEXT,
      left_out JSONB NOT NULL DEFAULT '[]'::jsonb,
      local_only BOOLEAN NOT NULL DEFAULT FALSE,
      not_asked INTEGER NOT NULL DEFAULT 0
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_overlap_groups (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      pages JSONB NOT NULL,
      about TEXT NOT NULL DEFAULT '',
      about_from JSONB NOT NULL DEFAULT '[]'::jsonb,
      problem TEXT,
      decision TEXT,
      decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
      decided_at TIMESTAMPTZ,
      web_session BOOLEAN NOT NULL DEFAULT FALSE,
      main JSONB,
      changes JSONB NOT NULL DEFAULT '[]'::jsonb,
      sketches JSONB NOT NULL DEFAULT '{}'::jsonb,
      settled BOOLEAN NOT NULL DEFAULT FALSE,
      busy_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS wiki_overlap_groups_product_idx ON wiki_overlap_groups (product_id)`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_main_pages (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      doc_path TEXT NOT NULL,
      main_map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      main_path TEXT NOT NULL,
      group_id UUID NOT NULL REFERENCES wiki_overlap_groups(id) ON DELETE CASCADE,
      PRIMARY KEY (map_id, doc_path)
    )
  `);

  // ── Ask in the product wiki: reader_asks of a product, not of a map ──
  await db.execute(sql`ALTER TABLE reader_asks ALTER COLUMN map_id DROP NOT NULL`);
  await db.execute(sql`ALTER TABLE reader_asks ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES products(id) ON DELETE CASCADE`);
  await db.execute(sql`ALTER TABLE reader_asks ADD COLUMN IF NOT EXISTS used_map_ids JSONB`);
  await db.execute(sql`ALTER TABLE reader_asks ADD COLUMN IF NOT EXISTS sources JSONB`);
  await db.execute(sql`ALTER TABLE reader_asks ADD COLUMN IF NOT EXISTS docs_map_id UUID REFERENCES maps(id) ON DELETE SET NULL`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS reader_asks_product_idx ON reader_asks (product_id, created_at)`);

  // ── Who gets the names of a product's wiki topics ───────────────
  // Lists from before count as not marked. Where a name came from is read
  // once (from_maps NULL) off the maps' own lists, which are still there;
  // [] = no map is known, and then no AI gets the name.
  await db.execute(sql`ALTER TABLE wiki_topics ADD COLUMN IF NOT EXISTS for_product BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`ALTER TABLE wiki_topics ADD COLUMN IF NOT EXISTS from_maps JSONB`);
  await db.execute(sql`
    UPDATE wiki_topics t SET from_maps = COALESCE((
      SELECT jsonb_agg(DISTINCT own.map_id)
      FROM wiki_topics own JOIN maps m ON m.id = own.map_id
      WHERE m.product_id = t.product_id AND lower(own.name) = lower(t.name)
    ), '[]'::jsonb)
    WHERE t.product_id IS NOT NULL AND t.from_maps IS NULL
  `);

  // ── "View as" log ───────────────────────────────────────────────
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS view_as_sessions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      admin_id UUID NOT NULL,
      admin_email TEXT NOT NULL,
      target_id UUID NOT NULL,
      target_email TEXT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // ── Same files (23.12.2026) ─────────────────────────────────────
  // maps.hold_same_files: the pull holds a ticket whose scopes overlap with
  // work in flight (default on); nodes.scopes_source: 'ai' marks scopes the
  // brief-draft job wrote.
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS hold_same_files BOOLEAN NOT NULL DEFAULT TRUE`);
  await db.execute(sql`ALTER TABLE nodes ADD COLUMN IF NOT EXISTS scopes_source TEXT`);

  // ── Open questions on wiki pages (services/wikiQuestions.ts) ────
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS ask_wiki_questions BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`ALTER TABLE maps ADD COLUMN IF NOT EXISTS wiki_questions_sent_at TIMESTAMPTZ`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_questions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      doc_path TEXT NOT NULL,
      section TEXT NOT NULL,
      question TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      why TEXT,
      asked_at TIMESTAMPTZ,
      notified_at TIMESTAMPTZ,
      returned_at TIMESTAMPTZ,
      declines JSONB NOT NULL DEFAULT '[]'::jsonb,
      answer TEXT,
      answered_by UUID REFERENCES users(id) ON DELETE SET NULL,
      answered_by_name TEXT,
      answered_at TIMESTAMPTZ,
      closed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // An answer written into its page (services/wikiAnswers.ts). Answers from before kept no wording: they count for the one there is.
  await db.execute(sql`ALTER TABLE wiki_questions ADD COLUMN IF NOT EXISTS answered_question TEXT`);
  await db.execute(sql`ALTER TABLE wiki_questions ADD COLUMN IF NOT EXISTS answer_change JSONB`);
  await db.execute(sql`ALTER TABLE wiki_questions ADD COLUMN IF NOT EXISTS earlier_answers JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await db.execute(sql`UPDATE wiki_questions SET answered_question = question WHERE answered_at IS NOT NULL AND answered_question IS NULL`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS wiki_questions_map_idx ON wiki_questions (map_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS wiki_questions_user_idx ON wiki_questions (user_id)`);

  // ── Wiki structure stays healthy ────────────────────────────────
  // Pages the AI sorted that only half fit, the reason of a suggestion, and
  // per map and topic list what was asked last and what a person dropped.
  await db.execute(sql`ALTER TABLE wiki_page_topics ADD COLUMN IF NOT EXISTS weak_fit BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`ALTER TABLE wiki_product_page_topics ADD COLUMN IF NOT EXISTS weak_fit BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.execute(sql`ALTER TABLE wiki_topic_suggestions ADD COLUMN IF NOT EXISTS reason TEXT`);
  await db.execute(sql`ALTER TABLE wiki_product_topic_suggestions ADD COLUMN IF NOT EXISTS reason TEXT`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS wiki_structure_checks (
      map_id UUID NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      list_id UUID NOT NULL,
      asked_for TEXT,
      dropped JSONB NOT NULL DEFAULT '[]'::jsonb,
      PRIMARY KEY (map_id, list_id)
    )
  `);

  // ── The first pages of a wiki topic ─────────────────────────────
  await db.execute(sql`ALTER TABLE wiki_page_topics ADD COLUMN IF NOT EXISTS first_rank INTEGER`);
  await db.execute(sql`ALTER TABLE wiki_product_page_topics ADD COLUMN IF NOT EXISTS first_rank INTEGER`);

  console.log('[db] Migrations complete.');
}
