import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BuiltinPgServer, checkReadonlySql, unqualify } from '../../src/services/mcp/server/builtin-pg';

const ask = async (s: BuiltinPgServer, name: string, args: Record<string, unknown> = {}) => {
  const r = await s.rpc('tools/call', { name, arguments: args }) as { content: { text: string }[] };
  return JSON.parse(r.content[0].text) as Record<string, unknown>;
};

test('read-only queries: reads run, anything that acts is refused', () => {
  assert.equal(checkReadonlySql('  SELECT 1;; '), 'SELECT 1');
  for (const ok of ['with a as (select 1) select * from a', 'SHOW server_version', 'VALUES (1)', 'TABLE t', 'EXPLAIN SELECT 1']) assert.doesNotThrow(() => checkReadonlySql(ok), ok);
  for (const no of [
    '', 'DELETE FROM t', 'CREATE TABLE t(a int)', 'SELECT pg_sleep(1)', "SELECT nextval('s')", 'SELECT pg_terminate_backend (1)',
    'EXPLAIN ANALYZE CREATE TABLE t AS SELECT 1', 'explain (analyze) /* x */ create table t as select 1',
  ]) assert.throws(() => checkReadonlySql(no), Error, no);
});

test('the same object in two schemas compares equal, also in a stored search_path', () => {
  const st = `CREATE FUNCTION zp_st.f() SET search_path TO 'zp_st', 'public' AS $$ SELECT * FROM "zp_st".a, my_zp_st.b $$`;
  const prod = `CREATE FUNCTION zp.f() SET search_path TO 'zp', 'public' AS $$ SELECT * FROM "zp".a, my_zp_st.b $$`;
  assert.equal(unqualify(st, 'zp_st'), unqualify(prod, 'zp'));
});

test('a database that cannot be reached is an answer, in words', async () => {
  const s = new BuiltinPgServer('postgresql://u:secret@127.0.0.1:1/db');
  const a = await ask(s, 'discover_schemas');
  assert.match(String(a.error), /^It could not connect to the database/);
  assert.doesNotMatch(String(a.error), /secret/);
  assert.equal(((await s.rpc('tools/list', {})).tools as unknown[]).length, 13);
  s.close();
});

test('app_mcp.yml limits what is shown; one that cannot be read does not mean "show everything"', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmcr-mcp-'));
  try {
    fs.writeFileSync(path.join(dir, 'app_mcp.yml'), 'schemas:\n  - app\n');
    const s = new BuiltinPgServer('postgresql://u@127.0.0.1:1/db', { cwd: dir });
    assert.equal((await ask(s, 'discover_objects', { schema: 'other' })).filtered, true);
    s.close();
    fs.writeFileSync(path.join(dir, 'app_mcp.yml'), 'schemas: [app\n');
    assert.throws(() => new BuiltinPgServer('postgresql://u@127.0.0.1:1/db', { cwd: dir }), /could not be read/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
