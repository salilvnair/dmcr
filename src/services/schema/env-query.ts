/**
 * Read-only lookups on a DMCR Config environment's database that must not depend on one thing being set up: the
 * environment's database MCP server when it answers, else psql (which the runner needs anyway). The current
 * definition of a function a change replaces is read here: without it DMCR cannot write the change's revert.
 */
import { psqlRows } from '../runner/psql';
import { dmcrEnvConnUrl, dmcrEnvSchema } from '../mcp/server/env-ref';
import { tableDdlText, type ColumnDef } from './table-ddl';

export type EnvRows = { rows: Record<string, string | null>[]; via: string };

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

async function mcpRows(env: string, sql: string): Promise<EnvRows> {
  const { callDbCapability, dbServerForEnv } = await import('../mcp/agent/mcp-db-agent.js');
  const srv = dbServerForEnv(env);
  if (!srv) throw new Error('no database MCP server');
  const r = await Promise.race([
    callDbCapability('run_readonly_query', { sql, limit: 1000 }, srv.id, { quiet: true }),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 15_000)),
  ]);
  const { mcpLastError } = await import('../mcp/server/mcp.js');
  if (!r.success) throw new Error(mcpLastError(srv.id) ?? r.error ?? 'query failed');
  const d = r.data as { columns?: string[]; rows?: (string | null)[][]; error?: string } | null;
  if (!d || d.error || !Array.isArray(d.columns)) throw new Error(d?.error ?? 'unexpected answer');
  return { via: srv.name || srv.id, rows: (d.rows ?? []).map(row => Object.fromEntries(d.columns!.map((c, i) => [c, row[i]]))) };
}

/** The rows of one SELECT on `env`; throws why when neither the MCP server nor psql could read it. */
export async function envRows(env: string, sql: string): Promise<EnvRows> {
  const q = oneLine(sql);
  let mcpError = '';
  try { return await mcpRows(env, q); } catch (e) { mcpError = e instanceof Error ? e.message : String(e); }
  const url = await dmcrEnvConnUrl(env);
  if (!url) throw new Error(`${env} has no database in DMCR Config (${mcpError})`);
  const rows = await psqlRows(url, q, dmcrEnvSchema(env));
  return { via: env, rows: rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null || v === undefined ? null : String(v)]))) };
}

/** The rows of one SELECT as one JSON value: an MCP server gives 1,000 rows at most, and a wide table has more than you think. */
export async function envJson<T>(env: string, sql: string): Promise<{ rows: T[]; via: string }> {
  const r = await envRows(env, `SELECT coalesce(json_agg(t), '[]')::text AS j FROM (${sql}) t`);
  return { via: r.via, rows: JSON.parse(String(r.rows[0]?.j ?? '[]')) as T[] };
}

/** Every definition of that name: a function has one per signature (overloads), a view one, none when it is new. */
export async function currentDefinitions(env: string, schema: string, name: string, kind: 'function' | 'view'): Promise<{ ddls: string[]; via: string }> {
  const r = await envRows(env, kind === 'view'
    ? `SELECT 'CREATE OR REPLACE VIEW ' || n.nspname || '.' || quote_ident(c.relname) || ' AS' || chr(10) || pg_get_viewdef(c.oid, true) AS ddl
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${lit(schema)} AND lower(c.relname) = ${lit(name.toLowerCase())} AND c.relkind = 'v'`
    : `SELECT pg_get_functiondef(p.oid) AS ddl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = ${lit(schema)} AND lower(p.proname) = ${lit(name.toLowerCase())} AND p.prokind IN ('f', 'p') ORDER BY p.oid`);
  return { via: r.via, ddls: r.rows.map(x => String(x.ddl ?? '').trim()).filter(Boolean) };
}

export type TableInfo = {
  name: string;
  /** CREATE TABLE, its indexes and its triggers, as the table is now */
  ddl: string;
  columns: { name: string; type: string; notNull: boolean; def: string | null; /** the database fills it in: a default, an identity, a generated column */ filled: boolean }[];
};

const MAX_TABLES = 8;

