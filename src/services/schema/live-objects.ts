/**
 * Every object of an environment's database and what it looks like now, for the AI: tables (with their constraints,
 * indexes and triggers), views, materialized views, functions and procedures (every version of a name), sequences and
 * types. Two kinds of read-only query (env-query.ts), so it works the same with any database MCP server, or psql.
 */
import { envJson, readTables } from './env-query';

export type LiveKind = 'table' | 'view' | 'materialized view' | 'function' | 'procedure' | 'sequence' | 'enum' | 'domain' | 'composite type' | 'range type';
export type LiveObject = { kind: LiveKind; schema: string; name: string; id: number };
export type LiveDefinition = LiveObject & { ddl: string };

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const isType = (k: LiveKind) => k === 'enum' || k === 'domain' || k === 'composite type' || k === 'range type';
const TYPE_KIND = `CASE y.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' WHEN 'r' THEN 'range type' ELSE 'composite type' END`;
/** a type someone made: not a table's row type, not an array type */
const OWN_TYPE = `(y.typtype IN ('e', 'd', 'r') OR (y.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class r WHERE r.oid = y.typrelid AND r.relkind = 'c')))`;
/** not brought by an extension ('e'), nor made by PostgreSQL for another object ('i': a range type's constructors) */
const notExtension = (oid: string, kinds = `'e'`) => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = ${oid} AND d.deptype IN (${kinds}))`;

/** The names of everything in these schemas (what an extension brought is left out). */
export async function listLiveObjects(env: string, schemas: string[]): Promise<{ objects: LiveObject[]; via: string }> {
  const inSchemas = `n.nspname IN (${schemas.map(lit).join(', ')})`;
  const r = await envJson<LiveObject>(env, `SELECT CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' ELSE 'table' END AS kind, n.nspname::text AS schema, c.relname::text AS name, c.oid::bigint AS id
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${inSchemas} AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND ${notExtension('c.oid')}
    UNION ALL SELECT CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END, n.nspname::text, p.proname::text, p.oid::bigint
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${inSchemas} AND p.prokind IN ('f', 'p', 'w') AND ${notExtension('p.oid', `'e', 'i'`)}
    UNION ALL SELECT ${TYPE_KIND}, n.nspname::text, y.typname::text, y.oid::bigint
      FROM pg_type y JOIN pg_namespace n ON n.oid = y.typnamespace WHERE ${inSchemas} AND ${OWN_TYPE} AND ${notExtension('y.oid')}
    ORDER BY 2, 3, 4`);
  return { via: r.via, objects: r.rows };
}

/** The types the columns of these tables and the arguments of these functions are made of, and what those are made of. */
export async function typesUsedBy(env: string, objects: LiveObject[]): Promise<(LiveObject & { usedBy: number })[]> {
  const relations = objects.filter(o => o.kind === 'table' || o.kind === 'view' || o.kind === 'materialized view').map(o => o.id);
  const routines = objects.filter(o => o.kind === 'function' || o.kind === 'procedure').map(o => o.id);
  const types = objects.filter(o => isType(o.kind)).map(o => o.id);
  const ids = (list: number[]) => (list.length ? list.join(', ') : '0');
  if (!relations.length && !routines.length && !types.length) return [];
  const { rows } = await envJson<LiveObject & { used_by: number }>(env, `WITH RECURSIVE u(t, o) AS (
      SELECT s.t, s.o FROM (SELECT a.atttypid AS t, a.attrelid::bigint AS o FROM pg_attribute a WHERE a.attrelid IN (${ids(relations)}) AND a.attnum > 0 AND NOT a.attisdropped
        UNION ALL SELECT unnest(p.proargtypes::oid[] || coalesce(p.proallargtypes, '{}'::oid[]) || p.prorettype), p.oid::bigint FROM pg_proc p WHERE p.oid IN (${ids(routines)})
        UNION ALL SELECT y.oid, y.oid::bigint FROM pg_type y WHERE y.oid IN (${ids(types)})) s
      UNION SELECT x.t, u.o FROM u JOIN pg_type y ON y.oid = u.t CROSS JOIN LATERAL (
        SELECT y.typelem AS t WHERE y.typelem <> 0 AND y.typlen = -1 UNION ALL SELECT y.typbasetype WHERE y.typbasetype <> 0
        UNION ALL SELECT a.atttypid FROM pg_attribute a JOIN pg_class r ON r.oid = a.attrelid WHERE a.attrelid = y.typrelid AND r.relkind = 'c' AND a.attnum > 0 AND NOT a.attisdropped) x)
    SELECT ${TYPE_KIND} AS kind, n.nspname::text AS schema, y.typname::text AS name, y.oid::bigint AS id, min(u.o) AS used_by
      FROM u JOIN pg_type y ON y.oid = u.t JOIN pg_namespace n ON n.oid = y.typnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND ${OWN_TYPE} AND ${notExtension('y.oid')} GROUP BY 1, 2, 3, 4 ORDER BY 2, 3`);
  return rows.map(({ used_by, ...o }) => ({ ...o, usedBy: Number(used_by) })).filter(o => !types.includes(o.id));
}

/** The tables that have a column of one of these types (or an array of it): changing the type changes them. */
export async function tablesUsing(env: string, types: LiveObject[]): Promise<LiveObject[]> {
  const ids = types.filter(o => isType(o.kind)).map(o => o.id);
  if (!ids.length) return [];
  return (await envJson<LiveObject>(env, `SELECT DISTINCT 'table' AS kind, n.nspname::text AS schema, c.relname::text AS name, c.oid::bigint AS id FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type y ON y.oid = a.atttypid WHERE (y.oid IN (${ids.join(', ')}) OR (y.typelem IN (${ids.join(', ')}) AND y.typlen = -1)) AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 2, 3`)).rows;
}

/** The definition of each of these objects, in the order given; one that is gone by now is left out. */
export async function liveDefinitions(env: string, objects: LiveObject[]): Promise<LiveDefinition[]> {
  const ids = (pick: (k: LiveKind) => boolean) => objects.filter(o => pick(o.kind)).map(o => o.id).join(', ');
  const ddl = new Map<number, string>();
  const tables = ids(k => k === 'table');
  if (tables) for (const t of await readTables(env, `c.oid IN (${tables})`)) ddl.set(t.id, t.ddl);

  const name = `quote_ident(n.nspname) || '.' || quote_ident`;
  const parts: string[] = [];
  const relations = ids(k => k === 'view' || k === 'materialized view');
  if (relations) parts.push(`SELECT c.oid::bigint AS id, CASE c.relkind WHEN 'm' THEN 'CREATE MATERIALIZED VIEW ' ELSE 'CREATE OR REPLACE VIEW ' END || ${name}(c.relname) || ' AS' || chr(10) || rtrim(pg_get_viewdef(c.oid, true), '; ' || chr(10)) || ';'
      || coalesce((SELECT string_agg(chr(10) || pg_get_indexdef(x.indexrelid) || ';', '' ORDER BY x.indexrelid) FROM pg_index x WHERE x.indrelid = c.oid), '')
      || coalesce((SELECT string_agg(chr(10) || pg_get_triggerdef(g.oid) || ';', '' ORDER BY g.tgname) FROM pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal), '') AS ddl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid IN (${relations})`);
  const routines = ids(k => k === 'function' || k === 'procedure');
  if (routines) parts.push(`SELECT p.oid::bigint AS id, rtrim(pg_get_functiondef(p.oid), chr(10)) || ';' AS ddl FROM pg_proc p WHERE p.oid IN (${routines})`);
  const sequences = ids(k => k === 'sequence');
  if (sequences) parts.push(`SELECT c.oid::bigint AS id, 'CREATE SEQUENCE ' || ${name}(c.relname) || ' AS ' || format_type(s.seqtypid, NULL) || ' INCREMENT BY ' || s.seqincrement || ' MINVALUE ' || s.seqmin || ' MAXVALUE ' || s.seqmax
      || ' START WITH ' || s.seqstart || ' CACHE ' || s.seqcache || CASE WHEN s.seqcycle THEN ' CYCLE;' ELSE ' NO CYCLE;' END
      || coalesce((SELECT chr(10) || '-- owned by ' || quote_ident(t.relname) || '.' || quote_ident(a.attname) FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid WHERE d.objid = c.oid AND d.deptype IN ('a', 'i') LIMIT 1), '') AS ddl
    FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid IN (${sequences})`);
  const types = ids(isType);
  if (types) parts.push(`SELECT y.oid::bigint AS id, CASE y.typtype
      WHEN 'e' THEN 'CREATE TYPE ' || ${name}(y.typname) || ' AS ENUM (' || coalesce((SELECT string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = y.oid), '') || ');'
      WHEN 'd' THEN 'CREATE DOMAIN ' || ${name}(y.typname) || ' AS ' || format_type(y.typbasetype, y.typtypmod) || coalesce(' DEFAULT ' || y.typdefault, '') || CASE WHEN y.typnotnull THEN ' NOT NULL' ELSE '' END
        || coalesce((SELECT string_agg(' CONSTRAINT ' || quote_ident(k.conname) || ' ' || pg_get_constraintdef(k.oid), '' ORDER BY k.conname) FROM pg_constraint k WHERE k.contypid = y.oid AND k.contype <> 'n'), '') || ';'
      WHEN 'r' THEN 'CREATE TYPE ' || ${name}(y.typname) || ' AS RANGE (SUBTYPE = ' || (SELECT format_type(g.rngsubtype, NULL) FROM pg_range g WHERE g.rngtypid = y.oid) || ');'
      ELSE 'CREATE TYPE ' || ${name}(y.typname) || ' AS (' || coalesce((SELECT string_agg(quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = y.typrelid AND a.attnum > 0 AND NOT a.attisdropped), '') || ');' END AS ddl
    FROM pg_type y JOIN pg_namespace n ON n.oid = y.typnamespace WHERE y.oid IN (${types})`);
  if (parts.length) for (const r of (await envJson<{ id: number; ddl: string | null }>(env, parts.join(' UNION ALL '))).rows) if (r.ddl) ddl.set(Number(r.id), r.ddl);

  return objects.map(o => ({ ...o, ddl: (ddl.get(Number(o.id)) ?? '').trim() })).filter(o => o.ddl);
}
