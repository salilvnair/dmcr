/**
 * Copy rows between environments (DML > Copy rows, and the Assistant when it is asked to copy rows): the rows the target
 * does not have are found by comparing the table on both databases, never guessed by an AI.
 *
 *   copyRowsCompare   compare, then check the rows on the source: taken out and put back, all rolled back
 *   copyRowsSql       deploy.sql for the rows picked
 *   copyRowsSave      save + commit the change, and record it as applied on the source, which has the rows already
 *
 * The target is only read here. Deploying goes through the runner like any change (dmcr deploy --only).
 */
import * as fs from 'fs';
import * as path from 'path';
import type { HandlerContext, Message } from './types';
import { parseDmcrIni } from './types';
import { cfgEnvList, cfgProduction, effectivePromoteFrom } from './dmcr-cfg';
import { getUserCfgPath } from '../../../storage/runner-paths';
import type { ChangedRow, DataRow } from '../../../services/schema/data-diff';
import { copyRowsSql, deployPath, type CopySpec } from '../../../services/schema/copy-rows-sql';

export type CopyCheck = { status: 'passed' | 'failed' | 'skipped'; message: string; error?: string };
export type CopyResult = {
  table: string; source: string; target: string; prod: string;
  /** where the change is deployed, in order */
  path: string[];
  keyColumns: string[]; columns: string[]; countedKey?: string;
  /** columns the target fills itself (its own ids) */
  leftOut: string[];
  sourceRows: number; targetRows: number; same: number; missing: number; differ: number; extra: number;
  added: DataRow[]; changed: ChangedRow[];
  /** false: too many rows differ to put them in a change */
  complete: boolean;
  check: CopyCheck | null;
};

function cfg(): Record<string, Record<string, string>> {
  const f = getUserCfgPath();
  return f && fs.existsSync(f) ? parseDmcrIni(fs.readFileSync(f, 'utf8')) : {};
}
export function copyEnvs(): string[] { return cfgEnvList(cfg()).map(e => e.name); }

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0];

/**
 * What rows are matched by, and which columns are not copied. A table whose key the database counts itself (id serial)
 * and that also has a natural key (a unique sku) is matched by the natural one, and the target gives its own ids:
 * the same id can be another row there.
 */
async function matchColumns(env: string, schema: string, table: string): Promise<{ key?: string[]; ignore: string[]; leftOut: string[]; counted?: string }> {
  const { envRows } = await import('../../../services/schema/env-query.js');
  const at = `(SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${lit(schema)} AND c.relname = ${lit(table)})`;
  const cols = (await envRows(env, `SELECT a.attname AS name, a.attnotnull::text AS nn, (a.attidentity <> '' OR coalesce(pg_get_expr(d.adbin, d.adrelid), '') LIKE 'nextval(%')::text AS counted, (a.attgenerated <> '')::text AS generated
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = ${at} AND a.attnum > 0 AND NOT a.attisdropped`)).rows;
  const keys = (await envRows(env, `SELECT x.indisprimary::text AS pk, (SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(x.indkey) WITH ORDINALITY AS k(num, ord) JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.num) AS cols
    FROM pg_index x WHERE x.indrelid = ${at} AND x.indisunique AND x.indpred IS NULL AND x.indexprs IS NULL ORDER BY x.indisprimary DESC, x.indnatts`)).rows;
  const yes = (v: string | null | undefined) => /^t/i.test(v ?? '');
  const counted = new Set(cols.filter(c => yes(c.counted)).map(c => String(c.name))), notNull = new Set(cols.filter(c => yes(c.nn)).map(c => String(c.name)));
  const generated = cols.filter(c => yes(c.generated)).map(c => String(c.name));
  const of = (k?: { cols?: string | null }) => String(k?.cols ?? '').split('\x1f').filter(Boolean);
  const pk = of(keys.find(k => yes(k.pk)));
  if (pk.length === 1 && counted.has(pk[0])) {
    const natural = keys.filter(k => !yes(k.pk)).map(of).find(k => k.length && k.every(c => notNull.has(c) && !counted.has(c)));
    if (natural) return { key: natural, ignore: [pk[0], ...generated], leftOut: [pk[0]] };
    return { ignore: generated, leftOut: [], counted: pk[0] };
  }
  return { ignore: generated, leftOut: [] };
}