/** What the named tables look like now. A name that is not a table there is left out; it may carry its own schema. */
export async function currentTables(env: string, schema: string, names: string[]): Promise<TableInfo[]> {
  const wanted = [...new Set(names.map(n => n.trim().replace(/"/g, '').toLowerCase()).filter(Boolean))].slice(0, MAX_TABLES);
  if (!wanted.length) return [];
  const which = wanted.map(n => {
    const [own, name] = n.includes('.') ? [n.slice(0, n.indexOf('.')), n.slice(n.indexOf('.') + 1)] : [schema, n];
    return `(n.nspname = ${lit(own === '${schema}' ? schema : own)} AND lower(c.relname) = ${lit(name)})`;
  }).join(' OR ');
  // in the order they were asked for
  const at = (t: TableInfo) => wanted.findIndex(n => n.split('.').pop() === t.name.toLowerCase());
  return (await readTables(env, which)).sort((a, b) => at(a) - at(b));
}

/** The tables `which` picks (a condition on pg_class c and its schema n), each as it is now. */
export async function readTables(env: string, which: string): Promise<(TableInfo & { id: number })[]> {
  const { rows } = await envJson<Record<string, string | null>>(env, `WITH t AS (SELECT c.oid, n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND (${which}))
    SELECT t.oid::bigint::text AS id, quote_ident(t.nspname) || '.' || quote_ident(t.relname) AS tbl, t.relname::text AS rel, 1 AS part, a.attnum::int AS pos, quote_ident(a.attname) AS name, format_type(a.atttypid, a.atttypmod) AS def,
      a.attnotnull::text AS notnull, pg_get_expr(d.adbin, d.adrelid) AS expr, CASE WHEN i.is_identity = 'YES' THEN i.identity_generation::text END AS identity, (i.is_generated = 'ALWAYS')::text AS generated
      FROM t JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      LEFT JOIN information_schema.columns i ON i.table_schema = t.nspname AND i.table_name = t.relname AND i.column_name = a.attname
    UNION ALL SELECT t.oid::bigint::text, '', '', 2, row_number() OVER (PARTITION BY t.oid ORDER BY k.contype, k.conname)::int, quote_ident(k.conname), pg_get_constraintdef(k.oid), NULL, NULL, NULL, NULL
      FROM t JOIN pg_constraint k ON k.conrelid = t.oid WHERE k.contype <> 'n'
    UNION ALL SELECT t.oid::bigint::text, '', '', 3, row_number() OVER (PARTITION BY t.oid ORDER BY x.indexrelid)::int, '', pg_get_indexdef(x.indexrelid), NULL, NULL, NULL, NULL
      FROM t JOIN pg_index x ON x.indrelid = t.oid WHERE NOT x.indisprimary AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = x.indexrelid)
    UNION ALL SELECT t.oid::bigint::text, '', '', 4, row_number() OVER (PARTITION BY t.oid ORDER BY g.tgname)::int, '', pg_get_triggerdef(g.oid), NULL, NULL, NULL, NULL
      FROM t JOIN pg_trigger g ON g.tgrelid = t.oid WHERE NOT g.tgisinternal
    ORDER BY 1, 4, 5`);
  const byTable = new Map<string, typeof rows>();
  for (const r of rows) byTable.set(String(r.id), [...(byTable.get(String(r.id)) ?? []), r]);
  const yes = (v: string | null) => /^t/i.test(v ?? '');
  const part = (own: typeof rows, n: string) => own.filter(r => String(r.part) === n);
  return [...byTable.entries()].map(([id, own]) => {
    const cols = part(own, '1');
    const defs = cols.map((r): ColumnDef => ({ name: String(r.name), type: String(r.def), notNull: yes(r.notnull), def: r.expr || null, identity: r.identity || null, generated: yes(r.generated) }));
    return {
      id: Number(id),
      name: String(cols[0]?.rel ?? ''),
      ddl: tableDdlText(String(cols[0]?.tbl ?? ''), defs, part(own, '2').map(r => ({ name: String(r.name), def: String(r.def) })), part(own, '3').map(r => String(r.def)), part(own, '4').map(r => String(r.def))),
      columns: defs.map(c => ({ name: c.name, type: c.type, notNull: c.notNull, def: c.def, filled: !!(c.def || c.identity || c.generated) })),
    };
  }).filter(t => t.ddl);
}

export type UpdateKind = 'routine' | 'view' | 'sequence' | 'table';
export type Updatable = { name: string; detail: string; /** a table's columns, in order */ columns?: string };

/** What there is to change in the environment's schema: functions and procedures, views, sequences or tables. */
export async function listUpdatable(env: string, schema: string, kind: UpdateKind): Promise<Updatable[]> {
  const ns = lit(schema);
  const r = await envRows(env, kind === 'routine'
    ? `SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS detail FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = ${ns} AND p.prokind IN ('f', 'p') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') ORDER BY 1, 2`
    : `SELECT c.relname AS name, ${kind === 'table' ? `(SELECT count(*)::text || CASE WHEN count(*) = 1 THEN ' column' ELSE ' columns' END FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)` : `''`} AS detail, ${kind === 'table' ? `(SELECT string_agg(a.attname, ', ' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)` : `''`} AS cols FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${ns} AND c.relkind IN (${kind === 'view' ? "'v'" : kind === 'sequence' ? "'S'" : "'r', 'p'"}) AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e') ORDER BY 1`);
  return r.rows.map(x => ({ name: String(x.name), detail: String(x.detail ?? ''), ...(x.cols ? { columns: String(x.cols) } : {}) }));
}

/** SQL to start from when changing that object: its current definition, or a statement with its current values. */
export async function updateTemplate(env: string, schema: string, kind: UpdateKind, name: string, detail: string, op: 'update' | 'delete' | 'alter' = 'update'): Promise<string> {
  const q = (n: string) => (/^[a-z_][a-z0-9_$]*$/.test(n) ? n : `"${n.replace(/"/g, '""')}"`);
  if (kind === 'routine') {
    const r = await envRows(env, `SELECT pg_get_functiondef(p.oid) AS ddl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ${lit(schema)} AND p.proname = ${lit(name)} AND pg_get_function_identity_arguments(p.oid) = ${lit(detail)} AND p.prokind IN ('f', 'p')`);
    if (!r.rows[0]?.ddl) throw new Error(`${name} is not there any more`);
    return `${String(r.rows[0].ddl).trim()};`;
  }
  if (kind === 'view') {
    const { ddls } = await currentDefinitions(env, schema, name, 'view');
    if (!ddls[0]) throw new Error(`${name} is not there any more`);
    return `${ddls[0].replace(/;?\s*$/, '')};`;
  }
  if (kind === 'sequence') {
    const r = await envRows(env, `SELECT increment_by::text AS increment_by, min_value::text AS min_value, max_value::text AS max_value, cache_size::text AS cache_size, cycle FROM pg_sequences WHERE schemaname = ${lit(schema)} AND sequencename = ${lit(name)}`);
    const s = r.rows[0];
    if (!s) throw new Error(`${name} is not there any more`);
    const cycle = /^t/i.test(String(s.cycle)) ? 'CYCLE' : 'NO CYCLE';
    return `ALTER SEQUENCE ${q(name)}\n  INCREMENT BY ${s.increment_by}\n  MINVALUE ${s.min_value}\n  MAXVALUE ${s.max_value}\n  CACHE ${s.cache_size}\n  ${cycle};`;
  }
  if (op === 'alter') return `ALTER TABLE ${q(name)}\n  `;
  const r = await envRows(env, `SELECT a.attname AS name, coalesce(a.attnum = ANY(i.indkey), false) AS pk FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary WHERE n.nspname = ${lit(schema)} AND c.relname = ${lit(name)} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`);
  if (!r.rows.length) throw new Error(`${name} is not there any more`);
  const pk = r.rows.filter(x => /^t/i.test(String(x.pk))).map(x => q(String(x.name)));
  const rest = r.rows.map(x => q(String(x.name))).filter(n => !pk.includes(n));
  const where = (pk.length ? pk : [rest[0]]).map(c => `${c} = `).join(' AND ');
  return op === 'delete' ? `DELETE FROM ${q(name)}\nWHERE ${where};` : `UPDATE ${q(name)}\nSET \nWHERE ${where};`;
}
