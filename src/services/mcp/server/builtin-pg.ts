/**
 * DMCR's built-in PostgreSQL database server: the same tools and answers as pgsql_mcp (pgsql_mcp/app_mcp, Python),
 * inside the extension. Used when there is no Python, or the Python program does not start: nothing to install.
 * Read-only: every session has default_transaction_read_only on, and run_readonly_query runs ONE checked statement.
 *
 * Keep it in step with pgsql_mcp: test/scripts/mcp-parity.mjs compares the answers of the two.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client, types, type ClientConfig } from 'pg';
import { load as loadYaml } from 'js-yaml';
import { redactText } from '../../security/redact';
import { BUILTIN_TOOLS } from './builtin-pg-tools';
import { Db, explainDb } from './builtin-pg-db';
import Cursor = require('pg-cursor');
import { tableDdlText } from '../../schema/table-ddl';

type Args = Record<string, unknown>;
type Row = unknown[];
type DbObject = { schema: string; name: string; type: string; description: string | null };

const NEED_SCHEMA = "'schema' is required. Use the schema from the user's context — do NOT assume 'public'.";

// ── app_mcp.yaml / .json: which objects the tools show (same file as pgsql_mcp) ───────────

type Filter = { schemas: string[]; include: Record<string, string[]>; exclude: Record<string, string[]> };

const KINDS: Record<string, string> = { table: 'tables', view: 'views', function: 'functions', sequence: 'sequences', enum: 'enums' };

function wildcard(pattern: string): RegExp {
  const src = pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.').replace(/\[!/g, '[^');
  return new RegExp(`^${src}$`, process.platform === 'win32' ? 'is' : 's');
}

function loadFilter(explicit: string | undefined, cwd: string | undefined): Filter | null {
  const names = ['app_mcp.yaml', 'app_mcp.yml', 'app_mcp.json'];
  const places = explicit
    ? [path.resolve(cwd || process.cwd(), explicit)]
    : [...(cwd ? names.map(n => path.join(cwd, n)) : []), ...names.map(n => path.join(os.homedir(), `.${n}`))];
  const file = places.find(p => fs.existsSync(p));
  if (!file) return null;
  let data: Record<string, unknown>;
  // a file that limits what is shown and cannot be read must not mean "show everything"
  try {
    const text = fs.readFileSync(file, 'utf8');
    data = ((/\.ya?ml$/i.test(file) ? loadYaml(text) : JSON.parse(text)) ?? {}) as Record<string, unknown>;
  } catch (e) { throw new Error(`${file} could not be read: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`); }
  const list = (v: unknown) => v === null || v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)];
  const byKind = (v: unknown) => Object.fromEntries(Object.entries(KINDS).map(([k, plural]) => [k, list((v as Record<string, unknown> | null)?.[plural])]));
  return { schemas: Array.isArray(data.schemas) ? data.schemas.map(String) : [], include: byKind(data.include), exclude: byKind(data.exclude) };
}

function allowed(f: Filter | null, o: DbObject): boolean {
  if (!f) return true;
  if (f.schemas.length && !f.schemas.includes(o.schema)) return false;
  const hit = (patterns: string[] = []) => patterns.some(p => wildcard(p).test(`${o.schema}.${o.name}`) || wildcard(p).test(o.name));
  if (f.include[o.type]?.length && !hit(f.include[o.type])) return false;
  return !hit(f.exclude[o.type]);
}

// ── Reading the catalog ──────────────────────────────────────────────────────

const OWNED_BY = `
  SELECT c.relname::text, a.attname::text
  FROM pg_catalog.pg_depend d
  JOIN pg_catalog.pg_class s ON s.oid = d.objid
  JOIN pg_catalog.pg_namespace sn ON sn.oid = s.relnamespace
  JOIN pg_catalog.pg_class c ON c.oid = d.refobjid
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
  WHERE sn.nspname = $1 AND s.relname = $2 AND d.deptype = 'a'
  LIMIT 1`;

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const num = (v: unknown) => v === null || v === undefined ? null : Number(v);

async function listSchemas(db: Db): Promise<string[]> {
  return (await db.rows(`SELECT schema_name::text FROM information_schema.schemata
    WHERE schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast') ORDER BY information_schema.schemata.schema_name`)).map(r => String(r[0]));
}

async function listObjects(db: Db, schema: string): Promise<DbObject[]> {
  const out: DbObject[] = [];
  const add = (name: unknown, type: string) => out.push({ schema, name: String(name), type, description: null });
  // ordered by the catalog's own column (its collation), as pgsql_mcp does
  for (const [name, kind] of await db.rows('SELECT t.table_name::text, t.table_type::text FROM information_schema.tables t WHERE t.table_schema = $1 ORDER BY t.table_name', [schema])) add(name, kind === 'VIEW' ? 'view' : 'table');
  // information_schema does not know materialized views
  for (const [name] of await db.rows("SELECT c.relname::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'm' ORDER BY c.relname", [schema])) add(name, 'view');
  const functions = await db.rows("SELECT r.routine_name::text FROM information_schema.routines r WHERE r.routine_schema = $1 AND r.routine_type IN ('FUNCTION', 'PROCEDURE') ORDER BY r.routine_name", [schema]);
  for (const name of new Set(functions.map(r => r[0]))) add(name, 'function');
  for (const [name] of await db.rows('SELECT s.sequence_name::text FROM information_schema.sequences s WHERE s.sequence_schema = $1 ORDER BY s.sequence_name', [schema])) add(name, 'sequence');
  for (const [name] of await db.rows("SELECT t.typname::text FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typtype = 'e' ORDER BY t.typname", [schema])) add(name, 'enum');
  return out;
}

async function describeTable(db: Db, schema: string, name: string) {
  const at = [schema, name];
  let found = await db.rows(`SELECT column_name::text, data_type::text, is_nullable::text, column_default::text,
      ordinal_position::int, character_maximum_length::int, numeric_precision::int
    FROM information_schema.columns c WHERE table_schema = $1 AND table_name = $2 ORDER BY c.ordinal_position`, at);
  // a materialized view: information_schema does not list it
  const materialized = found.length ? [] : await db.rows(`SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), 'YES', NULL, a.attnum::int, NULL, NULL
    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'm' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, at);
  if (materialized.length) found = materialized;
  const columns = found
    .map(r => ({
      name: String(r[0]), data_type: String(r[1]), is_nullable: r[2] === 'YES', column_default: r[3] as string | null,
      ordinal_position: num(r[4]), character_maximum_length: num(r[5]), numeric_precision: num(r[6]),
    }));
  const constraints = (await db.rows(`
    SELECT tc.constraint_name::text, tc.constraint_type::text,
      array_agg(kcu.column_name::text ORDER BY kcu.ordinal_position) AS columns,
      pg_get_constraintdef(pgc.oid) AS definition, ccu.table_name::text AS foreign_table,
      array_agg(DISTINCT ccu.column_name::text) FILTER (WHERE tc.constraint_type = 'FOREIGN KEY') AS foreign_columns
    FROM information_schema.table_constraints tc
    JOIN pg_catalog.pg_constraint pgc ON pgc.conname = tc.constraint_name
      AND pgc.connamespace = (SELECT oid FROM pg_namespace WHERE nspname = tc.constraint_schema)
    LEFT JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_name = tc.constraint_name AND kcu.constraint_schema = tc.constraint_schema
    LEFT JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name AND ccu.constraint_schema = tc.constraint_schema
    WHERE tc.table_schema = $1 AND tc.table_name = $2
    GROUP BY tc.constraint_name, tc.constraint_type, pgc.oid, ccu.table_name
    ORDER BY tc.constraint_type, tc.constraint_name`, at))
    .map(r => ({
      // the joins repeat the columns of a key over several columns
      name: String(r[0]), type: String(r[1]), columns: [...new Set(r[2] as string[] | null ?? [])], definition: r[3] as string | null,
      foreign_table: r[4] as string | null, foreign_columns: (r[5] as string[] | null)?.length ? r[5] as string[] : null,
    }));
  const indexes = (await db.rows(`
    SELECT i.relname::text, array_agg(a.attname::text ORDER BY x.n) AS columns, ix.indisunique, ix.indisprimary,
      pg_get_indexdef(ix.indexrelid) AS definition
    FROM pg_catalog.pg_index ix
    JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
    JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS x(attnum, n)
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.attnum
    WHERE n.nspname = $1 AND t.relname = $2
    GROUP BY i.relname, ix.indisunique, ix.indisprimary, ix.indexrelid
    ORDER BY i.relname`, at))
    .map(r => ({ name: String(r[0]), columns: (r[1] as string[] | null) ?? [], is_unique: r[2] as boolean, is_primary: r[3] as boolean, definition: String(r[4]) }));
  const triggers = (await db.rows(`
    SELECT t.tgname::text, em.text AS event,
      CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' WHEN t.tgtype & 64 = 64 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
      p.proname::text, pg_get_triggerdef(t.oid) AS definition
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
    CROSS JOIN LATERAL (
      SELECT string_agg(CASE bit WHEN 4 THEN 'INSERT' WHEN 8 THEN 'DELETE' WHEN 16 THEN 'UPDATE' WHEN 32 THEN 'TRUNCATE' END, ' OR ') AS text
      FROM unnest(ARRAY[4,8,16,32]) AS bit WHERE t.tgtype & bit = bit
    ) em
    WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
    ORDER BY t.tgname`, at))
    .map(r => ({ name: String(r[0]), event: (r[1] as string | null) ?? '', timing: String(r[2]), function_name: String(r[3]), definition: String(r[4]) }));
  const cls = (await db.rows(`SELECT c.reltuples::bigint, obj_description(c.oid) FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`, at))[0];
  const kind = (await db.rows('SELECT table_type::text FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2', at))[0];
  return {
    schema, name, type: kind?.[0] === 'VIEW' || materialized.length ? 'view' : 'table', columns, constraints, indexes, triggers,
    row_estimate: cls ? Math.max(0, Number(cls[0])) : 0, description: (cls?.[1] as string | null) ?? null,
  };
}

async function describeFunction(db: Db, schema: string, name: string) {
  const r = (await db.rows(`
    SELECT p.proname::text, l.lanname::text, pg_get_function_result(p.oid), pg_get_function_identity_arguments(p.oid), pg_get_functiondef(p.oid),
      CASE p.provolatile WHEN 'v' THEN 'VOLATILE' WHEN 's' THEN 'STABLE' WHEN 'i' THEN 'IMMUTABLE' END, obj_description(p.oid)
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind <> 'a' ORDER BY p.oid LIMIT 1`, [schema, name]))[0] as (string | null)[] | undefined;
  return r ? { schema, name: r[0], language: r[1], return_type: r[2], arguments: r[3], body: r[4], volatility: r[5], description: r[6] } : null;
}

async function describeSequence(db: Db, schema: string, name: string) {
  const r = (await db.rows(`SELECT data_type::text, start_value::bigint, increment::bigint, minimum_value::bigint, maximum_value::bigint
    FROM information_schema.sequences WHERE sequence_schema = $1 AND sequence_name = $2`, [schema, name]))[0];
  if (!r) return null;
  let current: number | null = null;
  try { current = num((await db.rows(`SELECT last_value FROM ${ident(schema)}.${ident(name)}`))[0]?.[0]); } catch { /* no right to read it */ }
  const owned = (await db.rows(OWNED_BY, [schema, name]))[0];
  return {
    schema, name, data_type: String(r[0]), start_value: num(r[1]), increment: num(r[2]), min_value: num(r[3]), max_value: num(r[4]),
    current_value: current, owned_by: owned ? `${owned[0]}.${owned[1]}` : null,
  };
}

