import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPromptTooLong, packBlocks, type Block } from '../../src/forms/llm/generation/context-budget';
import type { LiveKind, LiveObject } from '../../src/services/schema/live-objects';
import { changedInText, contextText, liveObjectsNamed, mentionedObjects, schemaContextBlocks, splitStatements, statementsFor, type LiveDb } from '../../src/forms/llm/generation/live-schema-context';

let nextId = 100;
const obj = (kind: LiveKind, name: string, schema = 'public'): LiveObject => ({ kind, name, schema, id: nextId++ });
/** a database with these objects; `types`: which type a table uses */
const db = (objects: LiveObject[], types: [string, LiveObject][] = []): LiveDb => ({
  label: 'test',
  async objects(schemas) { return objects.filter(o => schemas.includes(o.schema)); },
  async types(named) { return types.flatMap(([by, t]) => named.filter(n => n.name === by).map(n => ({ ...t, usedBy: n.id }))); },
  async usersOf(changed) { return types.filter(([, t]) => changed.some(c => c.id === t.id)).map(([by]) => objects.find(o => o.name === by)!); },
  async definitions(list) { return list.map(o => ({ ...o, ddl: `CREATE ${o.kind.toUpperCase()} ${o.schema}.${o.name} (id bigint);` })); },
});

test('objects named in a request: qualified names, and bare snake_case names in the default schema', () => {
  const objs = mentionedObjects('Insert into public.zp_lookup_data and read zap_runs; ignore dmcr.change_log', 'public');
  assert.deepEqual(objs.map(o => `${o.schema}.${o.name}`).sort(), ['public.zap_runs', 'public.zp_lookup_data']);
});

test('statements are split outside $$ bodies, strings and comments', () => {
  const sql = "CREATE FUNCTION f() RETURNS int AS $x$ SELECT 1; $x$ LANGUAGE sql;\n-- a; comment\nCOMMENT ON TABLE t IS 'a;b';";
  assert.equal(splitStatements(sql).length, 2);
});

test('only structure statements for the object are kept, not DMCR backups or data', () => {
  const sql = [
    'CREATE TABLE IF NOT EXISTS dmcr.bak_x AS SELECT code FROM public.zaps;',
    'CREATE TABLE IF NOT EXISTS public.zaps (id bigint PRIMARY KEY, name text);',
    "INSERT INTO public.zaps (name) VALUES ('a');",
    'ALTER TABLE public.zaps ADD COLUMN owner text;',
    'CREATE TABLE public.zaps_archive (id bigint);',
  ].join('\n');
  const got = statementsFor(sql, { schema: 'public', name: 'zaps' });
  assert.equal(got.length, 2);
  assert.match(got[0], /^CREATE TABLE IF NOT EXISTS public\.zaps \(/);
  assert.match(got[1], /^ALTER TABLE public\.zaps ADD COLUMN owner/);
});

test('context combines live DDL and the repository changes, in deploy order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmcr-ctx-'));
  fs.mkdirSync(path.join(dir, '001_create'));
  fs.writeFileSync(path.join(dir, '001_create', 'deploy.sql'), 'CREATE TABLE public.zap_runs (id bigint, duration_ms int);');
  fs.mkdirSync(path.join(dir, '002_types'));
  fs.writeFileSync(path.join(dir, '002_types', 'deploy.sql'), "ALTER TABLE public.zap_runs ADD COLUMN status text NOT NULL DEFAULT 'queued';");
  const ask = async (text: string) => contextText((await schemaContextBlocks(text, { defaultSchema: 'public', changesDir: dir, live: db([obj('table', 'zaps')]) })).blocks, 60000).text;
  const ctx = await ask('score public.zaps from public.zap_runs');
  assert.match(ctx, /LIVE DATABASE OBJECTS[\s\S]*public\.zaps \(table\)[\s\S]*CREATE TABLE public\.zaps/);
  assert.match(ctx, /-- 001_create\nCREATE TABLE public\.zap_runs[\s\S]*-- 002_types\nALTER TABLE public\.zap_runs ADD COLUMN status/);
  assert.equal(await ask('no objects here'), '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only real schemas qualify a name: file names, e.g., aliases are not schemas', () => {
  const objs = mentionedObjects('Fix deploy.sql and meta.json, e.g. r.zap_id from zap_runs r; also app.orders and public.customers', 'app', ['app', 'public', 'zp']);
  assert.deepEqual(objs.map(o => `${o.schema}.${o.name}`).sort(), ['app.orders', 'app.zap_runs', 'public.customers']);
});

