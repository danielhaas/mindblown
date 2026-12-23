/**
 * Is a PR's database change only additive? (merge risk, core mergeRisk.ts)
 *
 * With the map's `additiveDbMayMerge` on, a file that is high risk only as a
 * database migration or schema may lose that reason when its diff proves
 * every change adds something and touches nothing that exists. The server
 * reads the diff from the forge; this is the pure check on it.
 *
 * An allow-list: whatever is not recognised is NOT additive.
 *
 *   CREATE TABLE IF NOT EXISTS t (…)
 *   ALTER TABLE t ADD COLUMN IF NOT EXISTS c <type> [NULL | DEFAULT <constant> [NOT NULL]]
 *   CREATE INDEX [CONCURRENTLY] IF NOT EXISTS i ON t … (not UNIQUE)
 *   ALTER TABLE t ALTER COLUMN c DROP NOT NULL
 *
 * In a migration file every changed line must be added (no line removed),
 * and each added block must be whole statements: SQL in a `.sql` file or a
 * `migrations/` folder, `await db.execute(sql\`…\`)` calls in TS/JS. In
 * `db/schema.*` an added line must be a comment, a nullable or defaulted
 * column, a non-unique index or part of a new table; a removed line is only
 * allowed when the line added for it is the same minus `.notNull()`.
 */

export type AdditiveCheck = { additive: true; changes: string[] } | { additive: false; why: string };

const no = (why: string): AdditiveCheck => ({ additive: false, why });

interface PatchLines {
  /** Runs of consecutive added lines, in order. */
  blocks: string[][];
  /** Removed lines, each with the added line right after it in the same run (if any). */
  removed: Array<{ line: string; replacedBy: string | null }>;
  added: number;
  deleted: number;
}

/** A unified diff (the forge's per-file `patch`) as added blocks and removed lines. */
export function readPatch(patch: string): PatchLines {
  const out: PatchLines = { blocks: [], removed: [], added: 0, deleted: 0 };
  const lines = patch.split('\n');
  let block: string[] | null = null;
  // Removed lines of the current -/+ run, waiting for the added ones that follow.
  let pendingRemoved: string[] = [];
  let pairIndex = 0;
  const flushRemoved = () => {
    for (let i = pairIndex; i < pendingRemoved.length; i++) out.removed.push({ line: pendingRemoved[i], replacedBy: null });
    pendingRemoved = [];
    pairIndex = 0;
  };
  for (const raw of lines) {
    if (raw.startsWith('@@') || raw.startsWith('\\')) {
      block = null;
      flushRemoved();
      continue;
    }
    if (raw.startsWith('+')) {
      out.added++;
      const line = raw.slice(1);
      if (pairIndex < pendingRemoved.length) {
        out.removed.push({ line: pendingRemoved[pairIndex], replacedBy: line });
        pairIndex++;
      }
      if (!block) {
        block = [];
        out.blocks.push(block);
      }
      block.push(line);
    } else if (raw.startsWith('-')) {
      out.deleted++;
      if (pairIndex > 0) flushRemoved();
      pendingRemoved.push(raw.slice(1));
      block = null;
    } else {
      block = null;
      flushRemoved();
    }
  }
  flushRemoved();
  return out;
}

// ── SQL ─────────────────────────────────────────────────────────────

