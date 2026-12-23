import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { additiveDbFile, additiveMigration, additiveSchema, additiveStatement, readPatch } from '../additiveDb.js';
import { ADDITIVE_DB_REASON, DEFAULT_MERGE_RISK_POLICY, mergeDecision, riskFloor } from '../mergeRisk.js';

/** #899's real diffs of migrate.ts and schema.ts (git show fd7dd3f8). */
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const PR899_MIGRATE = fixture('pr899-migrate.patch');
const PR899_SCHEMA = fixture('pr899-schema.patch');

const MIGRATE = 'packages/server/src/db/migrate.ts';
const SCHEMA = 'packages/server/src/db/schema.ts';

/** A diff that adds these lines to migrate.ts after one context line. */
const addLines = (...lines: string[]) => ['@@ -10,2 +10,' + (lines.length + 2) + ' @@', '   await x();', ...lines.map((l) => `+${l}`), ' '].join('\n');
const exec = (sql: string) => `  await db.execute(sql\`${sql}\`);`;
/** A file stat whose counts agree with its diff. */
const stat = (path: string, patch: string) => {
  const p = readPatch(patch);
  return { path, patch, additions: p.added, deletions: p.deleted };
};
const ON = { ...DEFAULT_MERGE_RISK_POLICY, additiveDbMayMerge: true };

describe("#899's migration", () => {
  it('passes, naming each column', () => {
    const r = additiveMigration(MIGRATE, PR899_MIGRATE);
    expect(r).toEqual({
      additive: true,
      changes: ['maps.ai_sort_wiki_pages', 'wiki_page_topics.set_by', 'wiki_page_topics.asked_for', 'wiki_page_topics.topic_id nullable'],
    });
  });
  it('its schema.ts diff passes: added defaulted/nullable columns and .notNull() dropped from one', () => {
    expect(additiveSchema(SCHEMA, PR899_SCHEMA)).toEqual({ additive: true, changes: [] });
  });
  it('switch on: the PR is low, listed with the columns; off: high as always', () => {
    const files = [stat(MIGRATE, PR899_MIGRATE), stat(SCHEMA, PR899_SCHEMA), { path: 'packages/server/src/services/wikiTopicSort.ts', additions: 200, deletions: 3 }];
    const on = riskFloor(files, ON);
    expect(on.tier).toBe('low');
    expect(on.reasons).toEqual([
      `${ADDITIVE_DB_REASON}: maps.ai_sort_wiki_pages, wiki_page_topics.set_by, wiki_page_topics.asked_for, wiki_page_topics.topic_id nullable`,
    ]);
    expect(mergeDecision(on.tier, ON)).toBe('merge-notify');

    const off = riskFloor(files);
    expect(off).toEqual({ tier: 'high', reasons: [`database migration: ${MIGRATE}`, `database schema: ${SCHEMA}`] });
  });
});

describe('off (the default) is exactly as before', () => {
  it('a provably additive migration with its diff stays high with the same reasons', () => {
    const files = [stat(MIGRATE, PR899_MIGRATE)];
    expect(riskFloor(files, DEFAULT_MERGE_RISK_POLICY)).toEqual(riskFloor(files.map(({ patch: _p, ...f }) => f)));
    expect(riskFloor(files).tier).toBe('high');
  });
});

