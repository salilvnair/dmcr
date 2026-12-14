/**
 * Real definitions of the objects a request talks about, for the generation prompt.
 *
 * Without this the model only saw the request text and guessed column names and types.
 * Two sources, because a database often lags the repository:
 *   1. the live database: every object the request names, and the types they use (services/schema/live-objects.ts);
 *   2. the repository's change folders: the statements that create or alter the object, in deploy
 *      order - the schema as it will be once pending changes are applied (on a fresh test database
 *      that is the only place the object exists yet).
 */
import * as fs from 'fs';
import * as path from 'path';
import { resolvePlaceholders } from '../../../services/schema/placeholders';
import { compareChangeIds } from '../../../storage/change-order';
import { tablesChangedBy } from '../../../services/schema/sql-tables';
import type { LiveDefinition, LiveObject } from '../../../services/schema/live-objects';
import { omittedNote, packBlocks, type Block } from './context-budget';

type Obj = { schema: string; name: string };

const FILE_EXT = /^(sql|json|md|txt|log|cfg|ini|ts|tsx|js|py|sh|ps1|yml|yaml|csv|xml|html)$/;

/**
 * schema.name and bare snake_case names mentioned in the request (bare ones get the default schema).
 * With knownSchemas, a qualified name counts only when its schema is one of them: deploy.sql, e.g.,
 * r.zap_id (an alias) are not schemas, and each one used to cost a database lookup that timed out.
 */
export function mentionedObjects(text: string, defaultSchema: string, knownSchemas?: string[]): Obj[] {
  const out = new Map<string, Obj>();
  const lower = text.toLowerCase();
  const known = knownSchemas ? new Set(knownSchemas.map(x => x.toLowerCase()).filter(Boolean)) : null;
  for (const m of lower.matchAll(/\b([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\b/g)) {
    if (m[1] === 'dmcr' || FILE_EXT.test(m[2])) continue;
    if (known && !known.has(m[1])) continue;
    out.set(`${m[1]}.${m[2]}`, { schema: m[1], name: m[2] });
  }
  const qualifiedNames = new Set([...out.values()].map(o => o.name));
  for (const m of lower.matchAll(/(?<![.\w])([a-z][a-z0-9]*_[a-z0-9_]+)\b/g)) {
    if (qualifiedNames.has(m[1])) continue;
    const key = `${defaultSchema}.${m[1]}`;
    if (!out.has(key)) out.set(key, { schema: defaultSchema, name: m[1] });
  }
  return [...out.values()];
}

/** Split SQL into statements, keeping $tag$ bodies, quoted strings and comments intact. */
export function splitStatements(sql: string): string[] {
  const out: string[] = []; let cur = ''; let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') { const j = sql.indexOf('\n', i); const end = j < 0 ? sql.length : j; cur += sql.slice(i, end); i = end; continue; }
    if (ch === '/' && sql[i + 1] === '*') { const j = sql.indexOf('*/', i + 2); const end = j < 0 ? sql.length : j + 2; cur += sql.slice(i, end); i = end; continue; }
    if (ch === "'") { let j = i + 1; while (j < sql.length) { if (sql[j] === "'" && sql[j + 1] === "'") { j += 2; continue; } if (sql[j] === "'") break; j++; } cur += sql.slice(i, j + 1); i = j + 1; continue; }
    if (ch === '$') { const m = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i)); if (m) { const j = sql.indexOf(m[0], i + m[0].length); const end = j < 0 ? sql.length : j + m[0].length; cur += sql.slice(i, end); i = end; continue; } }
    if (ch === ';') { if (cur.trim()) out.push(cur.trim() + ';'); cur = ''; i++; continue; }
    cur += ch; i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Words of the request that are the name of something in `names` (orders, customers): a name needs no underscore to count. `public.orders` is not the word orders. */
export function namedInText(text: string, names: Iterable<string>): string[] {
  const words = new Set(text.toLowerCase().match(/(?<![.\w$])[a-z_][\w$]*/g) ?? []);
  return [...names].filter(n => words.has(n.toLowerCase()));
}

/** What the change folders create: a request may name one that is not deployed yet. */
function repoObjectNames(changesDir: string): string[] {
  const out = new Set<string>();
  try {
    for (const d of fs.readdirSync(changesDir).filter(x => /^\d+_/.test(x))) {
      let sql = '';
      try { sql = stripComments(fs.readFileSync(path.join(changesDir, d, 'deploy.sql'), 'utf8')); } catch { continue; }
      for (const m of sql.matchAll(/\bcreate\s+(?:or\s+replace\s+)?(?:unlogged\s+)?(?:materialized\s+)?(?:table|view|function|procedure|sequence|type|domain)\s+(?:if\s+not\s+exists\s+)?(?:(?:"?[\w$]+"?|\$\{\w+\})\s*\.\s*)?"?([a-z_][\w$]*)"?/gi)) out.add(m[1].toLowerCase());
    }
  } catch { /* no changes folder */ }
  return [...out];
}

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\r\n]*/g, ' ').trim();