/** SQL without comments, split into statements on `;` outside quotes; null = unbalanced quotes or comments. */
export function splitSql(text: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl;
      cur += ' ';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 2;
      cur += ' ';
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      for (;;) {
        const k = text.indexOf(c, j);
        if (k < 0) return null;
        if (text[k + 1] === c) {
          j = k + 2;
          continue;
        }
        j = k + 1;
        break;
      }
      cur += text.slice(i, j);
      i = j;
    } else if (c === '$') {
      // Dollar quoting ($$ … $$) is how function bodies and DO blocks hide anything: not understood.
      return null;
    } else if (c === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      i++;
    } else {
      cur += c;
      i++;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const IDENT = String.raw`(?:"[^"]+"|[a-z_][a-z0-9_$]*)`;
const QUALIFIED = String.raw`${IDENT}(?:\.${IDENT})?`;
const unquote = (s: string) => s.replace(/"/g, '');

/** Split on commas at parenthesis depth 0 (quotes are already balanced). */
function splitTop(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (const c of s) {
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  parts.push(cur.trim());
  return parts;
}

/** The words of a SQL fragment outside quotes, upper-cased — to look for forbidden keywords. */
function bareWords(s: string): string {
  return s.replace(/'(?:[^']|'')*'/g, "''").replace(/"[^"]*"/g, 'x').toUpperCase();
}

/** A constant default: a number, a string (optionally cast), TRUE / FALSE / NULL, or one of those cast. */
const CONSTANT = String.raw`(?:-?\d+(?:\.\d+)?|'(?:[^']|'')*'|true|false|null)(?:\s*::\s*[a-z_][a-z0-9_]*(?:\[\])?)?`;

const COLUMN_DEF = new RegExp(
  String.raw`^(${IDENT})\s+([a-z_][a-z0-9_ ]*?(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\[\])?)` +
    String.raw`(?:\s+(?:(null)|(not\s+null)|default\s+(${CONSTANT})))*\s*$`,
  'i',
);

/** One `ADD COLUMN IF NOT EXISTS …` definition: nullable, or with a constant default. */
function addColumn(def: string): { col: string } | string {
  const words = bareWords(def);
  for (const k of ['UNIQUE', 'CHECK', 'REFERENCES', 'PRIMARY', 'GENERATED', 'COLLATE', 'CONSTRAINT']) {
    if (new RegExp(`\\b${k}\\b`).test(words)) return `${k} on a column of an existing table`;
  }
  // Every clause after the type must be one we know; the type itself is a word list.
  const m = def.match(COLUMN_DEF);
  if (!m) return `column definition not understood: ${def}`;
  const hasNotNull = /\bNOT\s+NULL\b/.test(words);
  const hasDefault = /\bDEFAULT\b/.test(words);
  if (hasNotNull && !hasDefault) return `NOT NULL column without a default: ${unquote(m[1])}`;
  if (hasDefault && !new RegExp(String.raw`\bdefault\s+${CONSTANT}(?=\s|$)`, 'i').test(def)) return `default is not a constant: ${unquote(m[1])}`;
  // The type must not smuggle a keyword the regex let through as a "type word".
  if (/\b(DEFAULT|NOT|NULL)\b/.test(m[2].toUpperCase())) return `column definition not understood: ${def}`;
  return { col: unquote(m[1]) };
}

/** One SQL statement: the change it makes, or why it is not additive. */
export function additiveStatement(stmt: string): { change: string } | { why: string } {
  const s = stmt.replace(/\s+/g, ' ').trim();
  let m = s.match(new RegExp(String.raw`^create table if not exists (${QUALIFIED}) ?\((.*)\)$`, 'i'));
  if (m) return { change: `new table ${unquote(m[1])}` };
  m = s.match(new RegExp(String.raw`^create index (?:concurrently )?if not exists (${IDENT}) on (?:only )?(${QUALIFIED}) ?(.*)$`, 'i'));
  if (m) return { change: `index ${unquote(m[1])} on ${unquote(m[2])}` };
  if (/^create unique index/i.test(s)) return { why: 'unique index' };
  m = s.match(new RegExp(String.raw`^alter table (?:if exists )?(?:only )?(${QUALIFIED}) (.*)$`, 'i'));
  if (m) {
    const table = unquote(m[1]);
    const changes: string[] = [];
    for (const action of splitTop(m[2])) {
      const add = action.match(/^add column if not exists (.*)$/i);
      if (add) {
        const r = addColumn(add[1]);
        if (typeof r === 'string') return { why: r };
        changes.push(`${table}.${r.col}`);
        continue;
      }
      const drop = action.match(new RegExp(String.raw`^alter (?:column )?(${IDENT}) drop not null$`, 'i'));
      if (drop) {
        changes.push(`${table}.${unquote(drop[1])} nullable`);
        continue;
      }
      return { why: `not an additive change: ALTER TABLE ${table} ${action.slice(0, 80)}` };
    }
    return { change: changes.join(', ') };
  }
  return { why: `not an additive statement: ${s.slice(0, 80)}` };
}

function additiveSql(text: string): AdditiveCheck {
  const stmts = splitSql(text);
  if (!stmts) return no('SQL not understood (quotes, comments or $-quoting)');
  const changes: string[] = [];
  for (const st of stmts) {
    const r = additiveStatement(st);
    if ('why' in r) return no(r.why);
    changes.push(r.change);
  }
  return { additive: true, changes };
}

/**
 * Code that only runs SQL: `await <x>.execute(sql\`…\`)` or `await <x>.query(\`…\`)`,
 * with `//` and block comments between. A `${…}` in the SQL is not understood.
 */
function additiveTs(text: string): AdditiveCheck {
  const changes: string[] = [];
  let i = 0;
  const call = /await\s+[a-z_$][\w$]*\.(?:execute|query)\(\s*(?:sql)?`([^`]*)`\s*\)\s*;?/iy;
  while (i < text.length) {
    const ws = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\//y;
    ws.lastIndex = i;
    const w = ws.exec(text);
    if (w && w[0].length > 0) {
      i += w[0].length;
      continue;
    }
    call.lastIndex = i;
    const m = call.exec(text);
    if (!m) return no(`code not understood: ${text.slice(i, i + 80).trim()}`);
    if (m[1].includes('${')) return no('SQL with ${…} not understood');
    const r = additiveSql(m[1]);
    if (!r.additive) return r;
    changes.push(...r.changes);
    i += m[0].length;
  }
  return { additive: true, changes };
}

const CODE_FILE = /\.(?:[cm]?[jt]s|tsx?)$/i;

/** A migration file's diff (`migrate.ts`, a `.sql` file, a file under `migrations/`). */
export function additiveMigration(path: string, patch: string): AdditiveCheck {
  const p = readPatch(patch);
  if (p.removed.length > 0) return no(`an existing line changed or removed in ${path}`);
  const asCode = CODE_FILE.test(path);
  const changes: string[] = [];
  for (const block of p.blocks) {
    const r = asCode ? additiveTs(block.join('\n')) : additiveSql(block.join('\n'));
    if (!r.additive) return no(`${path}: ${r.why}`);
    changes.push(...r.changes.filter(Boolean));
  }
  return { additive: true, changes };
}

// ── Drizzle schema ──────────────────────────────────────────────────

const SCHEMA_COMMENT = /^\s*(?:\/\/.*|\/\*.*|\*.*|\*\/\s*)?$/;
const NEW_TABLE = /^\s*export const \w+ = pgTable\(\s*$|^\s*export const \w+ = pgTable\(\s*'[^']+'\s*,\s*\{\s*$/;
const TABLE_END = /^\s*(?:\}\s*)?\)\s*;\s*$/;
const COLUMN = /^\s*\w+\s*:\s*\w+\(\s*'[^']*'[^)]*\)(?:\.\$?\w+(?:<[^>]*>)?\([^()]*(?:\([^()]*\)[^()]*)*\))*\s*,?\s*(?:\/\/.*)?$/;
const PLAIN_INDEX = /^\s*index\(\s*'[^']*'\s*\)\.on\([^()]*\)\s*,?\s*$/;
const DRIZZLE_IMPORT = /^\s*import\s+(?:type\s+)?\{[^}]*\}\s+from\s+'drizzle-orm(?:\/[\w-]+)?'\s*;?\s*$/;

/** One added line on an existing table (or between tables): why not, or null = fine. */
function schemaLineOnExisting(line: string): string | null {
  if (SCHEMA_COMMENT.test(line) || DRIZZLE_IMPORT.test(line)) return null;
  if (PLAIN_INDEX.test(line)) return null;
  if (!COLUMN.test(line)) return `schema line not understood: ${line.trim().slice(0, 80)}`;
  if (/\.(?:unique|primaryKey|references|generatedAlwaysAs|generatedByDefaultAsIdentity|generatedAlwaysAsIdentity)\(/.test(line)) {
    return `constraint on an existing table: ${line.trim().slice(0, 80)}`;
  }
  if (/\.notNull\(\)/.test(line) && !/\.default\(/.test(line)) return `NOT NULL column without a default: ${line.trim().slice(0, 80)}`;
  if (/\.(?:defaultNow|defaultRandom|\$defaultFn|\$default)\(/.test(line) && /\.notNull\(\)/.test(line) && !/\.default\(/.test(line)) {
    return `default is not a constant: ${line.trim().slice(0, 80)}`;
  }
  return null;
}

/** `db/schema.*`'s diff: only added lines that match, and `.notNull()` dropped from an existing column. */
export function additiveSchema(path: string, patch: string): AdditiveCheck {
  const p = readPatch(patch);
  for (const r of p.removed) {
    if (DRIZZLE_IMPORT.test(r.line) && r.replacedBy !== null && DRIZZLE_IMPORT.test(r.replacedBy)) continue;
    if (r.replacedBy === null || r.line.replace(/\.notNull\(\)/, '') !== r.replacedBy || r.line === r.replacedBy) {
      return no(`an existing line changed or removed in ${path}: ${r.line.trim().slice(0, 80)}`);
    }
  }
  // Paired lines checked above: the rest of the added lines must be additive on their own.
  const paired = new Set(p.removed.map((r) => r.replacedBy));
  for (const block of p.blocks) {
    let inNewTable = false;
    for (const line of block) {
      if (paired.has(line)) {
        paired.delete(line);
        continue;
      }
      if (!inNewTable && NEW_TABLE.test(line)) {
        inNewTable = true;
        continue;
      }
      if (inNewTable) {
        // A new table holds no rows: anything Drizzle accepts in it is fine — until its closing line.
        if (TABLE_END.test(line)) inNewTable = false;
        continue;
      }
      const why = schemaLineOnExisting(line);
      if (why) return no(`${path}: ${why}`);
    }
    if (inNewTable) return no(`${path}: a new table not closed in the same block`);
  }
  return { additive: true, changes: [] };
}

/**
 * The check for one file the default high-risk rules call a database
 * migration or schema. No diff (Gitea sends none; GitHub leaves it out on
 * a large file), a rename or a diff whose line counts disagree with the
 * forge's: not provable, so not additive.
 */
export function additiveDbFile(file: { path: string; previousPath?: string; additions: number; deletions: number; patch?: string }, kind: 'migration' | 'schema'): AdditiveCheck {
  if (file.previousPath) return no(`${file.path} was renamed`);
  if (!file.patch) return no(`no diff from the forge for ${file.path}`);
  const p = readPatch(file.patch);
  if (p.added !== file.additions || p.deleted !== file.deletions) return no(`diff of ${file.path} is incomplete`);
  return kind === 'schema' ? additiveSchema(file.path, file.patch) : additiveMigration(file.path, file.patch);
}