describe('never additive', () => {
  const cases: Record<string, string> = {
    'DROP TABLE': 'DROP TABLE old_things',
    'DROP COLUMN': 'ALTER TABLE maps DROP COLUMN legacy',
    'DROP INDEX': 'DROP INDEX IF EXISTS idx_a',
    RENAME: 'ALTER TABLE maps RENAME COLUMN a TO b',
    'RENAME TABLE': 'ALTER TABLE maps RENAME TO charts',
    'TYPE change': 'ALTER TABLE maps ALTER COLUMN a TYPE BIGINT',
    'SET NOT NULL': 'ALTER TABLE maps ALTER COLUMN a SET NOT NULL',
    'SET DEFAULT': 'ALTER TABLE maps ALTER COLUMN a SET DEFAULT 1',
    'UNIQUE column': 'ALTER TABLE maps ADD COLUMN IF NOT EXISTS slug TEXT UNIQUE',
    'CHECK column': "ALTER TABLE maps ADD COLUMN IF NOT EXISTS kind TEXT DEFAULT 'a' CHECK (kind IN ('a','b'))",
    'foreign key column': 'ALTER TABLE maps ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES users(id)',
    'ADD CONSTRAINT': 'ALTER TABLE maps ADD CONSTRAINT maps_name_key UNIQUE (name)',
    'NOT NULL without default': 'ALTER TABLE maps ADD COLUMN IF NOT EXISTS n INTEGER NOT NULL',
    'volatile default': 'ALTER TABLE maps ADD COLUMN IF NOT EXISTS token UUID NOT NULL DEFAULT gen_random_uuid()',
    'ADD COLUMN without IF NOT EXISTS': 'ALTER TABLE maps ADD COLUMN n INTEGER',
    'CREATE TABLE without IF NOT EXISTS': 'CREATE TABLE things (id UUID PRIMARY KEY)',
    'unique index': 'CREATE UNIQUE INDEX IF NOT EXISTS idx_u ON maps (name)',
    'index without IF NOT EXISTS': 'CREATE INDEX idx_a ON maps (name)',
    UPDATE: "UPDATE maps SET name = 'x'",
    DELETE: 'DELETE FROM maps',
    INSERT: "INSERT INTO maps (name) VALUES ('x')",
    TRUNCATE: 'TRUNCATE maps',
    'DO block': 'DO $$ BEGIN DELETE FROM maps; END $$',
    GRANT: 'GRANT ALL ON maps TO public',
  };
  for (const [name, sql] of Object.entries(cases)) {
    it(name, () => {
      const r = additiveMigration(MIGRATE, addLines(exec(sql)));
      expect(r.additive, sql).toBe(false);
    });
  }
  it('a removed or changed existing migration line', () => {
    const patch = ['@@ -1,3 +1,3 @@', ' a', `-${exec('ALTER TABLE maps ADD COLUMN IF NOT EXISTS a TEXT')}`, `+${exec('ALTER TABLE maps ADD COLUMN IF NOT EXISTS b TEXT')}`, ' b'].join('\n');
    expect(additiveMigration(MIGRATE, patch)).toMatchObject({ additive: false, why: expect.stringMatching(/existing line/) });
  });
  it('code that is not a plain SQL call', () => {
    expect(additiveMigration(MIGRATE, addLines('  await backfillNames(db);')).additive).toBe(false);
    expect(additiveMigration(MIGRATE, addLines('  await db.execute(sql`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS a TEXT`);')).additive).toBe(false);
    expect(additiveMigration(MIGRATE, addLines('  if (x) {', exec('ALTER TABLE maps ADD COLUMN IF NOT EXISTS a TEXT'), '  }')).additive).toBe(false);
  });
  it('a line added into an existing CREATE TABLE (no whole statement)', () => {
    expect(additiveMigration(MIGRATE, addLines('      extra TEXT,')).additive).toBe(false);
  });
  it('a .sql file with a DROP, and one SQL statement the parser does not know', () => {
    const sql = (...lines: string[]) => ['@@ -0,0 +1,' + lines.length + ' @@', ...lines.map((l) => `+${l}`)].join('\n');
    expect(additiveMigration('db/migrations/0042.sql', sql('CREATE TABLE IF NOT EXISTS a (id INT);', 'DROP TABLE b;')).additive).toBe(false);
    expect(additiveMigration('db/migrations/0042.sql', sql('VACUUM maps;')).additive).toBe(false);
    expect(additiveMigration('db/migrations/0042.sql', sql("ALTER TABLE a ADD COLUMN IF NOT EXISTS b TEXT DEFAULT 'x;")).additive).toBe(false);
  });
  it('a mix of additive and not fails', () => {
    const r = additiveMigration(
      MIGRATE,
      addLines(exec('ALTER TABLE maps ADD COLUMN IF NOT EXISTS a TEXT'), exec('ALTER TABLE maps DROP COLUMN b'), exec('CREATE INDEX IF NOT EXISTS i ON maps (a)')),
    );
    expect(r.additive).toBe(false);
    // Two actions in one ALTER: one bad one is enough.
    expect(additiveStatement('ALTER TABLE maps ADD COLUMN IF NOT EXISTS a TEXT, DROP COLUMN b')).toHaveProperty('why');
  });
});

describe('additive', () => {
  it('a new table and a non-unique index, multi-line SQL with comments', () => {
    const r = additiveMigration(
      MIGRATE,
      addLines(
        '  // ── View-as log ──',
        '  /* one row per session */',
        '  await db.execute(sql`',
        '    CREATE TABLE IF NOT EXISTS view_as_sessions (',
        '      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), -- the session',
        '      admin_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,',
        "      note TEXT DEFAULT 'a;b',",
        '      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
        '    )',
        '  `);',
        '  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_view_as_admin',
        '    ON view_as_sessions (admin_id, started_at DESC)`);',
      ),
    );
    expect(r).toEqual({ additive: true, changes: ['new table view_as_sessions', 'index idx_view_as_admin on view_as_sessions'] });
  });
  it('defaults: numbers, strings, casts, booleans, NULL; nullable columns', () => {
    for (const def of ["JSONB NOT NULL DEFAULT '[]'::jsonb", 'INTEGER NOT NULL DEFAULT 0', 'DOUBLE PRECISION', 'VARCHAR(200)', 'TEXT[]', 'BOOLEAN DEFAULT NULL', 'TEXT NULL', "TEXT NOT NULL DEFAULT 'it''s'"]) {
      expect(additiveStatement(`ALTER TABLE maps ADD COLUMN IF NOT EXISTS c ${def}`), def).toEqual({ change: 'maps.c' });
    }
  });
  it('a plain .sql migration file', () => {
    const patch = ['@@ -0,0 +1,3 @@', '+-- add a column', '+ALTER TABLE maps', '+  ADD COLUMN IF NOT EXISTS a TEXT;'].join('\n');
    expect(additiveMigration('db/migrations/0042.sql', patch)).toEqual({ additive: true, changes: ['maps.a'] });
  });
});

