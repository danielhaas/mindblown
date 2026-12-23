/**
 * Whole node rows are read through `nodeColumns` — without the embedding,
 * a float array per row whose parsing blocks the event loop. This walks the
 * server's source and fails on a read that would fetch it again.
 */
import { describe, it, expect, expectTypeOf } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTableColumns } from 'drizzle-orm';
import ts from 'typescript';
import { nodeColumns, nodes, type NodeRow } from '../schema.js';

const SRC = fileURLToPath(new URL('../../', import.meta.url));

/** May name `nodes.embedding` / `nodes.embeddingText`: they maintain and search the vectors. */
const READS_EMBEDDING = ['ai/embeddings.ts'];
/** Defines the table and `nodeColumns`. */
const SCHEMA = 'db/schema.ts';

const isNodes = (e: ts.Node | undefined): boolean =>
  !!e && ((ts.isIdentifier(e) && e.text === 'nodes') || (ts.isPropertyAccessExpression(e) && e.name.text === 'nodes' && ts.isIdentifier(e.expression) && e.expression.text === 'schema'));

/** `db.a(x).b(y)` → [{a, [x]}, {b, [y]}], the calls up to and including `call`. */
function chain(call: ts.CallExpression): Array<{ name: string; args: readonly ts.Expression[] }> {
  const out: Array<{ name: string; args: readonly ts.Expression[] }> = [];
  let e: ts.Expression = call;
  while (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
    out.unshift({ name: e.expression.name.text, args: e.arguments });
    e = e.expression.expression;
  }
  return out;
}

const SELECTS = ['select', 'selectDistinct', 'selectDistinctOn'];
const SOURCES = ['from', 'innerJoin', 'leftJoin', 'rightJoin', 'fullJoin'];
const WRITES = ['insert', 'update', 'delete'];

/** What in this file reads the embedding of nodes, as "line: what". */
function findings(source: string, file = 'x.ts'): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const hit = (n: ts.Node, what: string) => out.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1}: ${what}`);

  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const name = n.expression.name.text;
      const calls = chain(n);
      if (SOURCES.includes(name) && isNodes(n.arguments[0])) {
        const select = calls.find((c) => SELECTS.includes(c.name));
        // No select in the same chain: it cannot be checked, so it is not allowed either.
        if (!select) hit(n, `.${name}(nodes) without its select in the same chain`);
        else if (select.args.length === (select.name === 'selectDistinctOn' ? 1 : 0)) hit(n, `bare select with .${name}(nodes)`);
      }
      if (name === 'returning' && n.arguments.length === 0) {
        const write = calls.find((c) => WRITES.includes(c.name));
        if (!write || isNodes(write.args[0])) hit(n, 'bare .returning() on nodes');
      }
    }
    // select({ node: nodes }) / select({ nodes })
    if (ts.isPropertyAssignment(n) && isNodes(n.initializer)) hit(n, 'the whole nodes table as a field');
    if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'nodes') {
      const call = n.parent.parent;
      if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && [...SELECTS, 'returning'].includes(call.expression.name.text)) {
        hit(n, 'the whole nodes table as a field');
      }
    }
    if (ts.isPropertyAccessExpression(n)) {
      if (isNodes(n.expression) && ['embedding', 'embeddingText'].includes(n.name.text)) hit(n, `nodes.${n.name.text}`);
      if (n.name.text === 'nodes' && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'query') hit(n, 'db.query.nodes');
    }
    // getTableColumns(nodes), alias(nodes, …): ways around the two rules above
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ['getTableColumns', 'alias', 'aliasedTable'].includes(n.expression.text) && isNodes(n.arguments[0])) {
      hit(n, `${n.expression.text}(nodes)`);
    }
    if (ts.isImportSpecifier(n) && n.propertyName?.text === 'nodes') hit(n, 'nodes imported under another name');
    // Raw SQL: select * from nodes
    if (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) {
      const t = n.getText();
      if (/\b(select|returning)\s+(\w+\.)?\*/i.test(t) && /\bnodes\b/.test(t)) hit(n, 'raw SQL with * on nodes');
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function sourceFiles(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sourceFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [relative(SRC, p).split(sep).join('/')] : [];
  });
}

describe('nodeColumns', () => {
  it('is every column of nodes but the embedding and its text', () => {
    const { embedding, embeddingText, ...rest } = getTableColumns(nodes);
    expect(embedding).toBeDefined();
    expect(embeddingText).toBeDefined();
    expect(nodeColumns).toEqual(rest);
  });

  it('gives a row type without them, so reading one does not compile', () => {
    expectTypeOf<NodeRow>().not.toHaveProperty('embedding');
    expectTypeOf<NodeRow>().not.toHaveProperty('embeddingText');
    expectTypeOf<typeof nodeColumns>().not.toHaveProperty('embedding');
    expectTypeOf<typeof nodeColumns>().not.toHaveProperty('embeddingText');
    expectTypeOf<NodeRow>().toHaveProperty('text');
  });
});

describe('no read of whole node rows fetches the embedding', () => {
  const files = sourceFiles();

  it('in the server source — use db.select(nodeColumns) / .returning(nodeColumns)', () => {
    expect(files).toContain('db/nodes.ts');
    const found = files
      .filter((f) => f !== SCHEMA && !READS_EMBEDDING.includes(f))
      .flatMap((f) => findings(readFileSync(join(SRC, f), 'utf8'), f));
    expect(found).toEqual([]);
  });

  it('and the files that read it name the columns, never the whole row', () => {
    for (const f of READS_EMBEDDING) {
      const found = findings(readFileSync(join(SRC, f), 'utf8'), f);
      expect(found.length).toBeGreaterThan(0); // else it no longer belongs on the list
      expect(found.filter((x) => !/: nodes\.embedding(Text)?$/.test(x))).toEqual([]);
    }
  });

  it.each([
    'db.select().from(nodes)',
    'tx\n  .select()\n  .from(nodes)\n  .where(x)\n  .for("update")',
    'db.selectDistinct().from(schema.nodes)',
    'db.select().from(maps).innerJoin(nodes, x)',
    'db.select({ node: nodes, h: maps.h }).from(maps)',
    'db.select({ nodes }).from(maps)',
    'const q = db.select(); q.from(nodes)',
    'db.update(nodes).set(x).where(y).returning()',
    'tx.insert(nodes).values(x).returning()',
    'db.query.nodes.findMany()',
    'db.select({ e: nodes.embedding }).from(nodes)',
    'db.select(getTableColumns(nodes)).from(nodes)',
    'import { nodes as n } from "./schema.js"',
    'db.execute(sql`SELECT n.* FROM nodes n`)',
    'db.execute(sql`select * from ${nodes}`)',
  ])('catches %s', (code) => {
    expect(findings(code)).not.toEqual([]);
  });

  it.each([
    'db.select(nodeColumns).from(nodes)',
    'db.select({ id: nodes.id }).from(nodes)',
    'db.select({ node: nodeColumns }).from(nodes).innerJoin(maps, x)',
    'db.update(nodes).set(x).returning(nodeColumns)',
    'db.update(nodes).set(x)',
    'db.insert(maps).values(x).returning()',
    'db.select().from(maps)',
    'computeTree({ nodes })',
  ])('lets %s through', (code) => {
    expect(findings(code)).toEqual([]);
  });
});
