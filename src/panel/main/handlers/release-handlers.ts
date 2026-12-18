/**
 * Releases page: releases.json (releases and the projects in them) in the changes folder, the
 * project / kind / people / dropped fields of each change's meta.json, and the DBA profile.
 * The runner reads the same files: dmcr release list, deploy --release, revert --project.
 */
import * as fs from "fs";
import * as path from "path";
import type { HandlerContext, Message } from "./types";
import { lintDeploySql } from "../../../services/lint/lock-lint";
import { parseDmcrIni, cfgEnvList, cfgActiveEnv, cfgProduction } from "./types";
import { effectivePromoteFrom } from './dmcr-cfg';
import { cleanEnvs } from '../../../services/releases/env-limits';
import { getUserCfgPath } from "../../../storage/runner-paths";
import { compareChangeIds, isChangeFolder } from '../../../storage/change-order';
import { readHotfix } from '../../../services/conflicts/inputs';
import { describeCatalogChange } from '../../../services/releases/catalog-change';

export const PROJECT_TYPES = ['new', 'bugfix', 'cr', 'hotfix', 'other'] as const;
export const CHANGE_KINDS = ['insert', 'update', 'delete', 'dml', 'ddl', 'function', 'type', 'other'] as const;

export interface ReleaseEntry { id: string; name?: string; date?: string; status?: string; notes?: string; archived?: boolean; archived_at?: string; archived_auto?: boolean; keep_active?: boolean; environments?: string[] }
export interface ProjectEntry { id: string; name?: string; type?: string; release?: string; status?: string; dropped_reason?: string; owner?: string; environments?: string[] }
/** Archive a finished release by itself, this many days after its date (Settings › General); shared by the team in releases.json */
export interface AutoArchive { enabled: boolean; days: number; test_only: boolean }
export interface ReleaseCatalog { releases: ReleaseEntry[]; projects: ProjectEntry[]; settings?: { auto_archive?: AutoArchive } }

function cleanSettings(v: unknown): ReleaseCatalog['settings'] {
  const a = (v as { auto_archive?: Partial<AutoArchive> } | undefined)?.auto_archive;
  if (!a || typeof a !== 'object') return undefined;
  const days = Number(a.days);
  return { auto_archive: { enabled: a.enabled !== false, days: Number.isFinite(days) ? Math.min(365, Math.max(0, Math.round(days))) : 30, test_only: a.test_only !== false } };
}

/** Fields of meta.json the Releases page edits; everything else in the file is kept as is. */
const META_FIELDS = ['project', 'kind', 'requested_by', 'ticket', 'created_by', 'created_at', 'status', 'dropped_reason', 'environments'] as const;

const DBA_REQUIRED = 'Set your DBA name first (Settings > DMCR Config > DBA name). Every change records who created it.';

/** The DBA's name, recorded as created_by on every change DMCR saves. Required before anything is saved. */
export async function getDbaName(): Promise<string> {
  const { findById } = await import('../../../storage/db.js');
  return (findById<{ dbaName?: string }>('dmcr_profile', 'main')?.dbaName ?? '').trim();
}