async function enumValues(db: Db, schema: string, name: string): Promise<string[]> {
  return (await db.rows(`SELECT e.enumlabel::text FROM pg_catalog.pg_enum e
    JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = $1 AND t.typname = $2 ORDER BY e.enumsortorder`, [schema, name])).map(r => String(r[0]));
}

async function getDdl(db: Db, schema: string, name: string, type: string): Promise<string> {
  const at = [schema, name];
  switch (type.toLowerCase()) {
    case 'table': {
      const cols = await db.rows(`
        SELECT quote_ident(a.attname), pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
          CASE WHEN i.is_identity = 'YES' THEN i.identity_generation::text END, coalesce(i.is_generated = 'ALWAYS', false),
          quote_ident(n.nspname) || '.' || quote_ident(c.relname)
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        LEFT JOIN information_schema.columns i ON i.table_schema = n.nspname AND i.table_name = c.relname AND i.column_name = a.attname
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`, at);
      if (!cols.length) return '';
      const constraints = await db.rows(`
        SELECT pg_get_constraintdef(c.oid), quote_ident(c.conname)
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = $1 AND r.relname = $2 AND c.contype <> 'n' ORDER BY c.contype, c.conname`, at);
      const indexes = await db.rows(`
        SELECT pg_get_indexdef(i.indexrelid)
        FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND NOT i.indisprimary
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = i.indexrelid)
        ORDER BY i.indexrelid`, at);
      const triggers = await db.rows(`
        SELECT pg_get_triggerdef(t.oid)
        FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal ORDER BY t.tgname`, at);
      return tableDdlText(String(cols[0][6]),
        cols.map(([col, dataType, notNull, def, identity, generated]) => ({
          name: String(col), type: String(dataType), notNull: !!notNull, def: def as string | null, identity: identity as string | null, generated: !!generated,
        })),
        constraints.map(([def, con]) => ({ name: String(con), def: String(def) })), indexes.map(([def]) => String(def)), triggers.map(([def]) => String(def)));
    }
    case 'view': {
      const r = (await db.rows(`SELECT pg_get_viewdef(c.oid, true), c.relkind::text FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('v', 'm')`, at))[0];
      return r?.[0] ? `CREATE ${r[1] === 'm' ? 'MATERIALIZED VIEW' : 'OR REPLACE VIEW'} ${schema}.${name} AS\n${String(r[0]).replace(/;\s*$/, '')};\n` : '';
    }
    case 'function': {
      // every version of the name: one per argument list
      const all = await db.rows(`SELECT pg_get_functiondef(p.oid) FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind <> 'a' ORDER BY p.oid`, at);
      return all.map(r => `${r[0]};\n`).join('\n');
    }
    case 'sequence': {
      const r = (await db.rows(`
        SELECT s.seqtypid::regtype::text, s.seqstart::text, s.seqincrement::text, s.seqmin::text, s.seqmax::text, s.seqcache::text, s.seqcycle
        FROM pg_catalog.pg_sequence s
        JOIN pg_catalog.pg_class c ON c.oid = s.seqrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2`, at))[0];
      if (!r) return '';
      const [dataType, start, inc, min, max, cache, cycle] = r;
      const owned = (await db.rows(OWNED_BY, at))[0];
      return [
        `CREATE SEQUENCE ${schema}.${name}`, ...(dataType !== 'bigint' ? [`    AS ${dataType}`] : []),
        `    INCREMENT BY ${inc}`, `    MINVALUE ${min}`, `    MAXVALUE ${max}`, `    START WITH ${start}`, `    CACHE ${cache}`,
        `    ${cycle ? 'CYCLE' : 'NO CYCLE'}`,
      ].join('\n') + ';\n' + (owned ? `\nALTER SEQUENCE ${schema}.${name} OWNED BY ${owned[0]}.${owned[1]};\n` : '');
    }
    case 'enum': {
      const values = await enumValues(db, schema, name);
      return values.length ? `CREATE TYPE ${schema}.${name} AS ENUM (${values.map(v => `'${v.replace(/'/g, "''")}'`).join(', ')});\n` : '';
    }
    default: return '';
  }
}

