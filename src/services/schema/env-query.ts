/**
 * Read-only lookups on a DMCR Config environment's database that must not depend on one thing being set up: the
 * environment's database MCP server when it answers, else psql (which the runner needs anyway). The current
 * definition of a function a change replaces is read here: without it DMCR cannot write the change's revert.
 */
import { psqlRows } from '../runner/psql';
import { dmcrEnvConnUrl, dmcrEnvSchema } from '../mcp/server/env-ref';

export type EnvRows = { rows: Record<string, string | null>[]; via: string };

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

async function mcpRows(env: string, sql: string): Promise<EnvRows> {
  const { callDbCapability, dbServerForEnv } = await import('../mcp/agent/mcp-db-agent.js');
  const srv = dbServerForEnv(env);
  if (!srv) throw new Error('no database MCP server');
  const r = await Promise.race([
    callDbCapability('run_readonly_query', { sql, limit: 1000 }, srv.id),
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

/** Every definition of that name: a function has one per signature (overloads), a view one, none when it is new. */
export async function currentDefinitions(env: string, schema: string, name: string, kind: 'function' | 'view'): Promise<{ ddls: string[]; via: string }> {
  const r = await envRows(env, kind === 'view'
    ? `SELECT 'CREATE OR REPLACE VIEW ' || n.nspname || '.' || quote_ident(c.relname) || ' AS' || chr(10) || pg_get_viewdef(c.oid, true) AS ddl
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${lit(schema)} AND lower(c.relname) = ${lit(name.toLowerCase())} AND c.relkind = 'v'`
    : `SELECT pg_get_functiondef(p.oid) AS ddl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = ${lit(schema)} AND lower(p.proname) = ${lit(name.toLowerCase())} AND p.prokind IN ('f', 'p') ORDER BY p.oid`);
  return { via: r.via, ddls: r.rows.map(x => String(x.ddl ?? '').trim()).filter(Boolean) };
}

export type UpdateKind = 'routine' | 'view' | 'sequence' | 'table';
export type Updatable = { name: string; detail: string };

/** What there is to change in the environment's schema: functions and procedures, views, sequences or tables. */
export async function listUpdatable(env: string, schema: string, kind: UpdateKind): Promise<Updatable[]> {
  const ns = lit(schema);
  const r = await envRows(env, kind === 'routine'
    ? `SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS detail FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = ${ns} AND p.prokind IN ('f', 'p') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') ORDER BY 1, 2`
    : `SELECT c.relname AS name, '' AS detail FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${ns} AND c.relkind IN (${kind === 'view' ? "'v'" : kind === 'sequence' ? "'S'" : "'r', 'p'"}) AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e') ORDER BY 1`);
  return r.rows.map(x => ({ name: String(x.name), detail: String(x.detail ?? '') }));
}

/** SQL to start from when changing that object: its current definition, or a statement with its current values. */
export async function updateTemplate(env: string, schema: string, kind: UpdateKind, name: string, detail: string, op: 'update' | 'delete' = 'update'): Promise<string> {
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
  const r = await envRows(env, `SELECT a.attname AS name, coalesce(a.attnum = ANY(i.indkey), false) AS pk FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary WHERE n.nspname = ${lit(schema)} AND c.relname = ${lit(name)} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`);
  if (!r.rows.length) throw new Error(`${name} is not there any more`);
  const pk = r.rows.filter(x => /^t/i.test(String(x.pk))).map(x => q(String(x.name)));
  const rest = r.rows.map(x => q(String(x.name))).filter(n => !pk.includes(n));
  const where = (pk.length ? pk : [rest[0]]).map(c => `${c} = `).join(' AND ');
  const columns = `-- columns: ${[...pk, ...rest].join(', ')}`;
  return op === 'delete' ? `${columns}\nDELETE FROM ${q(name)}\nWHERE ${where};` : `${columns}\nUPDATE ${q(name)}\nSET \nWHERE ${where};`;
}