export async function compareCopy(ctx: HandlerContext, o: { table: string; source: string; target: string }, say: (text: string) => void): Promise<CopyResult> {
  const parsed = cfg(), envs = cfgEnvList(parsed).map(e => e.name), prod = cfgProduction(parsed);
  for (const e of [o.source, o.target]) if (!envs.includes(e)) throw new Error(`${e} is not an environment in DMCR Config`);
  if (o.source === o.target) throw new Error('Pick two different environments');
  const { mcpQuery } = await import('./runner-handlers.js');
  const { managedId } = await import('../../../services/mcp/server/env-servers.js');
  const { dmcrEnvSchema } = await import('../../../services/mcp/server/env-ref.js');
  const { diffTableData } = await import('../../../services/schema/data-diff.js');
  const schemaOf = (e: string) => dmcrEnvSchema(e) || 'public';
  say(`Comparing ${o.table} on ${o.source} and ${o.target}`);
  const m = await matchColumns(o.source, schemaOf(o.source), o.table);
  const d = await diffTableData({
    source: mcpQuery(managedId(o.source)), target: mcpQuery(managedId(o.target)), sourceSchema: schemaOf(o.source), targetSchema: schemaOf(o.target),
    table: o.table, key: m.key, ignore: m.ignore, progress: say,
  });
  const r: CopyResult = {
    table: o.table, source: o.source, target: o.target, prod,
    path: deployPath(o.source, o.target, Object.fromEntries(envs.map(e => [e, effectivePromoteFrom(parsed, e)]))),
    keyColumns: d.keyColumns, columns: d.columns, ...(m.counted && d.columns.includes(m.counted) ? { countedKey: m.counted } : {}), leftOut: m.leftOut,
    sourceRows: d.sourceRows, targetRows: d.targetRows, same: d.same, missing: d.counts.added, differ: d.counts.changed, extra: d.counts.removed,
    added: d.added, changed: d.changed, complete: d.complete, check: null,
  };
  if (r.complete && (r.added.length || r.changed.length)) r.check = await checkCopy(ctx, r, say);
  return r;
}

/** The rows with the source's own values in the columns a copy leaves out (its ids): put back without them they would come back as other rows */
async function wholeRows(r: CopyResult): Promise<CopySpec> {
  if (!r.leftOut.length || !r.added.length) return r;
  const { mcpQuery } = await import('./runner-handlers.js');
  const { managedId } = await import('../../../services/mcp/server/env-servers.js');
  const { dmcrEnvSchema } = await import('../../../services/mcp/server/env-ref.js');
  const { qi } = await import('../../../services/schema/data-diff.js');
  const cols = [...r.keyColumns, ...r.leftOut], keyOf = (row: DataRow) => r.keyColumns.map(k => row[k] ?? '').join('\x1f');
  const got = await mcpQuery(managedId(r.source))(`SELECT ${cols.map(c => `${qi(c)}::text`).join(', ')} FROM ${qi(dmcrEnvSchema(r.source) || 'public')}.${qi(r.table)} WHERE (${r.keyColumns.map(k => `${qi(k)}::text`).join(', ')}) IN (${r.added.map(a => `(${r.keyColumns.map(k => lit(a[k] ?? '')).join(', ')})`).join(', ')})`);
  const own = new Map(got.rows.map(v => [v.slice(0, r.keyColumns.length).map(x => x ?? '').join('\x1f'), Object.fromEntries(r.leftOut.map((c, i) => [c, v[r.keyColumns.length + i]]))]));
  return { ...r, columns: [...r.leftOut, ...r.columns], added: r.added.map(a => ({ ...a, ...own.get(keyOf(a)) })) };
}

/** The rows are on the source already, so inserting them there would prove nothing: they go out, come back, and it is all undone. */
async function checkCopy(ctx: HandlerContext, r: CopyResult, say: (text: string) => void): Promise<CopyCheck> {
  if (r.source === r.prod) return { status: 'skipped', message: `Not test-run: ${r.source} is production, so it is only read.` };
  say(`Checking the rows on ${r.source}: out, back in, all undone`);
  const { runSelfCheck, setSelfCheckContext } = await import('../../../forms/llm/generation/self-check.js');
  setSelfCheckContext(ctx.extensionPath, ctx.extensionContext);
  const c = await runSelfCheck({ changeName: 'copy_rows_check', ...copyRowsSql(await wholeRows(r), 'out-and-back') }, r.source);
  if (c.status === 'passed') return { status: 'passed', message: `Checked on ${r.source}: the rows were taken out and put back, and everything was undone.` };
  if (/cannot insert a non-DEFAULT value/i.test(c.error ?? '')) return { status: 'skipped', message: `${r.source} always numbers these rows itself, so they cannot be put back there as they were.` };
  if (/violates foreign key/i.test(c.error ?? '')) return { status: 'skipped', message: `Other tables use these rows on ${r.source}, so they cannot be taken out there, not even for a moment. ${r.target} checks them when they go in: if one does not fit, nothing is added.` };
  return { status: c.status, message: c.status === 'failed' ? `The check on ${r.source} failed.` : c.message, ...(c.error ? { error: c.error } : {}) };
}

const specOf = (p: Partial<CopySpec>): CopySpec => {
  if (!p.table || !p.source || !p.target || !Array.isArray(p.columns) || !Array.isArray(p.keyColumns)) throw new Error('Nothing to copy');
  return { table: p.table, source: p.source, target: p.target, columns: p.columns, keyColumns: p.keyColumns, added: p.added ?? [], changed: p.changed ?? [], countedKey: p.countedKey };
};