describe('schema.ts', () => {
  const schema = (...lines: string[]) => addLines(...lines);
  it('only lines that match on an existing table', () => {
    expect(additiveSchema(SCHEMA, schema("  slug: text('slug').unique(),")).additive).toBe(false);
    expect(additiveSchema(SCHEMA, schema("  ownerId: uuid('owner_id').references(() => users.id),")).additive).toBe(false);
    expect(additiveSchema(SCHEMA, schema("  n: integer('n').notNull(),")).additive).toBe(false);
    expect(additiveSchema(SCHEMA, schema('  something(weird);')).additive).toBe(false);
    expect(additiveSchema(SCHEMA, schema("  n: integer('n').notNull().default(0),", '  // a comment', "  note: text('note'),")).additive).toBe(true);
  });
  it('a new table may hold anything', () => {
    const r = additiveSchema(
      SCHEMA,
      schema(
        "export const viewAs = pgTable('view_as_sessions', {",
        "  id: uuid('id').primaryKey().defaultRandom(),",
        "  adminId: uuid('admin_id').notNull().references(() => users.id),",
        '});',
      ),
    );
    expect(r.additive).toBe(true);
  });
  it('a changed line other than dropping .notNull() fails', () => {
    const patch = ['@@ -1,3 +1,3 @@', ' a', "-  n: integer('n'),", "+  n: bigint('n'),", ' b'].join('\n');
    expect(additiveSchema(SCHEMA, patch).additive).toBe(false);
    const add = ['@@ -1,3 +1,3 @@', ' a', "-  n: integer('n'),", "+  n: integer('n').notNull(),", ' b'].join('\n');
    expect(additiveSchema(SCHEMA, add).additive).toBe(false);
  });
});

describe('additiveDbFile — what the server cannot prove', () => {
  it('no diff (Gitea), a renamed file, or a diff whose counts disagree with the forge', () => {
    expect(additiveDbFile({ path: MIGRATE, additions: 8, deletions: 0 }, 'migration').additive).toBe(false);
    expect(additiveDbFile({ ...stat(MIGRATE, PR899_MIGRATE), previousPath: 'old/migrate.ts' }, 'migration').additive).toBe(false);
    expect(additiveDbFile({ ...stat(MIGRATE, PR899_MIGRATE), additions: 400 }, 'migration').additive).toBe(false);
  });
});

describe('riskFloor with the switch on: every other rule stays', () => {
  const migrate = stat(MIGRATE, PR899_MIGRATE);
  it('another high path still makes it high', () => {
    const r = riskFloor([migrate, { path: 'packages/server/src/lib/auth.ts', additions: 3, deletions: 1 }], ON);
    expect(r.tier).toBe('high');
    expect(r.reasons).toContain('authentication: packages/server/src/lib/auth.ts');
    expect(r.reasons.some((x) => x.startsWith('database migration'))).toBe(false);
  });
  it("the map's own sensitive path on the migration still counts", () => {
    const r = riskFloor([migrate], { ...ON, highPaths: ['**/db/**'] });
    expect(r.tier).toBe('high');
    expect(r.reasons).toContain(`sensitive path (**/db/**): ${MIGRATE}`);
  });
  it('the size limit, an incomplete file list and pr-only still hold', () => {
    expect(riskFloor([migrate, { path: 'src/a.ts', additions: 2000, deletions: 0 }], ON).tier).toBe('high');
    expect(riskFloor([migrate], ON, { filesComplete: false }).tier).toBe('high');
    expect(mergeDecision(riskFloor([migrate], ON).tier, ON, 'pr-only')).toBe('wait-approval');
  });
  it('a non-additive migration stays high with the database reason', () => {
    const bad = stat(MIGRATE, addLines(exec('ALTER TABLE maps DROP COLUMN legacy')));
    expect(riskFloor([bad], ON)).toEqual({ tier: 'high', reasons: [`database migration: ${MIGRATE}`] });
  });
  it('never safe, even with the migration on a safe path', () => {
    expect(riskFloor([migrate], { ...ON, safePaths: ['**/db/**'] }).tier).toBe('low');
  });
});
