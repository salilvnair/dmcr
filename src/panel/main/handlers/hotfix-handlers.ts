/**
 * Releases > Hotfix from prod: production needs a fix now, and what test runs is different (a project not out yet).
 * The fix is written on production's own code, tried there and undone, then deployed there first; the Releases tab
 * keeps it marked until the environments before production have it too.
 *
 *   hotfixList    the functions and views on that environment
 *   hotfixOpen    one of them, as it is there now
 *   hotfixCheck   deploy / verify / revert from the edited SQL, and a round trip there that is rolled back
 *   hotfixSave    the change folder (meta.json "hotfix"), its project and release when they are new, one commit
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { HandlerContext, Message } from './types';
import type { ChangeInput } from '../../../services/conflicts/analyze';
import { runRunner, runnerJson, generateOne } from './import-handlers';

type HotfixChange = { changeName: string; deploySql: string; verifySql: string; revertSql: string };
type Meets = { id: string; project: string; object: string };

/** Shows one run of the runner in the popup while it works */
type ShowRun = (args: string[]) => { log: (text: string) => void; end: (ok: boolean) => void };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*[mA-Za-z]/g, '').replace(/\r/g, '').trim();
const slug = (s: string) => s.toLowerCase().replace(/\(.*$/, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const bodyOf = (def: string) => /\bAS\s+(\$[A-Za-z_]*\$)([\s\S]*?)\1/i.exec(def)?.[2];

async function changesDir(): Promise<string> {
  const { requireChangesDir } = await import('../../../storage/changes-dir.js');
  return requireChangesDir();
}

async function schemaOf(env: string): Promise<string> {
  const { cfgEnvSchemas } = await import('../../../services/mcp/server/env-servers.js');
  return cfgEnvSchemas()[env] || 'public';
}

/** The change ids applied on `env` */
async function appliedOn(ctx: HandlerContext, env: string, show?: ShowRun): Promise<Set<string>> {
  const args = ['history', '--env', env, '--json'], run = show?.(args);
  const r = await runRunner(ctx, args, { timeoutMs: 120_000, onLog: run?.log });
  run?.end(r.code === 0);
  const rows = runnerJson<{ change_id: string }[]>(r.stdout);
  if (r.code !== 0 || !Array.isArray(rows)) throw new Error(`${env} could not be read: ${strip(r.stderr || r.stdout).split('\n').slice(-3).join(' ')}`);
  return new Set(rows.map(x => x.change_id));
}

/**
 * The definition `env` runs, worded like the change that put it there when that is what runs: PostgreSQL writes the
 * header its own way, and a merge would then see every header line as changed.
 */
async function inRepoWords(live: string, applied: Set<string>, changes: ChangeInput[]): Promise<string> {
  const { touchesOf, canonicalKey } = await import('../../../services/conflicts/sql-touches.js');
  const key = touchesOf(live, '').find(t => t.kind === 'definition')?.key, body = bodyOf(live);
  if (!key || body === undefined) return live;
  for (const c of [...changes].reverse()) {
    if (!applied.has(c.id)) continue;
    const t = [...touchesOf(c.deploySql, '')].reverse().find(x => x.kind === 'definition' && canonicalKey(x.key) === canonicalKey(key));
    if (!t || t.kind !== 'definition' || t.op !== 'create') continue;
    return flat(bodyOf(t.text) ?? '') === flat(body) ? t.text.replace(/\r\n/g, '\n').trim().replace(/;?\s*$/, ';') : live;
  }
  return live;
}

/** The one function or view the SQL replaces, when that is all it does */
async function replacedObject(sql: string): Promise<{ key: string; object: string; kind: 'function' | 'view' } | null> {
  const { touchesOf } = await import('../../../services/conflicts/sql-touches.js');
  const { splitStatements } = await import('../../../forms/llm/generation/live-schema-context.js');
  const { stripLeadingComments } = await import('../../../forms/llm/generation/previous-definition.js');
  const statements = splitStatements(sql).map(s => stripLeadingComments(s)).filter(s => s.trim());
  if (statements.length !== 1) return null;
  const t = touchesOf(sql, '').find(x => x.kind === 'definition');
  if (!t || t.kind !== 'definition' || t.op !== 'create') return null;
  if (!/^\s*create\s+or\s+replace\b/i.test(statements[0])) return null;
  return t.key.startsWith('function:') ? { key: t.key, object: t.object, kind: 'function' } : t.key.startsWith('view:') ? { key: t.key, object: t.object, kind: 'view' } : null;
}

/** What that function or view is on `env` now; '' = it is not there */
async function liveDefinition(env: string, key: string, object: string, kind: 'function' | 'view'): Promise<string> {
  const { currentDefinitions } = await import('../../../services/schema/env-query.js');
  const { stripSchema } = await import('../../../services/schema/placeholders.js');
  const { touchesOf, canonicalKey } = await import('../../../services/conflicts/sql-touches.js');
  const schema = await schemaOf(env);
  const name = object.replace(/\(.*$/, '').replace(/"/g, '').split('.').pop()!;
  const { ddls } = await currentDefinitions(env, schema, name, kind);
  return ddls.map(d => stripSchema(d, schema).trim().replace(/;?\s*$/, ';')).find(d => touchesOf(d, '').some(t => t.kind === 'definition' && canonicalKey(t.key) === canonicalKey(key))) ?? '';
}

/** The changes that do not have this fix: not on `env` yet, and touching the same thing */
async function meeting(change: HotfixChange, env: string, over: string[], changes: ChangeInput[], base?: string): Promise<Meets[]> {
  const { analyzeConflicts } = await import('../../../services/conflicts/analyze.js');
  const id = '999999999_hotfix';
  const mine: ChangeInput = { id, project: 'HOTFIX', release: '', dropped: false, requires: [], deploySql: change.deploySql, hotfix: { env, over, base } };
  const found = analyzeConflicts([...changes, mine], [], '').conflicts.filter(c => c.ours.changeId === id);
  const out: Meets[] = [];
  for (const c of found) if (!out.some(m => m.id === c.theirs.changeId)) out.push({ id: c.theirs.changeId, project: c.theirs.project, object: c.object });
  return out;
}

/** Deploy, verify, revert and deploy again on `env` in one transaction that is rolled back. Only this change: nothing else waiting there runs. */
async function tryIt(ctx: HandlerContext, env: string, change: HotfixChange, show: ShowRun): Promise<{ ok: boolean; details: string }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmcr-hotfix-'));
  try {
    const id = `999_${slug(change.changeName) || 'hotfix'}`, dir = path.join(tmp, 'changes', id);
    fs.mkdirSync(dir, { recursive: true });
    const put = (file: string, s: string) => fs.writeFileSync(path.join(dir, file), s.replace(/__DMCR_CHANGE_ID__/g, id), 'utf8');
    put('deploy.sql', change.deploySql); put('verify.sql', change.verifySql); put('revert.sql', change.revertSql); put('meta.json', JSON.stringify({ change_id: id }));
    // a short lock wait: a busy table fails the trial instead of holding everyone up
    const args = ['test', '--only', id, '--env', env, '--allow-prod'], run = show(args);
    const res = await runRunner(ctx, args, { onLog: run.log, changesDirOverride: path.join(tmp, 'changes'), dmcrOverrides: { lock_timeout: '3s' } });
    const data = runnerJson<{ changes?: { change_id: string; status: string; details?: string }[]; stopped_at?: { reason: string } }>(res.stdout);
    const mine = data?.changes?.find(c => c.change_id === id);
    run.end(mine?.status === 'pass');
    if (mine) return { ok: mine.status === 'pass', details: strip(mine.details ?? '') };
    return { ok: false, details: strip(data?.stopped_at?.reason || res.stderr || res.stdout).split('\n').slice(-6).join('\n') };
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ } }
}

export async function handleHotfixMessage(ctx: HandlerContext, msg: Message): Promise<boolean> {
  const { webview } = ctx;
  const p = (msg.payload ?? {}) as Record<string, unknown>;
  const requestId = p.requestId, env = String(p.env ?? '');
  const post = (type: string, payload: Record<string, unknown>) => webview.postMessage({ type, payload: { requestId, ...payload } });

  switch (msg.type) {
    case 'hotfixList': {
      try {
        const { listUpdatable } = await import('../../../services/schema/env-query.js');
        const schema = await schemaOf(env);
        const [routines, views] = await Promise.all([listUpdatable(env, schema, 'routine'), listUpdatable(env, schema, 'view')]);
        post('hotfixList', { items: [...routines.map(x => ({ ...x, kind: 'routine' })), ...views.map(x => ({ ...x, kind: 'view' }))] });
      } catch (e) { post('hotfixList', { items: [], error: errText(e) }); }
      return true;
    }

    case 'hotfixOpen': {
      try {
        const { updateTemplate } = await import('../../../services/schema/env-query.js');
        const { stripSchema } = await import('../../../services/schema/placeholders.js');
        const { loadChangeInputs } = await import('../../../services/conflicts/inputs.js');
        const schema = await schemaOf(env);
        const live = stripSchema(await updateTemplate(env, schema, p.kind as 'routine' | 'view', String(p.name ?? ''), String(p.detail ?? '')), schema);
        post('hotfixOpen', { sql: await inRepoWords(live, await appliedOn(ctx, env), loadChangeInputs(await changesDir())) });
      } catch (e) { post('hotfixOpen', { error: errText(e) }); }
      return true;
    }

    case 'hotfixCheck': {
      const step = (text: string) => post('hotfixStep', { text });
      const show: ShowRun = args => {
        post('hotfixLog', { start: args });
        return { log: text => post('hotfixLog', { text }), end: ok => post('hotfixLog', { ok }) };
      };
      const sql = String(p.sql ?? '').replace(/\r\n/g, '\n').trim();
      try {
        const { loadChangeInputs } = await import('../../../services/conflicts/inputs.js');
        const { hasDangerPatterns } = await import('../../../forms/llm/prompts/prompt-template.js');
        step(`Reading what is on ${env}`);
        const applied = await appliedOn(ctx, env, show), changes = loadChangeInputs(await changesDir());
        const over = changes.filter(c => !c.dropped && !applied.has(c.id)).map(c => c.id);
        const one = await replacedObject(sql);
        let change: HotfixChange, base: string | undefined;
        if (one) {
          const live = await liveDefinition(env, one.key, one.object, one.kind);
          base = live ? await inRepoWords(live, applied, changes) : undefined;
          if (base && flat(base) === flat(sql.replace(/;?\s*$/, ';'))) throw new Error(`This is what ${env} runs already: make the fix in the editor first.`);
          const { buildReplacement } = await import('../../../services/conflicts/merge-change.js');
          change = { changeName: `fix_${slug(one.object)}`, ...buildReplacement(one.object, one.kind, sql, {
            what: `hotfix of ${one.object}`, head: [`-- DMCR hotfix: ${one.object}`, `-- Written on the version ${env} runs.`], wrong: `${one.object} is not the hotfix version` }) };
        } else {
          step('Writing deploy, verify and revert');
          const { withGenerationEnv } = await import('../../../services/schema/env-schema.js');
          const { withoutSelfCheck } = await import('../../../forms/llm/generation/self-check.js');
          const g = await withGenerationEnv(env, () => withoutSelfCheck(`Tried on ${env} by the hotfix`, () => generateOne(ctx, { name: `${slug(String(p.reason ?? '')) || 'hotfix'}.sql`, sql }, [], env, () => step('Writing deploy, verify and revert'), [
            `This is an urgent fix for ${env}. It has not run anywhere yet.`,
            `Write deploy.sql as this SQL, verify.sql that checks its result, and revert.sql that puts ${env} back as it was before it.`,
            'deploy.sql must run these statements exactly as given. You may add statements before them, such as a backup of the rows a DML statement changes.',
          ])));
          change = { changeName: g.changeName.replace(/^danger_/, ''), deploySql: g.deploySql, verifySql: g.verifySql, revertSql: g.revertSql };
        }
        const danger = hasDangerPatterns(change.deploySql);
        let trial: { ok: boolean; details: string } | null = null;
        if (!danger) { step(`Trying it on ${env}, then undoing it`); trial = await tryIt(ctx, env, change, show); }
        post('hotfixChecked', { change, base, danger, trial, meets: await meeting(change, env, over, changes, base) });
      } catch (e) { post('hotfixChecked', { error: errText(e) }); }
      return true;
    }

    case 'hotfixSave': {
      const { change, base, reason, requestedBy, ticket, project } = p as unknown as { change: HotfixChange; base?: string; reason: string; requestedBy: string; ticket?: string; project: { id: string; release?: string; releaseName?: string; isNew?: boolean } };
      try {
        const { loadChangeInputs } = await import('../../../services/conflicts/inputs.js');
        const { saveChangeToDisk } = await import('./types.js');
        const { commitTeamFile } = await import('../../../services/git/git-service.js');
        const { getDbaName } = await import('./release-handlers.js');
        if (!(await getDbaName())) throw new Error('Set your DBA name first (Settings > DMCR Config > DBA name).');
        const dir = await changesDir();
        const applied = await appliedOn(ctx, env);
        const over = loadChangeInputs(dir).filter(c => !c.dropped && !applied.has(c.id)).map(c => c.id);
        const files: string[] = [];
        if (project.isNew) {
          // everything else in releases.json stays as the file has it
          const file = path.join(dir, 'releases.json');
          const cat = (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) : {}) as { releases?: { id: string }[]; projects?: { id: string }[] };
          cat.releases ??= []; cat.projects ??= [];
          const rel = project.release ?? '';
          if (rel && !cat.releases.some(r => String(r.id).toLowerCase() === rel.toLowerCase())) cat.releases.push({ id: rel, name: project.releaseName || 'Hotfix', date: rel, status: 'planned' } as { id: string });
          if (!cat.projects.some(x => String(x.id).toLowerCase() === project.id.toLowerCase())) cat.projects.push({ id: project.id, name: reason.slice(0, 80), type: 'hotfix', release: rel, status: 'active' } as { id: string });
          fs.writeFileSync(file, JSON.stringify(cat, null, 2) + '\n', 'utf8');
          files.push(file);
        }
        const saved = await saveChangeToDisk({
          ...change, metaJson: JSON.stringify({ change_id: '', description: reason, tags: ['hotfix'], ...(ticket?.trim() ? { ticket: ticket.trim() } : {}), hotfix: { env, reason, over, ...(base ? { base } : {}) } }),
          releaseMeta: { project: project.id, requestedBy },
        });
        files.push(path.join(dir, saved.nextId));
        const c = await commitTeamFile(files, `fix(db): hotfix ${saved.nextId} for ${env}: ${flat(reason)}`);
        post('hotfixSaved', { id: saved.nextId, danger: saved.isDanger, note: c.note });
      } catch (e) { post('hotfixSaved', { error: errText(e) }); }
      return true;
    }
  }
  return false;
}
