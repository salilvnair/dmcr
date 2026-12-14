/**
 * The built-in database server (src/services/mcp/server/builtin-pg.ts) against pgsql_mcp (Python): the same questions
 * to both, on the same database, and the answers must be equal. Reads only.
 *
 *   node test/scripts/mcp-parity.mjs <python with app_mcp> <database url> [<second url, for compare_schemas>]
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const [python, url, second = url] = process.argv.slice(2);
if (!python || !url) { console.error('usage: node test/scripts/mcp-parity.mjs <python> <url> [<second url>]'); process.exit(2); }

const out = path.join(root, 'out-unit', 'builtin-pg.cjs');
await esbuild.build({ entryPoints: [path.join(root, 'src/services/mcp/server/builtin-pg.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'error' });
const { BuiltinPgServer } = createRequire(import.meta.url)(out);
// PGOPTIONS (DMCR sets the environment's search_path with it) goes to both
const mine = new BuiltinPgServer(url, { pgOptions: process.env.PGOPTIONS });

const proc = spawn(python, ['-m', 'app_mcp.server'], { cwd: path.join(root, 'out-unit'), env: { ...process.env, APP_PG_CONN: url, PYTHONPATH: path.join(root, 'pgsql_mcp'), APP_MCP_CONFIG: 'none', APP_MCP_LOG_HOME: path.join(root, 'out-unit', 'mcp-logs') }, stdio: ['pipe', 'pipe', 'ignore'] });
const waiting = new Map();
createInterface({ input: proc.stdout }).on('line', l => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m.result); } catch { /* a log line */ } });
let id = 0;
const ask = (method, params) => new Promise(resolve => { waiting.set(++id, resolve); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
await ask('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'parity', version: '1' } });
proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

let same = 0, different = 0;
function check(what, a, b) {
  if (isDeepStrictEqual(a, b)) { same++; return; }
  different++;
  console.log(`DIFFERENT ${what}\n  python:   ${JSON.stringify(a).slice(0, 400)}\n  built-in: ${JSON.stringify(b).slice(0, 400)}`);
}
const text = r => JSON.parse(r.content[0].text);
async function both(name, args = {}) {
  const params = { name, arguments: args };
  const [a, b] = [text(await ask('tools/call', params)), text(await mine.rpc('tools/call', params))];
  check(`${name} ${JSON.stringify(args).replace(/:\/\/[^"]*/g, '://…')}`, a, b);
  return a;
}

const tools = r => r.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
check('tools/list', tools(await ask('tools/list', {})), tools(await mine.rpc('tools/list', {})));

const { schemas } = await both('discover_schemas');
for (const schema of schemas) {
  const { objects } = await both('discover_objects', { schema });
  for (const o of objects) {
    await both('get_ddl', { schema, name: o.name, object_type: o.type });
    if (o.type === 'table' || o.type === 'view') await both('describe_table', { schema, name: o.name });
    if (o.type === 'function') await both('describe_function', { schema, name: o.name });
    if (o.type === 'sequence') await both('describe_sequence', { schema, name: o.name });
  }
  await both('enable_all_in_schema', { schema });
  await both('compare_schemas', { second_conn: second, schema, object_types: ['table', 'view', 'function', 'sequence', 'enum'] });
}
if (schemas.length > 1) await both('compare_schemas', { second_conn: second, schema: schemas[0], second_schema: schemas[1] });
await both('list_enabled');
await both('get_enabled_context');
await both('describe_table', { schema: 'public', name: 'no_such_table' });
await both('describe_function', { schema: 'public', name: 'no_such_function' });
for (const sql of [
  'SELECT 1 AS one, true AS yes, false AS no, NULL AS nothing, 9223372036854775807::bigint AS big, 1.50::numeric AS n',
  'SELECT generate_series(1, 5000)', 'WITH a AS (SELECT 1 x) SELECT * FROM a;', 'SHOW server_version', 'VALUES (1), (2)', 'EXPLAIN SELECT 1',
  "SELECT 'quote''s' AS q, E'line\\nbreak' AS l", 'SELECT 1 AS a, 2 AS a',
  // refused, with the same words
  '', 'DELETE FROM x', 'SELECT pg_sleep(1)', "SELECT nextval('x')", "SELECT set_config('a.b','c',false)",
  'EXPLAIN ANALYZE CREATE TABLE parity_x AS SELECT 1 AS a', 'explain (analyze) /* x */ create table parity_x as select 1 as a',
]) await both('run_readonly_query', { sql });
await both('run_readonly_query', { sql: 'SELECT generate_series(1, 5)', limit: 2 });

// refused by the server, or rolled back: the words may differ, the outcome may not
for (const sql of ['SELECT 1; COMMIT; CREATE TABLE parity_x(a int)', 'WITH x AS (CREATE TABLE parity_x(a int)) SELECT 1', 'EXPLAIN ANALYZE SELECT 1 AS a INTO parity_x', 'SELECT 1 AS a INTO parity_x', 'SELECT * FROM no_such_table', 'SELECT 1/0']) {
  const params = { name: 'run_readonly_query', arguments: { sql } };
  const [a, b] = [text(await ask('tools/call', params)), text(await mine.rpc('tools/call', params))];
  check(`same outcome: ${sql}`, !!a.error, !!b.error);
}
check('nothing was created', [['0']], (await both('run_readonly_query', { sql: "SELECT count(*) FROM pg_class WHERE relname = 'parity_x'" })).rows);
await both('disable_objects', { objects: [{ schema: 'public', type: 'table', name: 'x' }] });

mine.close();
proc.kill();
console.log(`${same} the same, ${different} different`);
process.exit(different ? 1 : 0);