export async function handleCopyRowsMessage(ctx: HandlerContext, msg: Message): Promise<boolean> {
  const { webview } = ctx;
  const p = (msg.payload ?? {}) as Partial<CopySpec> & { requestId?: string; project?: string; requestedBy?: string; path?: string[] };
  const { requestId } = p;
  switch (msg.type) {
    case 'copyRowsCompare': {
      try {
        const result = await compareCopy(ctx, { table: String(p.table ?? ''), source: String(p.source ?? ''), target: String(p.target ?? '') }, text => webview.postMessage({ type: 'copyRowsProgress', payload: { requestId, text } }));
        webview.postMessage({ type: 'copyRowsResult', payload: { requestId, result } });
      } catch (e) { webview.postMessage({ type: 'copyRowsResult', payload: { requestId, error: short(e) } }); }
      return true;
    }
    case 'copyRowsSql': {
      try { webview.postMessage({ type: 'copyRowsSql', payload: { requestId, sql: copyRowsSql(specOf(p)).deploySql } }); }
      catch (e) { webview.postMessage({ type: 'copyRowsSql', payload: { requestId, sql: '', error: short(e) } }); }
      return true;
    }
    case 'copyRowsSave': {
      try {
        const s = specOf(p), prod = cfgProduction(cfg()), envs = copyEnvs(), route = p.path?.length ? p.path : [s.target];
        if (!s.added.length && !s.changed.length) throw new Error('Tick at least one row');
        const { saveChangeToDisk } = await import('./types.js');
        // only where it belongs: the source (recorded, not run) and the environments on the way to the target
        const only = [...(s.source === prod ? [] : [s.source]), ...route];
        const n = s.added.length, u = s.changed.length;
        const saved = await saveChangeToDisk({
          changeName: `copy_${s.table}`.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''), ...copyRowsSql(s),
          metaJson: JSON.stringify({ description: `${[n ? `${n} ${s.table} row${n === 1 ? '' : 's'} that ${s.source} has and ${s.target} did not` : '', u ? `${s.source}'s values for ${u} row${u === 1 ? '' : 's'} that differ` : ''].filter(Boolean).join(', and ')}.`, tags: ['data', 'copy-rows'], requires: [] }),
          releaseMeta: { project: p.project, requestedBy: p.requestedBy, ...(envs.some(e => !only.includes(e)) ? { environments: only } : {}) },
        });
        const { commitTeamFile } = await import('../../../services/git/git-service.js');
        const { requireChangesDir } = await import('../../../storage/changes-dir.js');
        const commit = await commitTeamFile([path.join(requireChangesDir(), saved.nextId)], `feat(db): add change ${saved.nextId}`);
        let marked = '';
        if (s.source !== prod) {
          const { runRunner, runnerJson } = await import('./import-handlers.js');
          const res = await runRunner(ctx, ['repair', '--mark-applied', saved.nextId, '--env', s.source, '--json'], { timeoutMs: 120_000 });
          if (runnerJson<{ status?: string }>(res.stdout)?.status !== 'ok') marked = (res.stderr || res.stdout).replace(/\x1b\[[0-9;]*[mA-Za-z]/g, '').trim().split('\n').slice(-2).join(' ');
        }
        webview.postMessage({ type: 'copyRowsSaved', payload: { requestId, id: saved.nextId, commit: commit.note, notRecorded: marked || undefined } });
        webview.postMessage({ type: 'getReleaseDataRefresh' });
      } catch (e) { webview.postMessage({ type: 'copyRowsSaved', payload: { requestId, error: short(e) } }); }
      return true;
    }
  }
  return false;
}

/** The Assistant was asked to copy rows between two environments: the card, or null when it is not such a question. */
export async function answerCopyRequest(ctx: HandlerContext, text: string, say: (text: string) => void): Promise<Record<string, unknown> | null> {
  const { parseCopyRequest, tablesNamed } = await import('../../../services/assistant/copy-rows-request.js');
  const req = parseCopyRequest(text, copyEnvs());
  if (!req) return null;
  const { listUpdatable } = await import('../../../services/schema/env-query.js');
  const { dmcrEnvSchema } = await import('../../../services/mcp/server/env-ref.js');
  let tables: string[];
  try { tables = tablesNamed(text, (await listUpdatable(req.source, dmcrEnvSchema(req.source) || 'public', 'table')).map(t => t.name)); } catch { return null; }
  // no table of the database, or several at once: the AI answers
  if (tables.length !== 1) return null;
  const base = { type: 'DmcrCopyRows', cardId: `copy-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` };
  try { return { ...base, result: await compareCopy(ctx, { table: tables[0], source: req.source, target: req.target }, say), conditions: req.conditions }; }
  catch (e) { return { ...base, error: short(e), table: tables[0], source: req.source, target: req.target }; }
}