test('every kind of object is found by its name, with or without an underscore, and the types a table uses come along', async () => {
  const status = obj('enum', 'order_status', 'shop');
  const all = [obj('table', 'orders', 'shop'), obj('function', 'discount', 'shop'), obj('function', 'discount', 'shop'), obj('procedure', 'archive', 'shop'), obj('sequence', 'ticket', 'shop'),
    obj('materialized view', 'totals', 'shop'), obj('domain', 'email', 'shop'), obj('table', 'Odd Names', 'shop'), obj('table', 'orders', 'public'), obj('table', 'spare', 'public'), status];
  const ctx = contextText((await schemaContextBlocks('insert into orders; call archive; use discount, ticket, totals, email, "Odd Names" and spare', { defaultSchema: 'shop', changesDir: null, live: db(all, [['orders', status]]) })).blocks, 60000).text;
  for (const want of ['shop.orders (table)', 'shop.archive (procedure)', 'shop.ticket (sequence)', 'shop.totals (materialized view)', 'shop.email (domain)', 'shop.Odd Names (table)', 'public.spare (table)', 'shop.order_status (enum, used by orders)']) assert.ok(ctx.includes(`-- ${want}`), want);
  assert.equal(ctx.split('-- shop.discount (function)').length, 3, 'both versions of the function');
  assert.ok(!ctx.includes('public.orders'), 'the environment schema hides public');
});

test('changing a type brings the tables that use it', async () => {
  const status = obj('enum', 'order_status', 'shop');
  const live = db([obj('table', 'orders', 'shop'), status], [['orders', status]]);
  const of = async (t: string) => (await schemaContextBlocks(t, { defaultSchema: 'shop', changesDir: null, live })).live.map(d => d.name);
  assert.deepEqual(await of("ALTER TYPE order_status ADD VALUE 'lost'"), ['order_status', 'orders']);
  assert.deepEqual(await of('what is order_status?'), ['order_status']);
});

test('a name counts as a word of its own, another schema only when it is said', () => {
  const all = [obj('table', 'orders', 'shop'), obj('table', 'orders', 'audit')];
  const named = (t: string) => liveObjectsNamed(t, all, 'shop', ['shop', 'public', 'audit']).map(o => `${o.schema}.${o.name}`);
  assert.deepEqual(named('alter orders'), ['shop.orders']);
  assert.deepEqual(named('alter audit.orders'), ['audit.orders']);
  assert.deepEqual(named('reorders and preorders'), []);
});

test('what the SQL changes goes first when there is little room, whole, and the rest is named', () => {
  assert.deepEqual([...changedInText('UPDATE orders SET a = 1; CREATE OR REPLACE FUNCTION shop.discount(x int) RETURNS int; ALTER TYPE order_status ADD VALUE $$x$$; SELECT * FROM customers')].sort(), ['discount', 'order_status', 'orders']);
  const b = (label: string, size: number, rank: number): Block => ({ section: 'S', label, rank, text: label + 'x'.repeat(size) });
  const got = packBlocks([b('read', 50, 1), b('huge', 500, 1), b('changed', 60, 0), b('small', 10, 1)], 150);
  assert.deepEqual(got.omitted, ['huge']);
  assert.match(got.text, /^S\nreadx{50}\n\nchangedx{60}\n\nsmallx{10}$/);
  const { text, omitted } = contextText([b('huge', 500, 0)], 100);
  assert.deepEqual(omitted, ['huge']);
  assert.match(text, /NOT INCLUDED, too long for this request: huge\. Do not guess/);
});

test('a database that cannot be read says why, and the repository still counts', async () => {
  const r = await schemaContextBlocks('alter orders', { defaultSchema: 'shop', changesDir: null, live: { ...db([]), objects: async () => { throw new Error('connection refused\nmore'); } } });
  assert.equal(r.readError, 'connection refused');
  assert.deepEqual(r.blocks, []);
});

test('the ways providers say the prompt is too long', () => {
  for (const m of ["[openai-adapter] chat failed 400: This model's maximum context length is 8192 tokens", 'prompt is too long: 210000 tokens > 200000 maximum', 'stream failed 400: {"code":"context_length_exceeded"}', 'Message exceeds token limit.', 'the request exceeds the available context size', 'chat failed 413: Payload Too Large']) assert.ok(isPromptTooLong(new Error(m)), m);
  for (const m of ['chat failed 401: bad key', 'fetch failed', 'chat failed 429: rate limit']) assert.ok(!isPromptTooLong(new Error(m)), m);
});