/** Same rules as the runners (dmcr.ps1 Get-InferredKind / dmcr.sh kind_of). */
export function inferChangeKind(sql: string): string {
  let s = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\r\n]*/g, ' ');
  s = s.replace(/'(?:[^']|'')*'/g, "''");
  s = s.replace(/\$((?:[A-Za-z_]\w*)?)\$[\s\S]*?\$\1\$/g, ' ');
  const ddl = new Set<string>(); const dml = new Set<string>();
  for (const raw of s.split(';')) {
    const t = raw.trim();
    if (!t) continue;
    // DMCR's own bookkeeping (dmcr.bak_* backups a data change keeps for its revert) is not the change's kind
    if (/^(?:CREATE\s+(?:UNLOGGED\s+)?TABLE|INSERT\s+INTO|DROP\s+TABLE|ALTER\s+TABLE|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?"?dmcr"?\./i.test(t)) continue;
    if (/^(CREATE|ALTER|DROP)\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE|AGGREGATE)\b/i.test(t)) ddl.add('function');
    else if (/^(CREATE|ALTER|DROP)\s+(TYPE|DOMAIN)\b/i.test(t)) ddl.add('type');
    else if (/^(CREATE|ALTER|DROP|COMMENT|GRANT|REVOKE|REFRESH)\b/i.test(t)) ddl.add('ddl');
    else if (/^INSERT\b/i.test(t)) dml.add('insert');
    else if (/^UPDATE\b/i.test(t)) dml.add('update');
    else if (/^(DELETE|TRUNCATE)\b/i.test(t)) dml.add('delete');
    else if (/^MERGE\b/i.test(t)) dml.add('dml');
    else if (/^WITH\b/i.test(t)) { for (const k of ['insert', 'update', 'delete']) if (new RegExp(`\\b${k}\\b`, 'i').test(t)) dml.add(k); }
  }
  if (ddl.size === 1) return [...ddl][0];
  if (ddl.size > 1) return 'ddl';
  if (dml.size === 1) return [...dml][0];
  if (dml.size > 1) return 'dml';
  return 'other';
}