// ── One read-only query ──────────────────────────────────────────────────────

const READONLY_FIRST_WORDS = ['SELECT', 'WITH', 'EXPLAIN', 'SHOW', 'VALUES', 'TABLE'];
/** Functions that act on the server even inside a read-only transaction */
const BLOCKED_FUNCTIONS = /\b(pg_terminate_backend|pg_cancel_backend|pg_sleep\w*|set_config|pg_reload_conf|pg_rotate_logfile|pg_read_file|pg_read_binary_file|pg_ls_\w+|pg_stat_file|lo_\w+|dblink\w*|pg_advisory\w*|pg_switch_wal|pg_create_\w+|pg_drop_\w+|pg_promote|pg_logical_\w+|pg_replication_\w+|nextval|setval)\s*\(/i;
const MAX_ROWS = 1000;

/** The statement to run; throws the reason when it may not */
export function checkReadonlySql(sql: unknown): string {
  if (typeof sql !== 'string' || !sql.trim()) throw new Error("'sql' is required");
  const s = sql.trim().replace(/;+$/, '').trim();
  if (!READONLY_FIRST_WORDS.includes((s.split(/\s+/, 1)[0] ?? '').toUpperCase())) throw new Error(`Only read-only statements are allowed (${READONLY_FIRST_WORDS.join(', ')})`);
  const blocked = BLOCKED_FUNCTIONS.exec(s);
  if (blocked) throw new Error(`'${blocked[1]}' is not allowed in read-only exploration queries`);
  // PostgreSQL runs EXPLAIN ANALYZE CREATE TABLE … AS even in a read-only transaction
  if (/^EXPLAIN\b/i.test(s) && /\bCREATE\b/i.test(s)) throw new Error('EXPLAIN of a CREATE statement is not allowed in read-only exploration queries');
  return s;
}

// every value as PostgreSQL writes it; booleans as pgsql_mcp writes them
const asText = { getTypeParser: (oid: number) => oid === types.builtins.BOOL ? (v: string) => v === 't' ? 'True' : 'False' : (v: string) => v };

async function readonlyQuery(db: Db, sqlIn: unknown, limitIn: unknown) {
  const sql = checkReadonlySql(sqlIn);
  const n = Math.trunc(Number(limitIn ?? 100));
  if (!Number.isFinite(n)) throw new Error("'limit' must be an integer");
  const limit = Math.max(1, Math.min(n, MAX_ROWS));
  return db.run(async (c: Client) => {
    await c.query('BEGIN READ ONLY');
    try {
      await c.query("SET LOCAL statement_timeout = '10s'");
      // a cursor sends the statement alone (extended protocol: the server refuses a second command) and reads `limit` rows, no more
      const cur = c.query(new Cursor<Row>(sql, [], { rowMode: 'array', types: asText as unknown as ClientConfig['types'] } as never));
      const { columns, rows } = await new Promise<{ columns: string[]; rows: Row[] }>((resolve, reject) => {
        cur.read(limit, (err, got, result) => err ? reject(err) : resolve({ columns: (result?.fields ?? []).map(f => f.name), rows: got }));
      });
      await cur.close();
      return { columns, rows, row_count: rows.length, limit };
    } finally { await c.query('ROLLBACK').catch(() => { /* the connection is gone */ }); }
  });
}

// ── Comparing two databases ──────────────────────────────────────────────────

/** DDL with its own schema written as ${schema}, so the same object in zp_st and zp compares equal (also in a stored search_path) */
export function unqualify(ddl: string, schema: string): string {
  const esc = schema.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mark = '${schema}';
  return ddl
    .replace(new RegExp(`"${esc}"\\.`, 'g'), () => `${mark}.`)
    .replace(new RegExp(`(?<![\\w$"])${esc}\\.`, 'g'), () => `${mark}.`)
    .replace(/(\bSET\s+search_path\s*(?:TO|=)\s*)([^\n;]*)/gi, (_m, set: string, list: string) => set + list.replace(new RegExp(`(?<![\\w$])(['"]?)${esc}\\1(?![\\w$])`, 'g'), () => mark));
}

async function compareSchemas(left: Db, right: Db, schema: string, rightSchema: string, kinds: string[]) {
  const named = async (db: Db, s: string) => new Map((await listObjects(db, s)).filter(o => kinds.includes(o.type)).map(o => [o.name, o]));
  const l = await named(left, schema);
  const r = await named(right, rightSchema);
  const one = (s: string) => s.split(/\s+/).filter(Boolean).join(' ');
  const onlyLeft: object[] = [], onlyRight: object[] = [], drifted: object[] = [], same: object[] = [];
  for (const name of [...l.keys()].sort()) {
    const type = l.get(name)!.type;
    const leftDdl = await getDdl(left, schema, name, type);
    if (!r.has(name)) { onlyLeft.push({ name, type, schema, left_ddl: leftDdl }); continue; }
    const rightDdl = await getDdl(right, rightSchema, name, type);
    const [a, b] = rightSchema === schema ? [leftDdl, rightDdl] : [unqualify(leftDdl, schema), unqualify(rightDdl, rightSchema)];
    if (one(a) === one(b)) same.push({ name, type, schema });
    else drifted.push({ name, type, schema, left_ddl: leftDdl, right_ddl: rightDdl });
  }
  for (const name of [...r.keys()].sort()) if (!l.has(name)) onlyRight.push({ name, type: r.get(name)!.type, schema: rightSchema });
  return {
    schema, second_schema: rightSchema, object_types: kinds,
    summary: { only_in_source: onlyLeft.length, only_in_target: onlyRight.length, drifted: drifted.length, in_sync: same.length, total_compared: drifted.length + same.length },
    only_in_source: onlyLeft, only_in_target: onlyRight, drifted, in_sync: same,
  };
}

// ── The server ───────────────────────────────────────────────────────────────

export class BuiltinPgServer {
  private readonly db: Db;
  private readonly filter: Filter | null;
  /** objects switched on for AI context, "schema.type.name" */
  private readonly enabled = new Set<string>();

  constructor(url: string, private readonly opts: { pgOptions?: string; config?: string; cwd?: string } = {}) {
    this.db = new Db(url, opts.pgOptions);
    this.filter = loadFilter(opts.config, opts.cwd);
  }

  close(): void { this.db.close(); }

  /** The answer to one MCP request (tools/list, tools/call), in the shape a stdio server gives it */
  async rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method === 'tools/list') return { tools: BUILTIN_TOOLS };
    if (method !== 'tools/call') return {};
    let answer: unknown;
    try { answer = await this.call(String(params.name), (params.arguments ?? {}) as Args); }
    catch (e) { answer = { error: redactText(explainDb(e).message) }; }
    return { content: [{ type: 'text', text: JSON.stringify(answer, null, 2) }], isError: false };
  }

  private enabledList() {
    return [...this.enabled].sort().map(k => { const [schema, type, ...name] = k.split('.'); return { schema, type, name: name.join('.') }; });
  }

  private async call(tool: string, args: Args): Promise<unknown> {
    const { db, filter } = this;
    const schema = args.schema ? String(args.schema) : '';
    const name = String(args.name ?? '');
    switch (tool) {
      case 'discover_schemas': {
        const all = await listSchemas(db);
        return { schemas: filter?.schemas.length ? all.filter(s => filter.schemas.includes(s)) : all };
      }
      case 'discover_objects': {
        if (!schema) return { error: "'schema' is required. Call discover_schemas first to see available schemas, then pass the correct schema name from the user's context." };
        if (filter?.schemas.length && !filter.schemas.includes(schema)) return { schema, object_count: 0, objects: [], filtered: true, reason: `Schema '${schema}' not in allowed list` };
        const objects = (await listObjects(db, schema)).filter(o => allowed(filter, o));
        return { schema, object_count: objects.length, objects };
      }
      case 'describe_table': return schema ? describeTable(db, schema, name) : { error: NEED_SCHEMA };
      case 'describe_function': return schema ? (await describeFunction(db, schema, name)) ?? { error: `Function '${schema}.${name}' not found` } : { error: NEED_SCHEMA };
      case 'describe_sequence': return schema ? (await describeSequence(db, schema, name)) ?? { error: `Sequence '${schema}.${name}' not found` } : { error: NEED_SCHEMA };
      case 'get_ddl': {
        if (!schema) return { error: NEED_SCHEMA };
        const type = String(args.object_type ?? 'table');
        return { schema, name, object_type: type, ddl: await getDdl(db, schema, name, type) };
      }
      case 'run_readonly_query': return readonlyQuery(db, args.sql, args.limit);
      case 'enable_objects':
      case 'disable_objects': {
        for (const o of (args.objects ?? []) as { schema?: string; type: string; name: string }[]) {
          if (!o.schema) return { error: "Each object must include 'schema'. Do not assume 'public'." };
          const key = `${o.schema}.${o.type}.${o.name}`;
          if (tool === 'enable_objects') this.enabled.add(key); else this.enabled.delete(key);
        }
        return { enabled_count: this.enabled.size, enabled: this.enabledList() };
      }
      case 'list_enabled': return { enabled_count: this.enabled.size, enabled: this.enabledList() };
      case 'enable_all_in_schema': {
        if (!schema) return { error: NEED_SCHEMA };
        const objects = await listObjects(db, schema);
        for (const o of objects) this.enabled.add(`${o.schema}.${o.type}.${o.name}`);
        return { enabled_count: this.enabled.size, schema, objects_enabled: objects.length };
      }
      case 'get_enabled_context': return this.enabledContext();
      case 'compare_schemas': {
        if (!args.second_conn) return { error: "'second_conn' is required — provide the connection string for the target database" };
        const left = schema || 'public';
        const right = String(args.second_schema || left);
        // the first database's options name its own schema: with them, every name in the second one reads back as
        // shop.orders_id_seq instead of orders_id_seq, and equal tables look changed
        const second = new Db(String(args.second_conn), this.opts.pgOptions?.replace(`search_path=${left},`, () => `search_path=${right},`));
        try { return await compareSchemas(db, second, left, right, (args.object_types as string[] | undefined) ?? ['table', 'view', 'function']); }
        finally { second.close(); }
      }
      default: return { error: `Unknown tool: ${tool}` };
    }
  }

  /** What the enabled objects look like, as text for a prompt */
  private async enabledContext() {
    const list = this.enabledList();
    if (!list.length) return { context: '', object_count: 0, message: 'No objects enabled. Use enable_objects or enable_all_in_schema first.' };
    const out: string[] = [];
    let tables = 0, functions = 0;
    for (const { schema, type, name } of list) {
      if (type === 'table' || type === 'view') {
        const d = await describeTable(this.db, schema, name);
        const cols = d.columns.map(c => `${c.name} ${c.data_type}${c.is_nullable ? '?' : ''}${c.column_default ? ` DEFAULT ${c.column_default}` : ''}`).join(', ');
        const pk = d.constraints.filter(c => c.type === 'PRIMARY KEY').flatMap(c => c.columns);
        const fks = d.constraints.filter(c => c.type === 'FOREIGN KEY').map(c => `FK(${c.columns.join(', ')} -> ${c.foreign_table})`);
        const idx = d.indexes.filter(i => !i.is_primary).map(i => i.name);
        out.push(`-- ${type.toUpperCase()}: ${schema}.${name} (~${d.row_estimate} rows)${pk.length ? ` PK(${pk.join(', ')})` : ''}${fks.length ? ` ${fks.join(' ')}` : ''}${idx.length ? ` IDX(${idx.join(', ')})` : ''}\n-- Columns: ${cols}${d.description ? `\n-- Comment: ${d.description}` : ''}`);
        tables++;
      } else if (type === 'function') {
        const f = await describeFunction(this.db, schema, name);
        if (!f) continue;
        out.push(`-- FUNCTION: ${schema}.${name}(${f.arguments}) -> ${f.return_type ?? 'void'} [${f.language}, ${f.volatility}]${f.description ? `\n-- Comment: ${f.description}` : ''}`);
        functions++;
      } else if (type === 'sequence') {
        const s = await describeSequence(this.db, schema, name);
        if (s) out.push(`-- SEQUENCE: ${schema}.${name} (${s.data_type}, inc=${s.increment})${s.owned_by ? ` owned by ${s.owned_by}` : ''}`);
      } else if (type === 'enum') {
        const values = await enumValues(this.db, schema, name);
        if (values.length) out.push(`-- ENUM: ${schema}.${name} = (${values.join(', ')})`);
      }
    }
    return { context: out.join('\n\n'), object_count: list.length, tables, functions };
  }
}