/** Structure statements in one deploy.sql that define or change `o` (not DMCR's own dmcr.* bookkeeping). */
export function statementsFor(sql: string, o: Obj, home = 'public'): string[] {
  const nameRx = new RegExp(`(^|[^\\w.])("?${o.schema}"?\\.)?"?${o.name}"?(?![\\w])`, 'i');
  const qualifiedRx = new RegExp(`"?${o.schema}"?\\."?${o.name}"?(?![\\w])`, 'i');
  return splitStatements(sql).filter(st => {
    const t = stripComments(st);
    if (!/^(CREATE|ALTER|COMMENT|GRANT|REVOKE|DROP)\b/i.test(t)) return false;
    if (/^(CREATE\s+(UNLOGGED\s+)?TABLE|ALTER\s+TABLE|DROP\s+TABLE)\s+(IF\s+(NOT\s+)?EXISTS\s+)?"?dmcr"?\./i.test(t)) return false;
    // the object itself must be named: schema-qualified, or without a schema when it is in the home schema
    // (the environment's schema, which is every session's search_path; public before that)
    return qualifiedRx.test(t) || ((o.schema === home || o.schema === 'public') && nameRx.test(t));
  }).map(stripComments);
}

/** Pending/applied structure of the mentioned objects from the change folders, one entry per change, in deploy order. */
function repoBlocks(changesDir: string, objs: Obj[], placeholders: Record<string, string | undefined>, home: string): { change: string; sql: string; objects: Obj[] }[] {
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(changesDir).filter(d => /^\d+_/.test(d)).sort(compareChangeIds); } catch { return []; }
  const out: { change: string; sql: string; objects: Obj[] }[] = [];
  for (const d of dirs) {
    let sql = '';
    try { sql = resolvePlaceholders(fs.readFileSync(path.join(changesDir, d, 'deploy.sql'), 'utf8'), placeholders); } catch { continue; }
    const hits = new Set<string>();
    const objects: Obj[] = [];
    for (const o of objs) {
      const own = statementsFor(sql, o, home);
      if (own.length) objects.push(o);
      for (const st of own) hits.add(st);
    }
    if (hits.size) out.push({ change: d, sql: [...hits].join('\n\n'), objects });
  }
  return out;
}

/** The generation environment's database (src/services/schema/live-objects.ts does the reading). */
export interface LiveDb {
  label: string;
  /** everything in these schemas; throws when the database cannot be read */
  objects(schemas: string[]): Promise<LiveObject[]>;
  /** the types these objects are made of: an enum's values matter to whoever writes the table's rows */
  types(objects: LiveObject[]): Promise<(LiveObject & { usedBy: number })[]>;
  /** the tables with a column of one of these types */
  usersOf(types: LiveObject[]): Promise<LiveObject[]>;
  definitions(objects: LiveObject[]): Promise<LiveDefinition[]>;
}

export type ContextOptions = {
  defaultSchema: string;
  changesDir: string | null;
  live: LiveDb | null;
  placeholders?: Record<string, string | undefined>;
  knownSchemas?: string[];
};