async function changesDirAbs(): Promise<string> {
  const { requireChangesDir } = await import('../../../storage/changes-dir.js');
  return requireChangesDir();
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

function str(v: unknown): string { return typeof v === 'string' || typeof v === 'number' ? String(v).trim() : ''; }

function readCatalog(dir: string): { catalog: ReleaseCatalog | null; error?: string } {
  const file = path.join(dir, 'releases.json');
  if (!fs.existsSync(file)) return { catalog: null };
  try {
    const raw = readJson(file) as { releases?: unknown; projects?: unknown; settings?: unknown };
    const releases = (Array.isArray(raw.releases) ? raw.releases : []) as ReleaseEntry[];
    const projects = (Array.isArray(raw.projects) ? raw.projects : []) as ProjectEntry[];
    const settings = cleanSettings(raw.settings);
    return { catalog: { releases, projects, ...(settings ? { settings } : {}) } };
  } catch (e) {
    return { catalog: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Problems that would make the runner refuse a deploy (same messages as dmcr check). */
function validateCatalog(c: ReleaseCatalog): string[] {
  const problems: string[] = [];
  const rel = new Set<string>(); const prj = new Set<string>();
  for (const r of c.releases) {
    const id = str(r.id);
    if (!id) { problems.push('Every release needs an id'); continue; }
    if (rel.has(id.toLowerCase())) problems.push(`release '${id}' is listed more than once`);
    rel.add(id.toLowerCase());
    if (r.date && !/^\d{4}-\d{2}-\d{2}$/.test(str(r.date))) problems.push(`release '${id}': date must be YYYY-MM-DD`);
  }
  for (const p of c.projects) {
    const id = str(p.id);
    if (!id) { problems.push('Every project needs an id'); continue; }
    if (prj.has(id.toLowerCase())) problems.push(`project '${id}' is listed more than once`);
    prj.add(id.toLowerCase());
    if (p.release && !rel.has(str(p.release).toLowerCase())) problems.push(`project '${id}': release '${p.release}' is not in the list`);
    if (p.type && !(PROJECT_TYPES as readonly string[]).includes(str(p.type).toLowerCase())) problems.push(`project '${id}': type '${p.type}' (use ${PROJECT_TYPES.join(', ')})`);
  }
  return problems;
}

/** Environments from the runner's dmcr.cfg: the ones [envs] names lists (Settings > DMCR Config). */
function cfgEnvs(): { envs: string[]; active: string; prodEnv: string; promoteFrom: Record<string, string>; approvalEnvs: string[] } {
  const cfgPath = getUserCfgPath();
  if (!cfgPath || !fs.existsSync(cfgPath)) return { envs: [], active: '', prodEnv: '', promoteFrom: {}, approvalEnvs: [] };
  const parsed = parseDmcrIni(fs.readFileSync(cfgPath, 'utf8'));
  // prodEnv: the production environment (Settings › Environments › Production, else read from the names); '' = none
  const envs = cfgEnvList(parsed).map(e => e.name);
  return {
    envs, active: cfgActiveEnv(parsed), prodEnv: cfgProduction(parsed),
    // promoteFrom: the environment a change must be on first (the runner refuses it otherwise); approvalEnvs: sign-off needed
    promoteFrom: Object.fromEntries(envs.map(e => [e, effectivePromoteFrom(parsed, e)])),
    approvalEnvs: envs.filter(e => (parsed[e]?.['approval'] ?? '').trim().toLowerCase() === 'required'),
  };
}

/**
 * Each change folder's row (meta.json read, kind, lock lint of deploy.sql), kept until one of its two files changes:
 * with 1,000 changes reading and linting every folder on each request took over a second.
 */
const changeRowCache = new Map<string, { stamp: string; row: unknown }>();
const mtimeOf = (file: string): number => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };

export async function buildReleaseData() {
  const dir = await changesDirAbs();
  const { catalog, error } = readCatalog(dir);
  const changes = fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory() && isChangeFolder(d.name))
      .map(d => d.name).sort(compareChangeIds)
      .map(id => {
        const metaFile = path.join(dir, id, 'meta.json');
        const deployFile = path.join(dir, id, 'deploy.sql');
        // a folder whose meta.json and deploy.sql have not changed since the last read gives the same row
        const stamp = `${mtimeOf(metaFile)}|${mtimeOf(deployFile)}`;
        const known = changeRowCache.get(metaFile);
        if (known && known.stamp === stamp) return known.row;
        let meta: Record<string, unknown> = {};
        let metaError: string | undefined;
        if (fs.existsSync(metaFile)) {
          try { meta = readJson(metaFile) as Record<string, unknown>; } catch (e) { metaError = e instanceof Error ? e.message : String(e); }
        }
        const deploySql = fs.existsSync(deployFile) ? fs.readFileSync(deployFile, 'utf8') : '';
        const inferred = deploySql ? inferChangeKind(deploySql) : 'other';
        const row = {
          id,
          project: str(meta.project), kind: str(meta.kind).toLowerCase(), inferredKind: inferred,
          requested_by: str(meta.requested_by), created_by: str(meta.created_by), created_at: str(meta.created_at),
          ticket: str(meta.ticket), status: str(meta.status).toLowerCase() === 'dropped' ? 'dropped' : 'active',
          dropped_reason: str(meta.dropped_reason), danger: /(^|_)danger_/i.test(id), metaError,
          environments: Array.isArray(meta.environments) ? meta.environments.map(e => String(e).trim()).filter(Boolean) : [],
          // made from what this environment runs: it may go there first (Hotfix from prod)
          hotfix: readHotfix(meta.hotfix),
          // a merge change: the two changes it puts together
          merges: Array.isArray(meta.merges) ? [...new Set((meta.merges as { changes?: unknown[] }[]).flatMap(m => (Array.isArray(m?.changes) ? m.changes.map(String) : [])))] : undefined,
          requires: Array.isArray(meta.requires) ? meta.requires.map(r => String(r).trim()).filter(Boolean) : [],
          // lock / safety lint of deploy.sql (advisory)
          lint: lintDeploySql(deploySql),
        };
        changeRowCache.set(metaFile, { stamp, row });
        return row;
      })
    : [];
  // releases.json edited here but not committed yet: the Releases tab offers "Commit releases.json"
  let releasesUncommitted = false;
  try {
    const { getUnstagedChanges, isGitRepo } = await import('../../../services/git/git-service.js');
    if (await isGitRepo()) releasesUncommitted = (await getUnstagedChanges(path.join(dir, 'releases.json'))).length > 0;
  } catch { /* no git: nothing to commit */ }
  return { changesDir: dir, catalog, catalogError: error, changes, ...cfgEnvs(), dbaName: await getDbaName(), projectTypes: PROJECT_TYPES, changeKinds: CHANGE_KINDS, releasesUncommitted };
}

/**
 * Requests for release data that arrive while one read is running share it (the app asks from several places at
 * startup, and each read goes through every change folder). Nothing is kept once it is done: a save is never hidden.
 */
let releaseDataRead: ReturnType<typeof buildReleaseData> | null = null;
function sharedReleaseData(): ReturnType<typeof buildReleaseData> {
  if (!releaseDataRead) releaseDataRead = buildReleaseData().finally(() => { releaseDataRead = null; });
  return releaseDataRead;
}

export async function handleReleaseMessage(ctx: HandlerContext, msg: Message): Promise<boolean> {
  const { webview } = ctx;
  const reply = async (extra?: Record<string, unknown>) => {
    try {
      webview.postMessage({ type: 'releaseData', payload: { ...(await sharedReleaseData()), ...extra } });
    } catch (e) {
      webview.postMessage({ type: 'releaseData', payload: { error: e instanceof Error ? e.message : String(e), ...extra } });
    }
  };

  // Conflicts between projects (git-style detection and merge changes)
  {
    const { handleConflictMessage } = await import('./conflict-handlers.js');
    if (await handleConflictMessage(ctx, msg)) return true;
  }

  switch (msg.type) {
    case 'getReleaseData': {
      await reply();
      return true;
    }

    /* Settings › General: how finished releases archive; the releases and projects stay as the file has them */
    case 'saveReleaseSettings': {
      const { auto_archive, requestId } = (msg.payload ?? {}) as { auto_archive?: AutoArchive; requestId?: string };
      const { catalog, error } = readCatalog(await changesDirAbs());
      if (error) { await reply({ requestId, saveError: `releases.json could not be read: ${error}` }); return true; }
      return handleReleaseMessage(ctx, { ...msg, type: 'saveReleaseCatalog', payload: { requestId, catalog: { releases: catalog?.releases ?? [], projects: catalog?.projects ?? [], settings: { auto_archive } } } } as Message);
    }

    /* releases.json written whole: { catalog: { releases, projects } } */
    case 'saveReleaseCatalog': {
      // commit: a save the page made on its own (auto-archive) is committed and pushed with this message at once,
      // so it never sits uncommitted in the DBA's folder; note says what happened
      // changeProjects: changes whose project changes with it (a deleted project lets go of its changes, the undo
      // gives them back), in the same commit; '' = no project
      const { catalog, requestId, commit, note, changeProjects } = (msg.payload ?? {}) as { catalog?: ReleaseCatalog; requestId?: string; commit?: string; note?: string; changeProjects?: Record<string, string> };
      try {
        if (!(await getDbaName())) throw new Error(DBA_REQUIRED);
        if (!catalog || !Array.isArray(catalog.releases) || !Array.isArray(catalog.projects)) throw new Error('No releases / projects given');
        const clean: ReleaseCatalog = {
          releases: catalog.releases.map(r => {
            const o: ReleaseEntry = { id: str(r.id) };
            if (str(r.name)) o.name = str(r.name);
            if (str(r.date)) o.date = str(r.date);
            o.status = str(r.status) || 'planned';
            if (str(r.notes)) o.notes = str(r.notes);
            // archived: out of the Releases page's active view (Archive view); deploys and the runner ignore it
            if (r.archived) { o.archived = true; if (str(r.archived_at)) o.archived_at = str(r.archived_at); if (r.archived_auto) o.archived_auto = true; }
            // unarchived by hand: auto-archive leaves it in the active view
            else if (r.keep_active) o.keep_active = true;
            // the only environments it may go to (test only); none = every one
            const only = cleanEnvs(r.environments);
            if (only) o.environments = only;
            return o;
          }),
          projects: catalog.projects.map(p => {
            const o: ProjectEntry = { id: str(p.id) };
            if (str(p.name)) o.name = str(p.name);
            o.type = (str(p.type) || 'new').toLowerCase();
            o.release = str(p.release);
            o.status = str(p.status).toLowerCase() === 'dropped' ? 'dropped' : 'active';
            if (o.status === 'dropped' && str(p.dropped_reason)) o.dropped_reason = str(p.dropped_reason);
            if (str(p.owner)) o.owner = str(p.owner);
            const only = cleanEnvs(p.environments);
            if (only) o.environments = only;
            return o;
          }),
        };
        const problems = validateCatalog(clean);
        if (problems.length) throw new Error(problems.join('; '));
        const dir = await changesDirAbs();
        const file = path.join(dir, 'releases.json');
        let before: ReleaseCatalog | null = null;
        try { if (fs.existsSync(file)) before = JSON.parse(fs.readFileSync(file, 'utf8')) as ReleaseCatalog; } catch { /* unreadable: a new file */ }
        // the settings kept with the releases (auto-archive): as given, else what the file had
        const settings = cleanSettings(catalog.settings ?? before?.settings);
        if (settings) clean.settings = settings;
        const metas = Object.entries(changeProjects ?? {}).map(([id, project]) => {
          if (!/^\d{3,}_[\w-]+$/.test(id) || !fs.existsSync(path.join(dir, id))) throw new Error(`Not a change folder: ${id}`);
          if (project && !clean.projects.some(p => p.id === project)) throw new Error(`Project ${project} is not in the list`);
          const metaFile = path.join(dir, id, 'meta.json');
          const meta = (fs.existsSync(metaFile) ? readJson(metaFile) : {}) as Record<string, unknown>;
          if (project) meta.project = project; else delete meta.project;
          return { metaFile, meta };
        });
        fs.mkdirSync(dir, { recursive: true });
        for (const m of metas) fs.writeFileSync(m.metaFile, JSON.stringify(m.meta, null, 2) + '\n', 'utf8');
        fs.writeFileSync(file, JSON.stringify(clean, null, 2) + '\n', 'utf8');
        // every edit is committed (and pushed) at once: the other DBA and CI never deploy from an older plan
        // (a project marked not going here but not committed would still ship from their copy)
        const { commitAndPush, commitPathsAndPush, isGitRepo } = await import('../../../services/git/git-service.js');
        if (await isGitRepo()) {
          const what = describeCatalogChange(before, clean);
          const message = commit || `chore(dmcr): ${what} (releases.json)`;
          const r = metas.length ? await commitPathsAndPush([file, ...metas.map(m => m.metaFile)], message) : await commitAndPush(file, message);
          const said = r.ok
            ? (r.message || (r.committed ? `committed ${r.commitHash ?? ''}${r.pushed ? ' and pushed' : ''}`.trim() : 'nothing to commit'))
            : `saved, not committed: ${r.error || 'commit failed'}`;
          await reply({ requestId, releasesCommitted: r.ok ? (r.commitHash ?? 'committed') : 'nothing to commit', releasesCommitMessage: note ? `${note}. ${said}` : `${what}: ${said}` });
          return true;
        }
        await reply({ requestId, saved: 'catalog' });
      } catch (e) {
        await reply({ requestId, saveError: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    /* One change's meta.json: { changeId, patch: { project?, kind?, requested_by?, status?, dropped_reason? } }.
       An empty value removes the field. */
    /* Releases > Zero-downtime change: preview the expand / contract changes of a template, or create them
       (the contract requires the expand; a DROP COLUMN contract becomes danger_, run by hand) */
    case 'zeroDowntime': {
      const { pattern, params, project, requestedBy, create, requestId } = (msg.payload ?? {}) as {
        pattern?: string; params?: Record<string, unknown>; project?: string; requestedBy?: string; create?: boolean; requestId?: string;
      };
      try {
        const { buildZeroDowntime } = await import('../../../forms/zero-downtime/templates.js');
        // A table without a schema stays without one: each environment's schema (DMCR Config) is the session search_path
        const zp = { ...(params ?? {}) } as Record<string, unknown>;
        const phases = buildZeroDowntime(pattern as never, zp as never);
        if (!create) {
          webview.postMessage({ type: 'zeroDowntimeResult', payload: { requestId, phases: phases.map(p => ({ ...p, lint: lintDeploySql(p.deploySql) })) } });
          return true;
        }
        const { saveChangeToDisk } = await import('./types.js');
        const created: string[] = [];
        for (const p of phases) {
          const meta = { ...p.meta, ...(created.length ? { requires: [created[created.length - 1]] } : {}) };
          const r = await saveChangeToDisk({
            changeName: p.changeName, deploySql: p.deploySql, verifySql: p.verifySql, revertSql: p.revertSql,
            metaJson: JSON.stringify(meta), releaseMeta: { project, requestedBy, kind: p.kind },
          });
          created.push(r.nextId);
        }
        webview.postMessage({ type: 'zeroDowntimeResult', payload: { requestId, created } });
        // committed and pushed at once, like everything else on this tab
        const { commitTeamFile } = await import('../../../services/git/git-service.js');
        const dir = await changesDirAbs();
        const what = `add zero-downtime changes ${created.join(', ')}`;
        const c = await commitTeamFile(created.map(id => path.join(dir, id)), `feat(dmcr): ${what}`);
        await reply({ releasesCommitted: c.committed ? 'committed' : undefined, releasesCommitMessage: `${what}: ${c.note}`, commitFile: 'Changes' });
      } catch (e) {
        webview.postMessage({ type: 'zeroDowntimeResult', payload: { requestId, error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    /* Releases > Set up CI: preview ({ write: false }) or write the GitHub Actions check into the repository */
    case 'setupCi': {
      const { write } = (msg.payload ?? {}) as { write?: boolean };
      try {
        const { planCi, writeCi } = await import('../../../ci/setup-ci.js');
        const { getUserDangerRulesPath } = await import('../../../storage/runner-paths.js');
        const plan = planCi({ extensionPath: ctx.extensionPath, changesDir: await changesDirAbs(), dangerRules: getUserDangerRulesPath() ?? undefined });
        const written = write ? writeCi(plan) : [];
        // DMCR commits and pushes the workflow itself (it only runs once it is on the remote): no git for the DBA
        let committed: string | undefined;
        if (written.length) {
          const { commitTeamFile } = await import('../../../services/git/git-service.js');
          committed = (await commitTeamFile(written.map(p => path.join(plan.root, p.split('/').join(path.sep))), 'ci: DMCR pull-request check')).note;
        }
        webview.postMessage({ type: 'ciSetup', payload: { root: plan.root, changesRel: plan.changesRel, workflow: plan.workflow, files: plan.files.map(f => ({ path: f.path, exists: f.exists })), written, committed } });
      } catch (e) {
        webview.postMessage({ type: 'ciSetup', payload: { error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    /* The files of one change, for the eye viewer next to every change name */
    case 'readChangeFiles': {
      const { changeId, requestId } = (msg.payload ?? {}) as { changeId?: string; requestId?: string };
      try {
        if (!changeId || !/^(\d{3,}_|R__)[\w-]+$/.test(changeId)) throw new Error(`Not a change folder: ${changeId}`);
        const dir = await changesDirAbs();
        const folder = path.join(dir, changeId);
        if (!fs.existsSync(folder)) throw new Error(`${changeId} is not in ${dir}`);
        const read = (n: string) => { const f = path.join(folder, n); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; };
        const files = { deploy: read('deploy.sql'), verify: read('verify.sql'), revert: read('revert.sql'), meta: read('meta.json') };
        webview.postMessage({ type: 'changeFiles', payload: { requestId, changeId, folder, files } });
      } catch (e) {
        webview.postMessage({ type: 'changeFiles', payload: { requestId, changeId, error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    /* Releases tab: commit releases.json (releases, projects, not going, moves) on its own */
    case 'commitReleases': {
      const { requestId } = (msg.payload ?? {}) as { requestId?: string };
      try {
        const { commitAndPush } = await import('../../../services/git/git-service.js');
        const r = await commitAndPush(path.join(await changesDirAbs(), 'releases.json'), 'chore(dmcr): update releases.json (releases and projects)');
        if (!r.ok) throw new Error(r.error || 'Commit failed');
        await reply({ requestId, releasesCommitted: r.committed ? (r.commitHash ?? 'committed') : 'nothing to commit', releasesCommitMessage: r.message });
      } catch (e) {
        await reply({ requestId, saveError: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    case 'updateChangeMeta': {
      const { changeId, patch, requestId } = (msg.payload ?? {}) as { changeId?: string; patch?: Record<string, string | string[] | null>; requestId?: string };
      try {
        if (!(await getDbaName())) throw new Error(DBA_REQUIRED);
        if (!changeId || !/^\d{3,}_[\w-]+$/.test(changeId)) throw new Error(`Not a change folder: ${changeId}`);
        const dir = await changesDirAbs();
        const folder = path.join(dir, changeId);
        if (!fs.existsSync(folder)) throw new Error(`${changeId} does not exist in ${dir}`);
        const metaFile = path.join(folder, 'meta.json');
        const meta = (fs.existsSync(metaFile) ? readJson(metaFile) : {}) as Record<string, unknown>;
        for (const [k, v] of Object.entries(patch ?? {})) {
          if (!(META_FIELDS as readonly string[]).includes(k)) throw new Error(`meta.json field '${k}' is not edited here`);
          // the environments the change may go to: a list of names; none = every environment
          if (k === 'environments') {
            const list = Array.isArray(v) ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))] : [];
            if (list.length) meta.environments = list; else delete meta.environments;
            continue;
          }
          const val = str(v);
          if (k === 'kind' && val && !(CHANGE_KINDS as readonly string[]).includes(val)) throw new Error(`kind '${val}' (use ${CHANGE_KINDS.join(', ')})`);
          if (val) meta[k] = val; else delete meta[k];
        }
        if (meta.status !== 'dropped') { delete meta.status; delete meta.dropped_reason; }
        if (meta.status === 'dropped' && !meta.dropped_at) {
          const dba = await getDbaName();
          if (dba) meta.dropped_by = dba;
          meta.dropped_at = new Date().toISOString().slice(0, 10);
        }
        if (meta.status !== 'dropped') { delete meta.dropped_by; delete meta.dropped_at; }
        fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n', 'utf8');
        // committed and pushed at once, like releases.json: a change dropped or kept off prod here must not still
        // ship from the other DBA's copy
        const keys = Object.keys(patch ?? {});
        const what = keys.includes('status') ? (meta.status === 'dropped' ? `drop ${changeId} (not going)` : `restore ${changeId}`)
          : keys.includes('environments') ? (meta.environments ? `${changeId} only for ${(meta.environments as string[]).join(', ')}` : `${changeId} for every environment again`)
          : `update ${keys.join(', ')} of ${changeId}`;
        const { commitTeamFile } = await import('../../../services/git/git-service.js');
        const c = await commitTeamFile(metaFile, `chore(dmcr): ${what} (meta.json)`);
        await reply({ requestId, saved: changeId, releasesCommitted: c.committed ? 'committed' : undefined, releasesCommitMessage: `${what}: ${c.note}`, commitFile: 'meta.json' });
      } catch (e) {
        await reply({ requestId, saveError: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    case 'saveDbaProfile': {
      const { dbaName } = (msg.payload ?? {}) as { dbaName?: string };
      const { upsert } = await import('../../../storage/db.js');
      upsert('dmcr_profile', 'main', { dbaName: str(dbaName) });
      webview.postMessage({ type: 'dbaProfile', payload: { dbaName: str(dbaName) } });
      return true;
    }

    case 'getDbaProfile': {
      webview.postMessage({ type: 'dbaProfile', payload: { dbaName: await getDbaName() } });
      return true;
    }
  }
  return false;
}