const CHANGED_OBJECT = /\b(?:create|alter|drop)\s+(?:or\s+replace\s+)?(?:materialized\s+view|function|procedure|view|sequence|type|domain)\s+(?:if\s+(?:not\s+)?exists\s+)?((?:(?:"[^"]+"|\$\{\w+\}|[\w$]+)\s*\.\s*)?(?:"[^"]+"|[\w$]+))/gi;

/** Names (lower case, no schema) of what the SQL in a request changes: these matter most when there is little room. */
export function changedInText(text: string): Set<string> {
  const bare = (n: string) => (n.split('.').pop() ?? n).trim().replace(/"/g, '').toLowerCase();
  return new Set([...tablesChangedBy(text).map(bare), ...[...text.matchAll(CHANGED_OBJECT)].map(m => bare(m[1]))]);
}

/** Which of the database's objects a text names: schema.name, or the name alone for one in the first schema (then public). */
export function liveObjectsNamed(text: string, all: LiveObject[], home: string, knownSchemas: string[]): LiveObject[] {
  const lower = text.toLowerCase();
  const qualified = new Set(mentionedObjects(text, home, knownSchemas).filter(o => new RegExp(`\\b${o.schema}\\.${o.name}\\b`, 'i').test(text)).map(o => `${o.schema}.${o.name}`));
  const words = new Map<string, number>();
  for (const m of lower.matchAll(/(?<![.\w$])[a-z_][\w$]*/g)) if (!words.has(m[0])) words.set(m[0], m.index);
  // a name that is not one plain word ("Odd Names") counts when the text holds it
  const at = (name: string) => words.get(name) ?? (/^[a-z_][\w$]*$/.test(name) ? -1 : lower.indexOf(name));
  const inHome = new Set(all.filter(o => o.schema === home).map(o => o.name.toLowerCase()));
  return all.map(o => ({ o, name: o.name.toLowerCase() }))
    .map(({ o, name }) => ({ o, pos: qualified.has(`${o.schema.toLowerCase()}.${name}`) ? Math.max(0, lower.indexOf(`${o.schema.toLowerCase()}.${name}`))
      : o.schema === home || (o.schema === 'public' && !inHome.has(name)) ? at(name) : -1 }))
    .filter(x => x.pos >= 0).sort((a, b) => a.pos - b.pos).map(x => x.o);
}

/**
 * The definitions a request is about, as blocks for packBlocks: what the live database has (with the types those objects
 * use), and what the repository's changes do to them. Empty when nothing the request names is known.
 */
export async function schemaContextBlocks(request: string, o: ContextOptions): Promise<{ blocks: Block[]; live: LiveDefinition[]; /** why the database could not be read */ readError?: string }> {
  const home = o.defaultSchema || 'public';
  const known = o.knownSchemas ?? [home, 'public'];
  const changed = changedInText(request);
  const rankOf = (name: string) => (changed.has(name.toLowerCase()) ? 0 : 1);
  const blocks: Block[] = [];
  let defs: LiveDefinition[] = [];
  let readError: string | undefined;
  const failed = (e: unknown): never[] => { readError ??= (e instanceof Error ? e.message : String(e)).split('\n')[0]; return []; };

  if (o.live) {
    const all = await o.live.objects([...new Set([home, 'public', ...known])]).catch(failed);
    const named = liveObjectsNamed(request, all, home, known);
    // changing a type changes the tables that use it
    const changedTypes = named.filter(n => /^(?:enum|domain|composite type|range type)$/.test(n.kind) && changed.has(n.name.toLowerCase()));
    if (changedTypes.length) for (const t of await o.live.usersOf(changedTypes).catch(failed)) if (!named.some(n => n.id === t.id)) named.push(t);
    const types = (named.length ? await o.live.types(named).catch(failed) : []).filter(t => !named.some(n => n.id === t.id));
    defs = named.length ? await o.live.definitions([...named, ...types]).catch(failed) : [];
    const parent = new Map(types.map(t => [t.id, named.find(n => n.id === t.usedBy)]));
    for (const d of defs) {
      // a type goes with what uses it: the table says order_status, the type says which values there are
      const owner = parent.get(d.id);
      blocks.push({
        section: `LIVE DATABASE OBJECTS (read now from ${o.live.label}; this is the exact current definition):`,
        text: `-- ${d.schema}.${d.name} (${d.kind}${owner ? `, used by ${owner.name}` : ''})\n${d.ddl}`, label: `${d.name} (${d.kind})`, where: d.schema, rank: rankOf(owner?.name ?? d.name),
      });
    }
  }

  if (o.changesDir) {
    const isLive = new Set(defs.map(d => `${d.schema}.${d.name}`.toLowerCase()));
    const objs = mentionedObjects(request, home, known);
    const add = (schema: string, name: string) => { if (!objs.some(x => x.schema === schema && x.name === name)) objs.push({ schema, name }); };
    for (const name of namedInText(request, repoObjectNames(o.changesDir))) add(home, name);
    // a plain word that is also the name of a function or type (note, status) would match half the folder: its definition is enough
    for (const d of defs) if (d.kind === 'table' || d.name.includes('_')) add(d.schema.toLowerCase(), d.name.toLowerCase());
    for (const c of repoBlocks(o.changesDir, objs, o.placeholders ?? {}, home)) {
      // the only place that has it yet, or the history of something the database shows already
      const onlyHere = c.objects.filter(x => !isLive.has(`${x.schema}.${x.name}`.toLowerCase()));
      blocks.push({
        section: 'CHANGES IN THIS REPOSITORY THAT CREATE OR ALTER THESE OBJECTS (in deploy order; together they are the schema as it will be once all pending changes are applied, and the live database may not have them yet):',
        text: `-- ${c.change}\n${c.sql}`, label: `change ${c.change}`, rank: onlyHere.length ? Math.min(...onlyHere.map(x => rankOf(x.name))) : 2,
      });
    }
  }
  return { blocks, live: defs, ...(readError ? { readError } : {}) };
}

const CONTEXT_HEAD = '\n\nOBJECT DEFINITIONS - use these exact names, columns, types and enum values; do not guess:\n';

/** The blocks that fit in `limit` characters, as text for the prompt, and the names of those that did not. */
export function contextText(blocks: Block[], limit: number): { text: string; omitted: string[] } {
  if (!blocks.length) return { text: '', omitted: [] };
  const { text, omitted, where } = packBlocks(blocks, limit);
  return { text: `${text ? CONTEXT_HEAD + text : ''}${omittedNote(omitted, where)}`, omitted };
}
