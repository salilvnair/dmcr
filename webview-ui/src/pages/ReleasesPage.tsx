import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ButtonView, ChipView, ContextMenuView, ModalView, SegmentedControlView, SelectInputView, TextInputView, DateInputView, LoaderView, RadioCardView, TogglePillView,
  ReleaseIcon, CalendarIcon, RocketLaunchIcon, UndoIcon, RefreshIcon, PlusIcon, EyeIcon, LayersIcon, SettingsIcon,
  BlockedIcon, UserSingleIcon, UserCheckIcon, WarningTriangleIcon, ShieldAlertIcon, CheckCircleIcon, ChevronRightIcon,
  PackageDependencyIcon, DownloadIcon, EditorView, PullRequestIcon, GithubMarkIcon, SplitVerticalIcon, TestTubeIcon, FolderImportIcon,
  LockIcon, LinkIcon, TrashIcon,
} from '@salilvnair/dui';
import { downloadText } from '../services/theme/palette-file';
import { LockLintList, type LintFinding } from '../components/LockLint';
import { postMsg } from '../vscode';
import { sharedRead, invalidateRunnerReads } from '../services/runnerReads';
import { PROJECT_TYPE_COLORS } from '../components/ChangeCard';
import { ChangeSqlViewer } from './runner/views/ChangeSqlViewer';
import { usePager } from '../components/BigList';
import { Board, AUTO_ARCHIVE_DEFAULT, finishedStore, localDay, dayTitle, limitLabel, orderEnvs, plural, testEnvOf, type Catalog, type Project, type Release } from './releases/board';
import { ReleasesBoard, type BoardActions, type BoardRow, type DeployAsk } from './releases/ReleasesBoard';
import type { ConflictReport } from './releases/conflictTypes';
import { DeployRefusedModal, deployRefusalOf, type DeployRefusal } from '../components/DeployRefusedModal';
import { parsePlanProblems, type ProblemGroup } from '../utils/planProblems';
import { ChangeIdLabel, ProjectChip, KindChip, PersonChip, ReleaseChip, WarnText } from './runner/views/ChangeIdLabel';
import './runner/views/CommandViews.css';
import { ConflictsCard } from './releases/ConflictsCard';
import { DeploymentsTab } from './releases/DeploymentsTab';
import { HotfixModal } from './releases/HotfixModal';
import { RunLog, useRunLog } from '../components/RunLog';
import { ZeroDowntimeModal } from './releases/ZeroDowntimeModal';
import { ImportModal } from './releases/ImportModal';
import { TestPicker } from './runner/views/TestPicker';
import { useIsLightTheme } from '../utils/useIsLightTheme';
import './ReleasesPage.css';
import { UncommittedBanner } from '../components/UncommittedBanner';
import { CopyIconSwap } from '../components/CopyButton';

/* ── Data from the extension (release-handlers.ts) ───────────────────────── */
type ChangeRow = {
  id: string; project: string; kind: string; inferredKind: string; requested_by: string; created_by: string; created_at: string;
  ticket: string; status: 'active' | 'dropped'; dropped_reason: string; danger: boolean; metaError?: string;
  /** meta.json "environments": the only environments it may go to (none = every one) */
  environments?: string[];
  /** changes that must be applied first */
  requires?: string[];
  hotfix?: { env: string; reason?: string };
  merges?: string[];
  /** lock / safety lint of deploy.sql */
  lint?: LintFinding[];
};
type ReleaseData = {
  changesDir?: string; catalog: Catalog | null; catalogError?: string; changes: ChangeRow[]; envs: string[]; active: string;
  /** the production environment (Settings › Environments › Production, else read from the names); '' = none */
  prodEnv?: string;
  /** per environment: the one a change must be on first; and the environments that need a sign-off */
  promoteFrom?: Record<string, string>; approvalEnvs?: string[];
  dbaName: string; projectTypes: string[]; changeKinds: string[]; error?: string; saveError?: string; saved?: string; requestId?: string;
  /** releases.json has changes git has not committed; releasesCommitted answers commitReleases */
  releasesUncommitted?: boolean; releasesCommitted?: string; releasesCommitMessage?: string;
};
type CaptureResult = { captureId: string; exitCode: number | null; data: Record<string, unknown> | unknown[] };
/** A deploy going on in the popup: which change is on, which are in, and how it ended */
type DeployRun = { state: 'running' | 'done' | 'failed'; now?: string; applied: string[]; failed?: string; error?: string };
type PlanChange = { change_id: string; project?: string; release?: string; kind?: string };

const RELEASE_STATUSES = ['planned', 'deployed', 'cancelled'];
const TYPE_LABEL: Record<string, string> = { new: 'New', bugfix: 'Bug fix', cr: 'CR', hotfix: 'Hotfix', other: 'Other' };

const kindOf = (c: ChangeRow) => c.kind || c.inferredKind;
const typeColor = (t?: string) => PROJECT_TYPE_COLORS[t ?? ''] ?? 'var(--dm-c-64748b)';
const envColor = (env: string, prod?: string) => ((prod !== undefined ? !!env && env === prod : /prod/i.test(env)) ? 'var(--dm-c-ef4444)' : /test|st|stag|uat/i.test(env) ? 'var(--dm-c-f59e0b)' : 'var(--dm-c-3b82f6)');
/** The production environment of the release data: what Settings says, else (older data) a name with prod, else the last */
const prodEnvOf = (d: { envs: string[]; prodEnv?: string } | null | undefined): string =>
  !d ? '' : d.prodEnv !== undefined ? d.prodEnv : d.envs.find(e => /prod/i.test(e)) ?? d.envs[d.envs.length - 1] ?? '';

function PencilIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
    </svg>
  );
}

/** Runs a runner command for this page only (dmcrCaptureResult), never in the Runner terminal. */
function useCapture() {
  const waiting = useRef(new Map<string, (r: CaptureResult) => void>());
  const progress = useRef(new Map<string, (text: string, ansi?: string) => void>());
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.data?.type === 'dmcrCaptureProgress') { progress.current.get(e.data.payload?.captureId)?.(String(e.data.payload?.text ?? ''), e.data.payload?.ansi as string | undefined); return; }
      if (e.data?.type !== 'dmcrCaptureResult') return;
      const r = e.data.payload as CaptureResult;
      progress.current.delete(r.captureId);
      const done = waiting.current.get(r.captureId);
      if (done) { waiting.current.delete(r.captureId); done(r); }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);
  /** onText: what the runner prints while it works, its debug log included (a deploy and its dry run) */
  return useCallback((args: string[], onText?: (text: string, ansi?: string) => void) => sharedRead(args, () => new Promise<CaptureResult>(resolve => {
    const captureId = `rel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (onText) progress.current.set(captureId, onText);
    waiting.current.set(captureId, resolve);
    postMsg({ type: 'runDmcr', payload: { args: [...args, '--json'], captureId, ...(onText ? { verbose: true } : {}) } });
  })), []);
}

const cleanError = (t: string) => t.replace(/^[\s\u2717\u2715]+/, '').replace(/^ERROR\s+/, '').split('\n')[0];
const cleanRun = (t: string) => t.replace(/\x1b\[[0-9;]*[mA-Za-z]/g, '').split('\n').map(l => l.trimEnd()).filter(Boolean).slice(0, 12).join('\n');
const errorText = (r: CaptureResult) => {
  const d = r.data as Record<string, unknown>;
  return String(d?.message ?? (Array.isArray(d?.problems) ? (d.problems as string[]).join('\n') : '') ?? `exit ${r.exitCode}`);
};

interface Props { visible: boolean; onRunInRunner: (args: string[]) => void; onOpenSettings: () => void }

export default function ReleasesPage({ visible, onRunInRunner, onOpenSettings }: Props) {
  const [data, setData] = useState<ReleaseData | null>(null);
  // what is applied on each environment (dmcr history); an environment that could not be read has its reason in errors
  const [history, setHistory] = useState<Record<string, { change_id: string; actor?: string }[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pulling, setPulling] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState(false);
  // dmcr approvals: whether this environment needs a sign-off, and each pending change's approval
  const [approvals, setApprovals] = useState<Record<string, Approvals | null>>({});
  const [approving, setApproving] = useState<{ env: string; release?: string; ids: string[] } | null>(null);
  const [ciOpen, setCiOpen] = useState(false);
  const [zdOpen, setZdOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [hotfixOpen, setHotfixOpen] = useState(false);
  // saved from the hotfix popup: its deploy opens once the page has read the new folder
  const [hotfixSaved, setHotfixSaved] = useState<{ id: string; env: string; danger: boolean } | null>(null);
  const [typedEnv, setTypedEnv] = useState('');
  const [committingReleases, setCommittingReleases] = useState(false);
  const isLight = useIsLightTheme();
  // the one-transaction script a DBA runs by hand for a danger_ change (dmcr manual-script)
  const [manual, setManual] = useState<{ id: string; env: string; revert?: boolean; script?: string; error?: string } | null>(null);
  // revert: the revert script of an applied danger_ change (a rollback DMCR blocks for it can go on once it ran)
  const openManualScript = async (id: string, env: string, revert = false) => {
    setManual({ id, env, revert });
    const r = await capture(['manual-script', id, ...(revert ? ['--revert'] : []), '--env', env]);
    const d = r.data as { script?: string } | null;
    setManual(r.exitCode === 0 && d?.script ? { id, env, revert, script: d.script } : { id, env, revert, error: errorText(r) });
  };
  // a danger_ change the DBA ran by hand without DMCR's script (that script records it itself): recorded with
  // repair --mark-applied, then its verify.sql must pass, else the record is undone and nothing changes
  const [markApplied, setMarkApplied] = useState<{ id: string; env: string; running?: boolean; error?: string } | null>(null);
  const runMarkApplied = async (id: string, env: string) => {
    setMarkApplied({ id, env, running: true });
    const rec = await capture(['repair', '--mark-applied', id, '--env', env]);
    if (rec.exitCode !== 0) { setMarkApplied({ id, env, error: errorText(rec) }); return; }
    const v = await capture(['verify', id, '--env', env]);
    if (v.exitCode !== 0) {
      await capture(['repair', '--mark-reverted', id, '--env', env]);
      setMarkApplied({ id, env, error: `verify.sql does not pass on ${env}, so it is not recorded: ${errorText(v)}` });
      return;
    }
    setMarkApplied(null);
    void refreshStatus();
  };
  // the changes a DBA runs by hand on this environment (danger_), all of them
  const [allManual, setAllManual] = useState<string | null>(null);
  // the change files viewer: one change (row click) or a project's changes (project row click)
  const [viewing, setViewing] = useState<{ ids: string[]; title?: ReactNode } | null>(null);
  // Round-trip test picker (dmcr test): from the Changes header (never-passed ticked) or a row (that one ticked)
  const [testPick, setTestPick] = useState<{ env: string; preselect?: string[] } | null>(null);
  const [initing, setIniting] = useState('');
  // the uncommitted-changes banner's first git answer: the page shows with it, never before it
  const [gitRead, setGitRead] = useState(false);
  useEffect(() => { if (gitRead) return; const t = setTimeout(() => setGitRead(true), 1500); return () => clearTimeout(t); }, [gitRead]);
  // Set up DMCR first: no DBA name, or an environment without its registry -> the setup wizard instead of the page
  // the setup wizard (DBA name, every environment set up) is the app-wide gate in App.tsx
  const [conflicts, setConflicts] = useState<ConflictReport | null>(null);
  const [tools, setTools] = useState<{ el: HTMLElement; which: 'tools' | 'new' } | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string; undo?: () => void } | null>(null);
  // An edit is committed and pushed before the host answers. What is saving shows on its row and the other edits wait:
  // releases.json is written whole, so a second save now would undo this one
  const [saving, setSaving] = useState<{ requestId: string; key: string; what: string } | null>(null);
  const saveSeq = useRef(0);
  const [deleting, setDeleting] = useState<string[] | null>(null);
  const [editRelease, setEditRelease] = useState<{ value: Release; isNew: boolean } | null>(null);
  const [editProject, setEditProject] = useState<{ value: Project; isNew: boolean } | null>(null);
  const [deleteProject, setDeleteProject] = useState<Project | null>(null);
  const [dropChange, setDropChange] = useState<{ id: string; reason: string } | null>(null);
  const [editChange, setEditChange] = useState<ChangeRow | null>(null);
  const [preview, setPreview] = useState<{ ask: DeployAsk; args: string[]; added: { id: string; neededBy: string }[]; loading: boolean; /** a dry run has answered */ checked?: boolean; changes?: PlanChange[]; dropped?: { change_id: string; reason: string }[]; blocked?: string[]; error?: string; run?: DeployRun } | null>(null);
  // the dry run refused: pending changes without project / requested by (the failure popup lists them)
  const [deployRefused, setDeployRefused] = useState<DeployRefusal | null>(null);
  const [rollback, setRollback] = useState<RollbackState | null>(null);
  const [rollbackEnv, setRollbackEnv] = useState('');
  // after a delete or a move: what puts it back, offered with the answer of that save
  const undoNext = useRef<(() => void) | null>(null);
  const capture = useCapture();
  // what the deploy popup is open for: an answer that comes after it was closed is ignored
  const openAsk = useRef<DeployAsk | null>(null);
  openAsk.current = preview?.ask ?? null;
  // the full log of the deploy popup: its dry runs, then the deploy
  const log = useRunLog();

  /* ── extension data ── */
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      // the action history could not be committed or pushed: the action itself stands, the next one tries again
      if (e.data?.type === 'actionHistorySaved') { if (e.data.payload?.error) setNotice({ kind: 'error', text: `Action history on ${e.data.payload.env}, not in git yet: ${e.data.payload.error}` }); return; }
      // the DBA name saved in the setup wizard or Settings: this page is locked or not by it, without leaving the tab
      if (e.data?.type === 'dbaProfile') { const dbaName = String(e.data.payload?.dbaName ?? ''); setData(d => d ? { ...d, dbaName } : d); return; }
      if (e.data?.type !== 'releaseData') return;
      const p = e.data.payload as ReleaseData;
      const answered = (e.data.payload as { requestId?: string }).requestId;
      if (answered) setSaving(x => (x?.requestId === answered ? null : x));
      if (p.error) { setNotice({ kind: 'error', text: p.error }); return; }
      setData(p);
      setCommittingReleases(false);
      const undo = answered ? undoNext.current ?? undefined : undefined;
      if (answered) undoNext.current = null;
      if (p.saveError) setNotice({ kind: 'error', text: p.saveError });
      else if (p.releasesCommitted) { const file = String((p as { commitFile?: string }).commitFile ?? 'releases.json'); setNotice({ kind: 'ok', text: p.releasesCommitMessage ? `${file}: ${p.releasesCommitMessage}` : p.releasesCommitted === 'nothing to commit' ? `${file}: nothing to commit` : `${file} committed (${p.releasesCommitted})`, undo }); }
      else if (p.saved) setNotice({ kind: 'ok', text: p.saved === 'catalog' ? 'releases.json saved' : `${p.saved}/meta.json saved`, undo });
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);
  useEffect(() => { if (visible) postMsg({ type: 'getReleaseData' }); }, [visible]);
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), notice.undo ? 12_000 : 4000); return () => clearTimeout(t); }, [notice]);

  /* ── what every environment has ── */
  const envKey = (data?.envs ?? []).join('|');
  const statusSeq = useRef(0);
  // One read per environment, its registry; what is going, test only or waiting comes from the files here. Each column
  // fills in when its own answer is in, so a slow or unreachable environment never holds up the others.
  const refreshStatus = useCallback(async () => {
    const envs = envKey ? envKey.split('|') : [];
    if (!envs.length) return;
    const my = ++statusSeq.current;
    setLoadingStatus(true);
    const signed = new Set(data?.approvalEnvs ?? []);
    await Promise.all(envs.map(async e => {
      const [h, ap] = await Promise.all([capture(['history', '--env', e]), signed.has(e) ? capture(['approvals', '--env', e]) : null]);
      if (my !== statusSeq.current) return;
      const ok = h.exitCode === 0 && Array.isArray(h.data);
      setHistory(x => { const n = { ...x }; if (ok) n[e] = h.data as { change_id: string; actor?: string }[]; else delete n[e]; return n; });
      setErrors(x => { const n = { ...x }; if (ok) delete n[e]; else n[e] = cleanError(errorText(h)); return n; });
      const apd = ap?.data as { required?: boolean; approvers?: string[]; changes?: ApprovalRow[] } | null | undefined;
      setApprovals(x => ({ ...x, [e]: ap?.exitCode === 0 && apd && Array.isArray(apd.changes) ? { required: !!apd.required, approvers: apd.approvers ?? [], byId: Object.fromEntries(apd.changes.map(c => [c.change_id, c])) } : null }));
    }));
    if (my === statusSeq.current) setLoadingStatus(false);
  }, [envKey, data?.approvalEnvs, capture]);
  const notHere = useMemo(() => {
    const mine = new Set((data?.changes ?? []).map(c => c.id)), out: { env: string; change_id: string; actor?: string }[] = [];
    for (const [env, rows] of Object.entries(history)) for (const r of rows) if (r.change_id && !mine.has(r.change_id) && !out.some(x => x.change_id === r.change_id)) out.push({ env, ...r });
    return out.sort((a, b) => a.change_id.localeCompare(b.change_id));
  }, [history, data?.changes]);
  useEffect(() => {
    const h = (e: MessageEvent) => {
      if (e.data?.type !== 'gitSynced' || e.data.payload?.action !== 'pull') return;
      setPulling(false);
      setNotice({ kind: e.data.payload.ok ? 'ok' : 'error', text: e.data.payload.message ?? '' });
      postMsg({ type: 'getReleaseData' });
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);
  // read again when the tab opens, or the environments, change folders or files change; not each time the same data arrives
  const changesKey = (data?.changes ?? []).map(c => c.id).join('|');
  useEffect(() => { if (visible && envKey && data) void refreshStatus(); }, [visible, envKey, changesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // a deploy or rollback ended in the Runner while this tab is already open: read the environments again
  useEffect(() => {
    if (!visible) return;
    const h = (e: MessageEvent) => { if (e.data?.type === 'terminalExit') void refreshStatus(); };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, [visible, refreshStatus]);
  /* ── edits ── */
  const catalog: Catalog = useMemo(() => data?.catalog ?? { releases: [], projects: [] }, [data?.catalog]);
  const prodEnv = prodEnvOf(data);
  const board = useMemo(() => new Board(catalog, data?.changes ?? [], orderEnvs(data?.envs ?? [], prodEnv),
    Object.fromEntries(Object.entries(history).map(([e, r]) => [e, new Set(r.map(x => x.change_id))])), data?.promoteFrom ?? {}, prodEnv), [catalog, data?.changes, data?.envs, data?.promoteFrom, history, prodEnv]);
  const testEnv = testEnvOf(board.order, prodEnv);
  const rowsById = useMemo(() => new Map((data?.changes ?? []).map(c => [c.id, c as BoardRow])), [data?.changes]);
  const appliedOn = (id: string) => board.order.filter(e => board.applied[e]?.has(id));
  const startSave = (key: string, what: string) => {
    if (saving) { setNotice({ kind: 'error', text: 'Still saving the last edit: try again in a moment' }); return ''; }
    const requestId = `rl-save-${++saveSeq.current}`;
    setSaving({ requestId, key, what });
    return requestId;
  };
  const saveCatalog = (next: Catalog, key: string, what: string, changeProjects?: Record<string, string>) => {
    const requestId = startSave(key, what);
    if (requestId) postMsg({ type: 'saveReleaseCatalog', payload: { catalog: next, requestId, changeProjects } });
  };
  const patchChange = (changeId: string, patch: Record<string, string | string[] | null>) => {
    const requestId = startSave(`change:${changeId}`, 'edit');
    if (requestId) postMsg({ type: 'updateChangeMeta', payload: { changeId, patch, requestId } });
  };
  const patchProjects = (fn: (p: Project) => Project, what: string, key = 'projects') => { const c = latest.current; saveCatalog({ ...c, projects: c.projects.map(fn) }, key, what); };
  // an undo runs later, on the catalog as it is by then
  const latest = useRef(catalog);
  latest.current = catalog;
  const undoDelete = useRef<(gone: Release[], was: Map<string, string>) => void>(() => undefined);
  undoDelete.current = (gone, was) => saveCatalog({ ...catalog, releases: [...catalog.releases, ...gone.filter(g => !catalog.releases.some(r => r.id === g.id))],
    projects: catalog.projects.map(p => (was.has(p.id) && !p.release ? { ...p, release: was.get(p.id) } : p)) }, 'releases', 'edit');
  const undoProject = useRef<(gone: Project, ids: string[]) => void>(() => undefined);
  undoProject.current = (gone, ids) => { if (!catalog.projects.some(p => p.id === gone.id)) saveCatalog({ ...catalog, projects: [...catalog.projects, { ...gone, release: catalog.releases.some(r => r.id === gone.release) ? gone.release : '' }] }, 'projects', 'edit', Object.fromEntries(ids.map(id => [id, gone.id]))); };
  /** How far something may be told to go (how many environments): never short of where it already is */
  const stopsFor = (cs: { id: string }[]) => board.order.map((_, i) => i + 1).filter(k => k > board.furthest(cs));
  const upsertRelease = (r: Release, isNew: boolean, oldId?: string) => {
    const releases = isNew ? [...catalog.releases, r] : catalog.releases.map(x => (x.id === oldId ? r : x));
    // a renamed release (only before anything of it is deployed) takes its projects along
    const renamed = !isNew && !!oldId && oldId !== r.id;
    const projects = renamed ? catalog.projects.map(p => (p.release === oldId ? { ...p, release: r.id } : p)) : catalog.projects;
    const was = catalog.releases.find(x => x.id === oldId);
    saveCatalog({ ...catalog, releases, projects }, `release:${r.id}`, !!was && !!was.archived !== !!r.archived ? 'archive' : 'edit');
  };
  /** Why a release id cannot change any more: something of it is deployed (dmcr.change_log records release_id) */
  const releaseIdLock = (id: string): string | undefined => {
    const deployedOn = board.order.filter(e => board.changesIn(id).some(c => board.applied[e]?.has(c.id)));
    if (deployedOn.length) return `The id is fixed: changes of this release are deployed on ${deployedOn.join(' and ')}, and the registry (release_id) records it.`;
    if (!board.loaded) return 'The id can change once every environment has been read (Refresh).';
    return undefined;
  };
  const upsertProject = (p: Project, isNew: boolean, oldId?: string) => {
    const projects = isNew ? [...catalog.projects, p] : catalog.projects.map(x => (x.id === oldId ? p : x));
    const was = catalog.projects.find(x => x.id === oldId);
    const what = !was || (was.status === 'dropped') === (p.status === 'dropped') ? 'edit' : p.status === 'dropped' ? 'drop' : 'restore';
    saveCatalog({ ...catalog, projects }, `project:${p.id}`, what);
  };

  const changesByProject = useMemo(() => {
    const m: Record<string, ChangeRow[]> = {};
    for (const c of data?.changes ?? []) (m[c.project] ??= []).push(c);
    return m;
  }, [data?.changes]);
  // the Deployments tab: release, project and type of a change that ran
  const infoOf = useCallback((id: string) => {
    const c = board.change.get(id);
    if (!c) return undefined;
    const p = board.project.get(c.project), r = p?.release ? catalog.releases.find(x => x.id === p.release) : undefined;
    return { project: c.project, projectName: p?.name || c.project, type: (p?.type ?? '').toLowerCase(), release: p?.release ?? '', releaseName: r?.name || (p?.release ?? ''), hotfix: !!c.hotfix, merge: !!rowsById.get(id)?.merges?.length };
  }, [board, catalog, rowsById]);
  const previewProblems = useMemo(() => preview?.blocked?.length ? parsePlanProblems(preview.blocked) : null, [preview?.blocked]);
  /** What a rocket, a project or the ticked changes would deploy: the changes they require come along. Nothing runs yet. */
  const openPreview = (ask: DeployAsk) => {
    const { ids, added } = board.withRequired(ask.ids, ask.env);
    // a hotfix goes before the environment it normally comes from: only said with the list of changes
    const jumps = ids.some(id => board.jumps(id, ask.env));
    const args = [...(ask.scope && !added.length && !jumps ? ask.scope : ['--only', ids.join(',')]), ...(jumps ? ['--hotfix'] : []), '--env', ask.env];
    setTypedEnv('');
    // from what the board knows; a dry run or the deploy says the same or corrects it
    const expected = ids.map(id => { const c = board.change.get(id), row = data?.changes.find(x => x.id === id); return { change_id: id, project: c?.project, release: board.project.get(c?.project ?? '')?.release, kind: row ? kindOf(row) : undefined }; });
    log.reset();
    setPreview({ ask, args, added, loading: false, changes: expected });
  };

  /** The dry run of the open deploy popup, when asked for */
  const runDry = async () => {
    if (!preview) return;
    const { ask, args } = preview, mine = () => openAsk.current === ask;
    const put = (v: Partial<NonNullable<typeof preview>>) => setPreview(x => (x?.ask === ask ? { ...x, ...v } : x));
    put({ loading: true, checked: false, error: undefined, blocked: undefined });
    log.start(['deploy', ...args, '--dry-run'], true);
    const r = await capture(['deploy', ...args, '--dry-run'], (text, ansi) => { if (mine()) log.add(text, ansi); });
    if (!mine()) return;
    log.end(r.exitCode === 0);
    const d = r.data as { status?: string; changes?: PlanChange[]; dropped?: { change_id: string; reason: string }[]; blocked?: string[]; message?: string; code?: string };
    const refusal = deployRefusalOf(d, ask.env);
    if (refusal) { setPreview(null); setDeployRefused(refusal); return; }
    // blocked: what the real deploy would refuse (promotion gate, edited applied files, order, requires, sign-off)
    if (r.exitCode === 0 && (d.status === 'dry_run' || d.status === 'ok')) put({ loading: false, checked: true, changes: d.changes ?? [], dropped: d.dropped ?? [], blocked: (d.blocked ?? []).filter(Boolean) });
    else put({ loading: false, error: errorText(r) });
  };

  /** Runs the deploy of the popup here, dry run or not (the runner makes the same checks first): each change ticks off as the runner applies it */
  const runDeploy = async () => {
    if (!preview) return;
    const plan = new Set((preview.changes ?? []).map(c => c.change_id));
    const put = (fn: (r: DeployRun) => DeployRun) => setPreview(x => (x ? { ...x, run: fn(x.run ?? { state: 'running', applied: [] }) } : x));
    put(() => ({ state: 'running', applied: [] }));
    log.start(['deploy', ...preview.args]);
    const r = await capture(['deploy', ...preview.args], (text, ansi) => {
      log.add(text, ansi);
      for (const line of text.split(/\r?\n/)) {
        const on = /Evaluating change: (\S+)/.exec(line)?.[1], ok = /(\S+) applied successfully/.exec(line)?.[1];
        if (ok && plan.has(ok)) put(x => (x.applied.includes(ok) ? x : { ...x, applied: [...x.applied, ok], now: x.now === ok ? undefined : x.now }));
        else if (on && plan.has(on)) put(x => ({ ...x, now: on }));
      }
    });
    log.end(r.exitCode === 0);
    // refused before anything ran
    const refusal = deployRefusalOf(r.data, preview.ask.env);
    if (refusal) { setPreview(null); setDeployRefused(refusal); return; }
    const d = r.data as { changes?: { change_id: string; status: string; error?: string }[]; message?: string } | null;
    const done = (d?.changes ?? []).filter(c => c.status === 'success').map(c => c.change_id), bad = (d?.changes ?? []).find(c => /^fail/.test(c.status));
    put(x => ({ state: r.exitCode === 0 ? 'done' : 'failed', applied: [...new Set([...x.applied, ...done])], failed: r.exitCode === 0 ? undefined : bad?.change_id ?? x.now, error: r.exitCode === 0 ? undefined : cleanRun(bad?.error ?? errorText(r)) }));
    void refreshStatus();
  };

  useEffect(() => {
    if (!hotfixSaved || !board.change.has(hotfixSaved.id)) return;
    const { id, env, danger } = hotfixSaved;
    setHotfixSaved(null);
    if (danger) void openManualScript(id, env); else openPreview({ title: id, env, ids: [id], waiting: 0, never: 0 });
  }, [hotfixSaved, board]); // eslint-disable-line react-hooks/exhaustive-deps

  // Finished releases archive by themselves (Settings > General: how many days after their date; releases.json
  // "settings"), once per reading of the environments. One taken out of the archive by hand (keep_active) stays.
  const autoArchived = useRef<unknown>(null);
  useEffect(() => {
    if (board.loaded && !loadingStatus && data?.catalog) finishedStore.set(board.waitingForArchive(localDay()));
    if (!board.loaded || loadingStatus || saving || !data?.catalog || !data.dbaName || autoArchived.current === history) return;
    autoArchived.current = history;
    const day = localDay();
    const due = board.dueForArchive(day);
    if (!due.length) return;
    const ids = new Set(due.map(r => r.id)), names = due.map(r => r.name || r.id).join(', '), days = (catalog.settings?.auto_archive ?? AUTO_ARCHIVE_DEFAULT).days;
    const note = `Archived ${names}: finished, and its date was ${days ? `${plural(days, 'day')} ago or more` : 'reached'}`;
    postMsg({ type: 'saveReleaseCatalog', payload: {
      catalog: { ...catalog, releases: catalog.releases.map(r => (ids.has(r.id) ? { ...r, archived: true, archived_at: day, archived_auto: true } : r)) },
      commit: `chore(dmcr): auto-archive ${names} (finished)`, note } });
    setNotice({ kind: 'ok', text: note });
  }, [board, loadingStatus, saving]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data) {
    return <div className="rl-page"><div className="rl-loading-page"><SetupCheckLoader envs={[]} /></div></div>;
  }
  // The DBA name is required before anything is created, deployed or rolled back here
  const locked = !data.dbaName;
  const lockedWhy = locked ? 'Set your DBA name first (Settings > DMCR Config)' : undefined;

  // Releases, projects and changes come from the files here and show at once; what each environment says (a few
  // seconds of runner calls) fills in over skeletons. Only git's first answer holds the page, so its banner never
  // pops in late.
  const fullLoad = !gitRead;
  const today = localDay();
  const order = board.order;
  const conflictIds = new Set((conflicts?.conflicts ?? []).filter(c => !c.resolved && c.status === 'conflict').flatMap(c => [c.ours.project, c.theirs.project]).filter(Boolean));
  const openConflicts = (conflicts?.conflicts ?? []).filter(c => !c.resolved).length;
  const firstRelease = () => [...catalog.releases].filter(r => !r.archived).sort((a, b) => (a.date || a.id).localeCompare(b.date || b.id)).find(r => (r.date || r.id) >= today)?.id ?? catalog.releases.find(r => !r.archived)?.id ?? '';
  const newRelease = () => setEditRelease({ value: { id: '', date: '', status: 'planned' }, isNew: true });
  const newProject = (release: string) => setEditProject({ value: { id: '', type: 'new', release, status: 'active' }, isNew: true });
  const openRollback = (scope: 'release' | 'project', id?: string) => {
    const cs = !id ? data.changes : scope === 'release' ? board.changesIn(id) : board.changesOf(id);
    // the furthest environment that is not production first: rolling production back is picked on purpose
    const on = order.filter(e => cs.some(c => board.applied[e]?.has(c.id)));
    setRollbackEnv(on.filter(e => e !== prodEnv).pop() ?? on[0] ?? order[0] ?? '');
    setRollback({ ...newRollback(catalog), scope, ...(id ? (scope === 'release' ? { releases: [id] } : { projects: [id] }) : {}) });
  };
  const moveProjects = (ids: string[], to: string) => {
    const set = new Set(ids), from = new Map(catalog.projects.filter(p => set.has(p.id)).map(p => [p.id, p.release ?? '']));
    undoNext.current = () => patchProjects(p => (from.has(p.id) ? { ...p, release: from.get(p.id) } : p), 'move');
    patchProjects(p => (set.has(p.id) ? { ...p, release: to } : p), 'move', ids.length === 1 ? `project:${ids[0]}` : undefined);
  };
  const act: BoardActions = {
    deploy: d => openPreview(d),
    approve: (env, ids, release) => setApproving({ env, ids, release }),
    manualScript: (id, env) => void openManualScript(id, env),
    markApplied: (id, env) => setMarkApplied({ id, env }),
    openFiles: (ids, title) => setViewing({ ids, title }),
    newProject,
    newTestRelease: () => setEditRelease({ value: { id: '', date: '', status: 'planned', environments: order.slice(0, order.indexOf(testEnv) + 1) }, isNew: true }),
    editRelease: r => setEditRelease({ value: { ...r }, isNew: false }),
    editProject: p => setEditProject({ value: { ...p }, isNew: false }),
    editChange: id => setEditChange(data.changes.find(c => c.id === id) ?? null),
    archive: (ids, on) => {
      const set = new Set(ids);
      saveCatalog({ ...catalog, releases: catalog.releases.map(r => (!set.has(r.id) ? r : on ? { ...r, archived: true, archived_at: today, archived_auto: undefined, keep_active: undefined }
        : { ...r, archived: undefined, archived_at: undefined, archived_auto: undefined, keep_active: board.finished(board.changesIn(r.id)) || undefined })) }, ids.length === 1 ? `release:${ids[0]}` : 'releases', 'archive');
    },
    deleteReleases: setDeleting,
    deleteProject: id => setDeleteProject(catalog.projects.find(p => p.id === id) ?? null),
    moveProjects,
    setLimit: (kind, id, envs) => {
      if (kind === 'change') { patchChange(id, { environments: envs ?? null }); return; }
      const put = <T extends { id: string; environments?: string[] }>(x: T): T => (x.id === id ? { ...x, environments: envs } : x);
      saveCatalog(kind === 'release' ? { ...catalog, releases: catalog.releases.map(put) } : { ...catalog, projects: catalog.projects.map(put) }, `${kind}:${id}`, 'edit');
    },
    notGoing: (kind, id) => { if (kind === 'change') setDropChange({ id, reason: '' }); else { const p = catalog.projects.find(x => x.id === id); if (p) setEditProject({ value: { ...p, status: 'dropped' }, isNew: false }); } },
    bringBack: (kind, id) => { if (kind === 'change') patchChange(id, { status: '', dropped_reason: '' }); else { const p = catalog.projects.find(x => x.id === id); if (p) upsertProject({ ...p, status: 'active', dropped_reason: undefined }, false, id); } },
    rollback: openRollback,
    test: id => { const env = order.find(e => e !== prodEnv && board.state(board.change.get(id)!, e) === 'ready'); if (env) setTestPick({ env, preselect: [id] }); },
    openSettings: () => window.dispatchEvent(new CustomEvent('dmcr:open-settings', { detail: 'lists' })),
  };
  const deleteReleases = (ids: string[]) => {
    const gone = catalog.releases.filter(r => ids.includes(r.id)), was = new Map(catalog.projects.filter(p => p.release && ids.includes(p.release)).map(p => [p.id, p.release!]));
    undoNext.current = () => undoDelete.current(gone, was);
    saveCatalog({ ...catalog, releases: catalog.releases.filter(r => !ids.includes(r.id)), projects: catalog.projects.map(p => (was.has(p.id) ? { ...p, release: '' } : p)) }, 'releases', 'delete');
  };
  const removeProject = (p: Project) => {
    const ids = board.changesOf(p.id).map(c => c.id);
    undoNext.current = () => undoProject.current(p, ids);
    saveCatalog({ ...catalog, projects: catalog.projects.filter(x => x.id !== p.id) }, `project:${p.id}`, 'delete', Object.fromEntries(ids.map(id => [id, ''])));
  };
  // what runs by hand (danger_) and could run now, per environment
  const byHand = order.map(env => ({ env, ids: data.changes.filter(c => c.danger && board.state(c, env) === 'manual' && board.applied[env]).map(c => c.id) })).filter(x => x.ids.length);
  const testable = order.filter(e => e !== prodEnv);
  const toSync = board.hotfixesToSync();
  const hotfixOf = (id: string) => (conflicts?.conflicts ?? []).filter(c => c.hotfix && c.ours.changeId === id);
  // rolling one of these back where the hotfix is puts back the lines from before the hotfix
  const losesFix = (ids: string[], env: string) => (conflicts?.conflicts ?? []).filter(c => c.hotfix?.env === env && ids.includes(c.theirs.changeId) && !ids.includes(c.ours.changeId) && board.applied[env]?.has(c.ours.changeId)).map(c => `${c.theirs.changeId} goes back to the ${c.object} from before the hotfix ${c.ours.changeId}: make the hotfix again after this.`);
  const importFrom = testEnv && testEnv !== prodEnv ? testEnv : '';
  const jumping = !!preview?.args.includes('--hotfix');
  return (
    <div className={`rl-page${fullLoad ? ' rl-page--loading' : ''}${saving ? ' rl-page--saving' : ''}`}>
      <div className="rl-head">
        <div className="rl-head-title">
          <span className="rl-title">Releases</span>
          {data.dbaName && <ChipView size="md" icon={<UserCheckIcon size={13} />} label={`DBA: ${data.dbaName}`} color="var(--dm-c-22c55e)" onClick={onOpenSettings} />}
        </div>
        <div className="rl-head-actions">
          <ButtonView variant="primary" accentColor="var(--dm-c-6366f1)" iconLeft={<PlusIcon size={13} />} label="New" disabled={locked} title={lockedWhy} onClick={e => setTools({ el: e.currentTarget as HTMLElement, which: 'new' })} />
          <ButtonView variant="secondary" iconLeft={<SettingsIcon size={13} />} label="Tools" onClick={e => setTools({ el: e.currentTarget as HTMLElement, which: 'tools' })} />
          <ButtonView variant="ghost" iconLeft={<RefreshIcon size={13} />} label="Refresh" loading={loadingStatus} onClick={() => { invalidateRunnerReads(); postMsg({ type: 'getReleaseData' }); void refreshStatus(); }} />
          {data.releasesUncommitted && (
            <ButtonView {...(isLight ? { variant: 'primary' as const, accentColor: 'var(--dm-c-22c55e)' } : { variant: 'secondary' as const, color: 'var(--dm-c-4ade80)' })} iconLeft={<GithubMarkIcon size={13} />} loading={committingReleases}
              label={committingReleases ? 'Committing…' : 'Commit releases.json'} disabled={committingReleases}
              title="Releases, projects, not-going and moves are saved to releases.json; commit it (and push when the repository has a remote)"
              onClick={() => { setCommittingReleases(true); postMsg({ type: 'commitReleases', payload: { requestId: `commit-releases-${Date.now()}` } }); }} />
          )}
        </div>
      </div>
      <ContextMenuView open={!!tools} anchorEl={tools?.el ?? null} onClose={() => setTools(null)} width="lg" align="left" items={tools?.which === 'new' ? [
        { id: 'release', label: 'Release', description: 'A date you ship on, or a test only one', icon: <CalendarIcon size={13} />, onClick: newRelease },
        { id: 'project', label: 'Project', description: 'Work that goes out together', icon: <PackageDependencyIcon size={13} />, onClick: () => newProject(firstRelease()) },
        ...(prodEnv && data.promoteFrom?.[prodEnv] ? [{ id: 'hotfix', label: `Hotfix from ${prodEnv}`, description: `Fix what ${prodEnv} runs, before ${testEnv}`, icon: <ShieldAlertIcon size={13} />, danger: true, onClick: () => setHotfixOpen(true) }] : []),
        { id: 'zd', label: 'Zero-downtime change', description: catalog.projects.length ? 'Rename or retype without locking the table' : 'Add a project first', icon: <SplitVerticalIcon size={13} />, disabled: !catalog.projects.length, onClick: () => setZdOpen(true) },
      ] : [
        { id: 'rb', label: 'Roll back', description: 'Releases, projects or only some kinds', icon: <UndoIcon size={13} />, disabled: locked || !catalog.projects.length, onClick: () => openRollback('project') },
        ...testable.slice(0, 1).map(() => ({ id: 'test', label: 'Round-trip test', description: `Deploy, check and undo on ${testEnv}: nothing stays`, icon: <TestTubeIcon size={13} />, disabled: !data.changes.length, onClick: () => setTestPick({ env: testEnv }) })),
        ...(importFrom && prodEnv ? [{ id: 'import', label: `Import from ${importFrom}`, description: catalog.projects.length ? `SQL someone already ran on ${importFrom} by hand` : 'Add a project first', icon: <FolderImportIcon size={13} />, disabled: locked || !catalog.projects.length, onClick: () => setImportOpen(true) }] : []),
        { id: 'arch', label: 'Archive settings', description: 'When finished releases archive by themselves', icon: <SettingsIcon size={13} />, onClick: () => window.dispatchEvent(new CustomEvent('dmcr:open-settings', { detail: 'lists' })) },
        { id: 'ci', label: 'Set up CI', description: 'Check every pull request on GitHub', icon: <PullRequestIcon size={13} />, onClick: () => setCiOpen(true) },
      ]} />

      <UncommittedBanner onLoaded={() => setGitRead(true)} />
      {fullLoad && <div className="rl-loading-page"><SetupCheckLoader envs={data.envs} /></div>}

      {!data.dbaName && (
        <div className="rl-notice rl-notice--required">
          <UserCheckIcon size={14} />
          <span><b>Your DBA name is required.</b> Every release, project and change records who created it. Set it once in Settings &gt; DMCR Config.</span>
          <ButtonView variant="secondary" color="var(--dm-c-fbbf24)" iconLeft={<UserCheckIcon size={12} />} label="Set DBA name" onClick={onOpenSettings} />
        </div>
      )}
      {saving && <div className="rl-notice rl-notice--info" data-testid="rl-saving"><LoaderView variant="spinner" size="sm" /><span>Saving, then committing and pushing it for the other DBAs…</span></div>}
      {!saving && notice && <div className={`rl-notice rl-notice--${notice.kind}`}>{notice.kind === 'ok' ? <CheckCircleIcon size={13} /> : <WarningTriangleIcon size={13} />}<span>{notice.text}</span>{notice.undo && <ButtonView variant="secondary" iconLeft={<UndoIcon size={12} />} label="Undo" onClick={() => { const u = notice.undo!; setNotice(null); u(); }} />}</div>}
      {notHere.length > 0 && !loadingStatus && (
        <div className="rl-notice rl-notice--warn" data-testid="rl-not-here">
          <WarningTriangleIcon size={13} />
          <span>{notHere.length === 1 ? <><b>{notHere[0].change_id}</b> applied on {notHere[0].env}{notHere[0].actor ? ` by ${notHere[0].actor}` : ''}, not in your folder</>
            : <><b>{notHere.length} changes</b> already applied are not in your folder ({notHere.slice(0, 4).map(r => `${r.change_id} on ${r.env}`).join(', ')}{notHere.length > 4 ? ', …' : ''})</>}: another DBA deployed {notHere.length === 1 ? 'it' : 'them'}. Pull to get {notHere.length === 1 ? 'it' : 'them'}.</span>
          <ButtonView variant="secondary" color="var(--dm-c-fbbf24)" label={pulling ? 'Pulling…' : 'Pull'} loading={pulling} onClick={() => { setPulling(true); postMsg({ type: 'gitPull' }); }} />
        </div>
      )}
      {data.catalogError && <div className="rl-notice rl-notice--error"><WarningTriangleIcon size={13} /><span>releases.json could not be read: {data.catalogError}</span></div>}
      {order.filter(e => errors[e]).map(e => (/registry not found/i.test(errors[e]) ? (
        <div key={e} className="rl-notice rl-notice--info">
          <ShieldAlertIcon size={14} />
          <span><b>DMCR is not set up on {e} yet.</b> Set up creates its registry (the dmcr schema that records what is applied), once per database.</span>
          <ButtonView variant="primary" accentColor="var(--dm-c-6366f1)" label={initing === e ? 'Setting up' : `Set up DMCR on ${e}`} loading={initing === e} disabled={!!initing}
            onClick={async () => { setIniting(e); const r = await capture(['init', '--env', e]); setIniting(''); if (r.exitCode !== 0) setErrors(x => ({ ...x, [e]: cleanError(errorText(r)) })); else void refreshStatus(); }} />
        </div>
      ) : (
        <div key={e} className="rl-notice rl-notice--warn"><WarningTriangleIcon size={13} /><span><b>{e}</b> could not be read: {errors[e]}</span></div>
      )))}
      {toSync.map(({ change, on, missing }) => {
        const env = missing[0], cs = hotfixOf(change.id), todo = cs.find(c => !c.resolved), merges = cs.map(c => c.resolved?.changeId ?? '').filter(id => id && !board.applied[env]?.has(id));
        return (
          <div key={change.id} className="rl-notice rl-notice--error" data-testid="rl-hotfix-sync"><ShieldAlertIcon size={14} />
            <span><b className="rl-mono">{change.id}</b> is on {on}, not on {missing.join(' or ')}. {todo ? <>{todo.theirs.project} changes <code>{todo.object}</code> too: merge them first, so {env} keeps both.</> : merges.length ? `It is merged: deploy both to ${env}.` : `Deploy it to ${env} too.`}</span>
            {todo ? <ButtonView variant="secondary" color="var(--dm-c-f87171)" label="Merge" disabled={locked} onClick={() => window.dispatchEvent(new CustomEvent('dmcr:open-conflict', { detail: todo.id }))} />
              : <ButtonView variant="secondary" color="var(--dm-c-f87171)" iconLeft={<RocketLaunchIcon size={12} />} label={`Sync to ${env}`} disabled={locked} onClick={() => openPreview({ title: change.id, env, ids: [change.id, ...new Set(merges)], waiting: 0, never: 0 })} />}
          </div>
        );
      })}
      {byHand.map(({ env, ids }) => (
        <div key={env} className="rl-notice rl-notice--warn"><ShieldAlertIcon size={13} /><span><b>{plural(ids.length, 'change')} to run by hand on {env}</b> (danger_): a deploy never runs {ids.length === 1 ? 'it' : 'them'}.</span>
          <ButtonView variant="secondary" color="var(--dm-c-fbbf24)" label="Show" onClick={() => setAllManual(env)} /></div>
      ))}

      <ReleasesBoard board={board} rows={rowsById} testEnv={testEnv} errors={errors} approvals={approvals} today={today} lockedWhy={lockedWhy} savingKey={saving?.key}
        conflictProjects={conflictIds} conflictCount={openConflicts} act={act}
        conflicts={<ConflictsCard visible={visible} dbaName={data.dbaName} onReport={setConflicts} onChanged={() => postMsg({ type: 'getReleaseData' })} />}
        runs={<DeploymentsTab envs={order} prod={prodEnv} capture={capture} openFiles={ids => setViewing({ ids })} info={infoOf} version={history} />}
        empty={(
          <div className="rl-steps">
            {([
              { n: 1, badge: 'Release', color: 'var(--dm-c-818cf8)', icon: <CalendarIcon size={18} />, title: 'Add a release', desc: 'A date you ship on, or a test only one that never goes to production.', blocked: lockedWhy ?? '', action: newRelease },
              { n: 2, badge: 'Project', color: 'var(--dm-c-34d399)', icon: <PackageDependencyIcon size={18} />, title: 'Add its projects', desc: 'New work, a bug fix or a CR. Move a project to another release, or mark it not going.', blocked: lockedWhy ?? 'Add a release first', action: () => newProject('') },
              { n: 3, badge: 'Changes', color: 'var(--dm-c-60a5fa)', icon: <LayersIcon size={18} />, title: 'Assign changes', desc: 'Pick the project on the change card when you save it.', blocked: 'Add a project first', action: () => undefined },
            ]).map(st => (
              <div key={st.n} className={`rl-step${st.blocked ? ' rl-step--blocked' : ''}`} style={{ ['--rl-c' as string]: st.color }}
                role="button" tabIndex={st.blocked ? -1 : 0} aria-disabled={!!st.blocked} title={st.blocked || undefined}
                onClick={() => { if (!st.blocked) st.action(); }}
                onKeyDown={e => { if (!st.blocked && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); st.action(); } }}>
                <span className="rl-step-num">{st.n}</span>
                <span className="rl-step-icon">{st.icon}</span>
                <span className="rl-step-badge">{st.badge}</span>
                <span className="rl-step-title">{st.title}</span>
                <span className="rl-step-desc">{st.desc}</span>
                {st.blocked && <span className="rl-step-blocked">{st.blocked}</span>}
              </div>
            ))}
          </div>
        )} />

      {ciOpen && <CiSetupModal onClose={() => setCiOpen(false)} />}
      {importOpen && <ImportModal envs={data.envs} prodEnv={prodEnv} projects={catalog.projects} onClose={() => setImportOpen(false)} onDone={() => { postMsg({ type: 'getReleaseData' }); void refreshStatus(); }} />}
      {hotfixOpen && <HotfixModal envs={data.envs} prodEnv={prodEnv} promoteFrom={data.promoteFrom ?? {}} order={order} catalog={catalog} today={today} dbaName={data.dbaName} onClose={() => setHotfixOpen(false)}
        onSaved={(id, env, danger, note) => { setHotfixOpen(false); setHotfixSaved({ id, env, danger }); setNotice({ kind: 'ok', text: `${id}: ${note}` }); postMsg({ type: 'getReleaseData' }); postMsg({ type: 'getConflicts' }); }} />}
      {zdOpen && <ZeroDowntimeModal projects={catalog.projects} onClose={() => setZdOpen(false)} onCreated={() => postMsg({ type: 'getReleaseData' })} />}
      {approving && (
        <ApproveModal env={approving.env} release={approving.release} ids={approving.ids} by={data.dbaName} approvals={approvals[approving.env] ?? null} capture={capture}
          onClose={() => setApproving(null)} onDone={() => { setApproving(null); void refreshStatus(); }} />
      )}
      {testPick && <TestPicker key={testPick.env} extra={['--env', testPick.env]} preselect={testPick.preselect}
        onRun={args => { setTestPick(null); onRunInRunner(args); }} onClose={() => setTestPick(null)} />}
      {viewing && viewing.ids.length > 0 && <ChangeSqlViewer changeIds={viewing.ids} title={viewing.title} onClose={() => setViewing(null)} />}

      {/* ── Modals ── */}
      {editRelease && (
        <ReleaseModal
          state={editRelease}
          existing={catalog.releases.map(r => r.id)}
          idLock={editRelease.isNew ? undefined : releaseIdLock(editRelease.value.id)}
          onClose={() => setEditRelease(null)}
          onSave={(r, oldId) => { upsertRelease(r, editRelease.isNew, oldId); setEditRelease(null); }}
          stops={stopsFor(editRelease.isNew ? [] : board.changesIn(editRelease.value.id))} order={order} testEnv={testEnv}
          noDelete={editRelease.isNew ? '' : board.noDelete(board.changesIn(editRelease.value.id))}
          onDelete={editRelease.isNew ? undefined : () => { setDeleting([editRelease.value.id]); setEditRelease(null); }}
        />
      )}
      {editProject && (
        <ProjectModal
          state={editProject}
          releases={catalog.releases}
          types={data.projectTypes}
          existing={catalog.projects.map(p => p.id)}
          changeCount={(changesByProject[editProject.value.id] ?? []).length}
          stops={stopsFor(editProject.isNew ? [] : board.changesOf(editProject.value.id))} order={order} testEnv={testEnv}
          onClose={() => setEditProject(null)}
          onSave={(p, oldId) => { upsertProject(p, editProject.isNew, oldId); setEditProject(null); }}
          noDelete={editProject.isNew ? '' : board.noDelete(board.changesOf(editProject.value.id))}
          onDelete={editProject.isNew ? undefined : () => { setDeleteProject(editProject.value); setEditProject(null); }}
        />
      )}
      {deleteProject && (
        <ModalView open size="md" onClose={() => setDeleteProject(null)} title={`Delete project ${deleteProject.id}?`} headerIcon={<TrashIcon size={16} />}
          subtitle="Only the project goes, for every DBA. The work in it stays."
          footerRight={<>
            <ButtonView variant="ghost" label="Cancel" onClick={() => setDeleteProject(null)} />
            <ButtonView variant="danger" iconLeft={<TrashIcon size={13} />} label="Delete project" onClick={() => { removeProject(deleteProject); setDeleteProject(null); }} />
          </>}>
          <div className="rl-confirm">
            <div className="rl-del-list"><div><b>{deleteProject.id}{deleteProject.name && deleteProject.name !== deleteProject.id ? ` · ${deleteProject.name}` : ''}</b><span>{plural(board.changesOf(deleteProject.id).length, 'change')}</span></div></div>
            <div className="rl-notice rl-notice--ok rl-notice--flush"><CheckCircleIcon size={13} />
              <span>{board.changesOf(deleteProject.id).length ? <>{plural(board.changesOf(deleteProject.id).length, 'change')} {board.changesOf(deleteProject.id).length === 1 ? 'is' : 'are'} kept and {board.changesOf(deleteProject.id).length === 1 ? 'moves' : 'move'} to <b>No project</b>. Pick another project before deploying {board.changesOf(deleteProject.id).length === 1 ? 'it' : 'them'}. </> : 'There are no changes in it. '}No change file is removed.</span>
            </div>
          </div>
        </ModalView>
      )}
      {editChange && (
        <ChangeEditModal
          change={editChange}
          projects={catalog.projects}
          kinds={data.changeKinds}
          env={appliedOn(editChange.id).join(' and ')}
          locked={appliedOn(editChange.id).length > 0}
          onClose={() => setEditChange(null)}
          onSave={patch => { if (Object.keys(patch).length) patchChange(editChange.id, patch); setEditChange(null); }}
        />
      )}
      {markApplied && (
        <ModalView open size="sm" onClose={() => { if (!markApplied.running) setMarkApplied(null); }} title="Mark applied" headerIcon={<CheckCircleIcon size={16} style={{ color: 'var(--dm-c-22c55e)' }} />}
          subtitle={`${markApplied.id} already ran by hand on ${markApplied.env}, outside DMCR's script.`}
          footerRight={<>
            <ButtonView variant="ghost" label={markApplied.error ? 'Close' : 'Cancel'} disabled={markApplied.running} onClick={() => setMarkApplied(null)} />
            {!markApplied.error && <ButtonView variant="primary" accentColor="var(--dm-c-22c55e)" iconLeft={<CheckCircleIcon size={13} />} loading={markApplied.running}
              label={markApplied.running ? 'Checking…' : 'Verify and mark applied'} onClick={() => void runMarkApplied(markApplied.id, markApplied.env)} />}
          </>}>
          <div className="rl-ma">
            <ChangeIdLabel id={markApplied.id} />
            <p>DMCR records it in the dmcr registry on <b>{markApplied.env}</b>, then runs its <code>verify.sql</code>. If verify does not pass, the record is undone and nothing changes.</p>
            <p className="rl-hint">Ran DMCR's <b>Script for DBeaver</b>? Then there is nothing to do: the script records it itself, and DMCR shows it applied on the next refresh.</p>
            {markApplied.error && <div className="rl-blocked"><WarningTriangleIcon size={15} /><WarnText text={markApplied.error} /></div>}
          </div>
        </ModalView>
      )}
      {allManual && (() => {
        const env = allManual, waiting = data.changes.filter(c => c.danger && board.state(c, env) === 'manual');
        return (
          <ModalView open size="md" onClose={() => setAllManual(null)} title={`${waiting.length} manual change${waiting.length === 1 ? '' : 's'} waiting on ${env}`}
            headerIcon={<ShieldAlertIcon size={16} style={{ color: 'var(--bs-status-error)' }} />}
            subtitle="Run each one's script in DBeaver or psql, or mark one applied that already ran by hand."
            footerRight={<ButtonView variant="ghost" label="Close" onClick={() => setAllManual(null)} />}>
            <div className="rl-manual-all">
              {waiting.map(c => (
                <div key={c.id} className="rl-manual-all-row">
                  <span className="rl-manual-id" onClick={() => { setAllManual(null); setViewing({ ids: [c.id] }); }} title="Open its files"><ChangeIdLabel id={c.id} /></span>
                  <ProjectChip id={c.project || undefined} />
                  <span className="rl-manual-all-actions">
                    <ButtonView variant="primary" accentColor="var(--bs-status-error)" iconLeft={<ShieldAlertIcon size={13} />} label="Script for DBeaver" onClick={() => { setAllManual(null); void openManualScript(c.id, env); }} />
                    <ButtonView variant="secondary" iconLeft={<CheckCircleIcon size={13} />} label="Mark applied" onClick={() => { setAllManual(null); setMarkApplied({ id: c.id, env }); }} />
                  </span>
                </div>
              ))}
            </div>
          </ModalView>
        );
      })()}
      {dropChange && (
        <ModalView open size="sm" onClose={() => setDropChange(null)} title={`Drop ${dropChange.id}`} headerIcon={<BlockedIcon size={16} />}
          subtitle="The folder stays in the repository; deploy skips it in every environment until you restore it."
          footerRight={<>
            <ButtonView variant="ghost" label="Cancel" onClick={() => setDropChange(null)} />
            <ButtonView variant="danger" label="Drop change" iconLeft={<BlockedIcon size={13} />} onClick={() => { patchChange(dropChange.id, { status: 'dropped', dropped_reason: dropChange.reason }); setDropChange(null); }} />
          </>}>
          <label className="rl-label">Reason</label>
          <TextInputView value={dropChange.reason} autoFocus placeholder="Why it is not going" onChange={e => setDropChange({ ...dropChange, reason: e.target.value })} />
        </ModalView>
      )}
      {deleting && (
        <DeleteReleasesModal releases={catalog.releases.filter(r => deleting.includes(r.id))} title={r => r.name || dayTitle(r.date || r.id, today)}
          counts={id => [board.projectsOf(id).length, board.changesIn(id).length]}
          onClose={() => setDeleting(null)} onDelete={() => { deleteReleases(deleting); setDeleting(null); }} />
      )}
      {deployRefused && <DeployRefusedModal {...deployRefused} log={<RunLog runs={log.runs} />} onClose={() => setDeployRefused(null)}
        onMerge={c => { const hit = (conflicts?.conflicts ?? []).find(x => !x.resolved && x.object === c.object && [x.ours.changeId, x.theirs.changeId].sort().join() === [c.ours.change_id, c.theirs.change_id].sort().join()); setDeployRefused(null); window.dispatchEvent(new CustomEvent('dmcr:open-conflict', { detail: hit?.id ?? '' })); }} />}
      {preview && (
        <ModalView open size="xl" onClose={() => { if (preview.run?.state !== 'running') setPreview(null); }} title={`${preview.run ? { running: 'Deploying', done: 'Deployed', failed: preview.run.applied.length ? 'Stopped deploying' : 'Not deployed:' }[preview.run.state] : 'Deploy'} ${preview.ask.title} to ${preview.ask.env}`} headerIcon={<RocketLaunchIcon size={16} />}
          subtitle={preview.run ? (preview.run.state === 'running' ? 'Each change runs in its own transaction, verified before it counts.' : preview.run.state === 'done' ? 'Applied and verified.' : 'It stopped at the first change that failed.' + (preview.run.applied.length ? ' The ones before it are applied.' : '')) : preview.loading ? 'Dry run: nothing is applied.' : preview.checked ? 'Dry run done: nothing has been applied yet.' : 'Nothing has been applied yet.'}
          footerRight={<>
            <ButtonView variant={preview.run && preview.run.state !== 'running' ? 'primary' : 'ghost'} label={preview.run?.state === 'done' ? 'Done' : 'Close'} disabled={preview.run?.state === 'running'} onClick={() => setPreview(null)} />
            {!preview.run && previewProblems?.runFirstOn && data.envs.includes(previewProblems.runFirstOn) && (
              <ButtonView variant="secondary" iconLeft={<RocketLaunchIcon size={13} />} label={`Switch to ${previewProblems.runFirstOn}`}
                onClick={() => openPreview({ ...preview.ask, env: previewProblems.runFirstOn, waiting: 0 })} />
            )}
            {!preview.run && !preview.loading && !preview.error && !!preview.changes?.length && !preview.blocked?.length && !jumping && <ButtonView variant="ghost" label="Run it in the Runner" title="The same deploy, with its full log"
              onClick={() => { const args = ['deploy', ...preview.args]; setPreview(null); onRunInRunner(args); }} />}
            {!preview.run && !!preview.changes?.length && <ButtonView variant="secondary" iconLeft={<TestTubeIcon size={13} />} label="Dry run" title="Checks what the deploy would do. Nothing is applied." loading={preview.loading} disabled={preview.loading} onClick={() => void runDry()} />}
            {(!preview.run || preview.run.state === 'running') && <ButtonView {...(preview.ask.env === prodEnv ? { variant: 'secondary' as const, className: 'dm-soft dm-soft--red' } : { variant: 'primary' as const })} iconLeft={<RocketLaunchIcon size={13} />} label={preview.run ? 'Deploying' : `Deploy to ${preview.ask.env}`} loading={!!preview.run}
              disabled={!!preview.run || (jumping && typedEnv.trim().toLowerCase() !== preview.ask.env.toLowerCase()) || preview.loading || !!preview.error || !preview.changes?.length || !!preview.blocked?.length}
              title={preview.blocked?.length ? `${preview.ask.env} would refuse this deploy: see why above` : undefined}
              onClick={() => void runDeploy()} />}
          </>}>
          {preview.error ? (
            <div className="rl-problem"><ShieldAlertIcon size={14} /><pre>{preview.error}</pre></div>
          ) : (
            <>
              {preview.added.map(a => <div key={a.id} className="rl-warning"><LinkIcon size={14} /><span><b className="rl-mono">{a.neededBy}</b> needs <b className="rl-mono">{a.id}</b>, so it goes too.</span></div>)}
              {previewProblems?.groups.length ? <RefusedBox env={preview.ask.env} groups={previewProblems.groups} /> : null}
              {preview.run ? <DeployProgress run={preview.run} total={preview.changes?.length ?? 0} env={preview.ask.env} /> : preview.blocked?.length ? null : preview.loading ? (
                <div className="rl-plan-banner rl-plan-banner--go" role="status">
                  <RocketLaunchIcon size={16} />
                  <div><b>{plural(preview.changes?.length ?? 0, 'change')} to deploy to {preview.ask.env}</b><span>Dry run working</span></div>
                </div>
              ) : preview.changes?.length ? (
                <div className="rl-plan-banner rl-plan-banner--go">
                  <RocketLaunchIcon size={16} />
                  <div><b>{plural(preview.changes.length, 'change')} will be deployed to {preview.ask.env}</b><span>{preview.checked ? 'Dry run passed, in this order' : 'In this order'}</span></div>
                </div>
              ) : (
                <div className="rl-plan-banner rl-plan-banner--done">
                  <CheckCircleIcon size={18} />
                  <div><b>Nothing to deploy</b><span>Everything of {preview.ask.title} that can go is already on {preview.ask.env}.</span></div>
                </div>
              )}
              {jumping && !preview.run && !preview.loading && !preview.blocked?.length && <div className="im-box im-box--danger rl-jump" data-testid="rl-jump"><ShieldAlertIcon size={14} /><div>
                <b>This goes to {preview.ask.env} before {data.promoteFrom?.[preview.ask.env]}.</b> Afterwards it stays marked here until {data.promoteFrom?.[preview.ask.env]} has it too.
                <label className="hf-typed">Type <b>{preview.ask.env}</b> to deploy<TextInputView size="md" value={typedEnv} placeholder={preview.ask.env} onChange={e => setTypedEnv(e.target.value)} /></label></div></div>}
              <PlanTable changes={preview.changes ?? []} projects={catalog.projects} reasons={previewProblems?.reasons} run={preview.run} />
              {(() => {
                // lock risks in what this deploy would run
                const risky = (preview.changes ?? []).map(pc => ({ id: pc.change_id, lint: data.changes.find(c => c.id === pc.change_id)?.lint ?? [] })).filter(x => x.lint.length);
                return risky.map(x => <LockLintList key={x.id} findings={x.lint} title={`${x.id}: ${x.lint.length} lock risk${x.lint.length === 1 ? '' : 's'}`} />);
              })()}
              {preview.ask.waiting > 0 && <div className="rl-warning"><WarningTriangleIcon size={14} /><span>{plural(preview.ask.waiting, 'change')} not on {data.promoteFrom?.[preview.ask.env]} yet, so left out for now.</span></div>}
              {preview.ask.never > 0 && !preview.loading && !preview.dropped?.length && <div className="rl-warning"><LockIcon size={14} /><span>{plural(preview.ask.never, 'change')} never {preview.ask.never === 1 ? 'goes' : 'go'} to {preview.ask.env}, so left out.</span></div>}
              {!!preview.dropped?.length && (
                <SkippedTable dropped={preview.dropped} changes={data.changes} projects={catalog.projects} />
              )}
            </>
          )}
          <RunLog runs={log.runs} />
        </ModalView>
      )}
      {rollback && (
        <RollbackModal
          state={rollback}
          setState={setRollback}
          catalog={catalog}
          appliedByProject={Object.fromEntries(catalog.projects.map(p => [p.id, (changesByProject[p.id] ?? []).filter(c => board.applied[rollbackEnv]?.has(c.id)).length]))}
          env={rollbackEnv}
          envs={order} onEnv={e => { setRollbackEnv(e); setRollback(x => (x ? { ...x, previewedKey: undefined, changes: undefined, problems: undefined, warnings: undefined, error: undefined } : x)); }}
          capture={capture} losesFix={losesFix}
          onRun={args => { setRollback(null); onRunInRunner(args); }}
          onManualRevert={id => void openManualScript(id, rollbackEnv, true)}
        />
      )}
      {/* after the rollback dialog: a revert script opened from it shows on top */}
      {manual && <ManualScriptModal state={manual} onClose={() => setManual(null)} onRefresh={() => { setManual(null); void refreshStatus(); }} />}
    </div>
  );
}

/** Before the page: is DMCR set up on every environment, and is the DBA name there? */
function SetupCheckLoader({ envs }: { envs: string[] }) {
  return (
    <div className="rl-loader" data-testid="releases-loading">
      <span className="rl-loader-ring"><span className="rl-loader-glow" /><span className="rl-loader-spin" /><ReleaseIcon size={42} /></span>
      <span className="rl-loader-title">Checking DMCR</span>
      <span className="rl-loader-sub">{envs.length ? `Is DMCR set up on ${envs.join(' and ')}?` : 'Reading the workspace'}</span>
    </div>
  );
}

/** The script for a danger_ change, to run by hand in DBeaver or psql: steps, the SQL, copy and download. */
function ManualScriptModal({ state, onClose, onRefresh }: { state: { id: string; env: string; revert?: boolean; script?: string; error?: string }; onClose: () => void; onRefresh: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <ModalView open size="xxl" height="95vh" maxHeight="95vh" className="rl-ms-modal" onClose={onClose} headerColor="var(--bs-status-error)" headerIcon={<ShieldAlertIcon size={16} />}
      title={<span className="rl-ms-title">{state.revert ? 'Revert' : 'Run'} by hand on {state.env}: <ChangeIdLabel id={state.id} /></span>}
      subtitle={state.revert
        ? 'Revert, removing the DMCR registry record and verify, in one transaction: all of it commits, or nothing does'
        : 'Deploy, the DMCR registry record and verify, in one transaction: all of it commits, or nothing does'}
      bodyStyle={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, overflow: 'hidden' }}
      footerRight={<>
        <ButtonView variant="ghost" label="Close" onClick={onClose} />
        <ButtonView variant="secondary" iconLeft={<RefreshIcon size={13} />} label={`I ran it: refresh ${state.env}`} onClick={onRefresh} />
      </>}>
      <ol className="rl-ms-steps">
        <li>Open DBeaver (or psql) connected to <b>{state.env}</b>, as a user that may change the schema.</li>
        <li>Paste the script and run it as a script: <b>Execute SQL Script (Alt+X)</b>; in psql, <code>-f</code>. Read it first: this is the danger_ part.</li>
        {state.revert
          ? <li>It stops at the first error and nothing is reverted. When it commits, DMCR sees the change as reverted: refresh, then Preview the rollback again.</li>
          : <li>It stops at the first error and nothing is applied. When it commits, DMCR sees the change as applied (recorded &ldquo;by hand&rdquo;).</li>}
      </ol>
      {!state.script && !state.error ? <LoaderView variant="dots" label="Building the script" center />
        : state.error ? <div className="rl-blocked"><WarningTriangleIcon size={15} /><WarnText text={state.error} /></div>
        : (
          <>
            <div className="rl-ms-actions">
              <ButtonView variant="primary" accentColor="var(--bs-accent)" iconLeft={<CopyIconSwap copied={copied} size={13} />} label={copied ? 'Copied' : 'Copy script'}
                onClick={() => { void navigator.clipboard?.writeText(state.script!); setCopied(true); setTimeout(() => setCopied(false), 2000); }} />
              <ButtonView variant="secondary" iconLeft={<DownloadIcon size={13} />} label="Download .sql" onClick={() => downloadText(`${state.id}.${state.env}.${state.revert ? 'revert' : 'manual'}.sql`, state.script!, postMsg)} />
            </div>
            <div className="rl-ms-editor"><EditorView value={state.script ?? ''} language="sql" readOnly height="100%" fontSize={13} editorOptions={{ wordWrap: 'on', minimap: false, scrollBeyondLastLine: false }} /></div>
          </>
        )}
    </ModalView>
  );
}

type CiSetup = { root?: string; changesRel?: string; workflow?: string; files?: { path: string; exists: boolean }[]; written?: string[]; committed?: string; error?: string };

/** Releases > Set up CI: what goes into the repository (.github/workflows/dmcr.yml + .github/dmcr/), then writes it. */
function CiSetupModal({ onClose }: { onClose: () => void }) {
  const [ci, setCi] = useState<CiSetup | null>(null);
  const [writing, setWriting] = useState(false);
  useEffect(() => {
    const h = (e: MessageEvent) => { if (e.data?.type === 'ciSetup') { setCi(e.data.payload as CiSetup); setWriting(false); } };
    window.addEventListener('message', h);
    postMsg({ type: 'setupCi', payload: { write: false } });
    return () => window.removeEventListener('message', h);
  }, []);
  const done = !!ci?.written?.length;
  return (
    <ModalView open size="xxl" height="92vh" maxHeight="92vh" className="rl-ci-modal" onClose={onClose} headerIcon={<GithubMarkIcon size={16} />}
      title="Set up CI: a DMCR check on every pull request"
      subtitle={ci?.root ? `Into ${ci.root} (changes in ${ci.changesRel}/). Nothing is committed or pushed.` : 'GitHub Actions'}
      bodyStyle={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, overflow: 'hidden' }}
      footerRight={done ? <ButtonView variant="primary" label="Done" onClick={onClose} /> : <>
        <ButtonView variant="ghost" label="Cancel" onClick={onClose} />
        <ButtonView variant="primary" accentColor="var(--dm-c-6366f1)" iconLeft={<PullRequestIcon size={13} />} label={ci?.files?.some(f => f.exists) ? 'Update the files' : 'Write the files'} loading={writing} disabled={!ci?.workflow || writing}
          onClick={() => { setWriting(true); postMsg({ type: 'setupCi', payload: { write: true } }); }} />
      </>}>
      {!ci ? <LoaderView variant="dots" label="Reading the repository" center />
        : ci.error ? <div className="rl-blocked"><WarningTriangleIcon size={15} /><WarnText text={ci.error} /></div>
        : (
          <>
            <ol className="rl-ms-steps">
              <li>On every pull request that touches <code>{ci.changesRel}/</code>: lock lint, meta.json and <code>requires</code> checks, and edits to changes already on the base branch.</li>
              <li>A PostgreSQL 16 service: the whole history from an empty database (danger_ changes through their manual script, as the DBA runs them), and a round trip of each changed change: deploy, verify, revert, deploy again.</li>
              <li>One comment on the pull request, updated on every push; the job fails when a change does not apply or its revert leaves something behind.</li>
            </ol>
            <div className="rl-ci-files">
              {ci.files?.map(f => (
                <span key={f.path} className="rl-ci-file">
                  <code>{f.path}</code>
                  {done ? <span className="rl-ap rl-ap--ok"><CheckCircleIcon size={10} />written</span>
                    : <span className={`rl-ap ${f.exists ? 'rl-ap--need' : 'rl-ap--ok'}`}>{f.exists ? 'replace' : 'new'}</span>}
                </span>
              ))}
            </div>
            {done && <div className="rl-notice rl-notice--ok"><CheckCircleIcon size={13} /><span>Written, and {ci.committed ?? 'committed'}. The check runs on the next pull request once the workflow is on the remote.</span></div>}
            <div className="rl-ms-editor"><EditorView value={ci.workflow ?? ''} language="yaml" readOnly height="100%" fontSize={13} editorOptions={{ minimap: false, scrollBeyondLastLine: false }} /></div>
          </>
        )}
    </ModalView>
  );
}

type ApprovalRow = { change_id: string; state: 'approved' | 'stale' | 'missing'; by?: string; at?: string; note?: string };
type Approvals = { required: boolean; approvers: string[]; byId: Record<string, ApprovalRow> };

/** A pending change's sign-off on this environment: approved (by whom), stale (edited since) or needed. */
function ApprovalChip({ a }: { a: ApprovalRow }) {
  if (a.state === 'approved') return <span className="rl-ap rl-ap--ok" title={`Approved by ${a.by} on ${a.at}${a.note ? `: ${a.note}` : ''}`}><UserCheckIcon size={10} />{a.by}</span>;
  if (a.state === 'stale') return <span className="rl-ap rl-ap--stale" title={`Approved by ${a.by} on ${a.at}, but its files changed since: approve it again`}><WarningTriangleIcon size={10} />re-approve</span>;
  return <span className="rl-ap rl-ap--need" title="Needs a sign-off before it deploys here"><UserCheckIcon size={10} />needs approval</span>;
}

/** Sign off a release's pending changes for one environment (dmcr approve --release), as the DBA in Settings. */
function ApproveModal({ env, release, ids, by, approvals, capture, onClose, onDone }: {
  env: string; release?: string; ids: string[]; by: string; approvals: Approvals | null;
  capture: (args: string[]) => Promise<CaptureResult>; onClose: () => void; onDone: () => void;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'' | 'approve' | 'revoke'>('');
  const [result, setResult] = useState<{ ok: boolean; changes: string[]; skipped: { change_id: string; reason: string }[]; error?: string } | null>(null);
  const allowed = !approvals?.approvers.length || approvals.approvers.some(a => a.toLowerCase() === by.toLowerCase());
  const run = async (revoke: boolean) => {
    setBusy(revoke ? 'revoke' : 'approve');
    // a release signs in one go; a project or a few changes one by one
    const out = { ok: true, changes: [] as string[], skipped: [] as { change_id: string; reason: string }[], error: undefined as string | undefined };
    for (const scope of release ? [['--release', release]] : ids.map(id => [id])) {
      const r = await capture(['approve', ...scope, '--env', env, '--by', by, ...(note.trim() && !revoke ? ['--note', note.trim()] : []), ...(revoke ? ['--revoke'] : [])]);
      const d = r.data as { changes?: string[]; skipped?: { change_id: string; reason: string }[] } | null;
      out.changes.push(...(d?.changes ?? [])); out.skipped.push(...(d?.skipped ?? []));
      if (r.exitCode !== 0) { out.ok = false; out.error = out.error ?? errorText(r); }
    }
    setBusy('');
    setResult(out);
  };
  const approvedAny = ids.some(id => approvals?.byId[id]?.state === 'approved');
  return (
    <ModalView open size="lg" onClose={onClose} headerIcon={<UserCheckIcon size={16} />} headerColor="var(--dm-c-f59e0b)"
      title={`Approve ${release ? `release ${release}` : ids.length > 1 ? plural(ids.length, 'change') : ids[0]} for ${env}`}
      subtitle={`Signed as ${by}. Each change is approved with its current files: an edit afterwards needs a new sign-off.`}
      footerRight={result ? <ButtonView variant="primary" label="Done" onClick={onDone} /> : <>
        <ButtonView variant="ghost" label="Cancel" onClick={onClose} />
        {approvedAny && <ButtonView variant="secondary" color="var(--dm-c-f87171)" label="Revoke" loading={busy === 'revoke'} disabled={!!busy || !allowed} onClick={() => void run(true)} />}
        <ButtonView variant="primary" accentColor="var(--dm-c-22c55e)" iconLeft={<UserCheckIcon size={13} />} label={`Approve ${ids.length} change${ids.length === 1 ? '' : 's'}`} loading={busy === 'approve'} disabled={!!busy || !allowed} onClick={() => void run(false)} />
      </>}>
      {!allowed && <div className="rl-blocked"><WarningTriangleIcon size={15} /><span>{by} is not an approver for {env} (approvers: {approvals?.approvers.join(', ')}). Settings &gt; DMCR Config &gt; Release pipeline.</span></div>}
      {!result ? (
        <>
          <div className="rl-ap-list">
            {ids.map(id => {
              const a = approvals?.byId[id] ?? { change_id: id, state: 'missing' as const };
              return <div key={id} className="rl-ap-row"><ChangeIdLabel id={id} /><ApprovalChip a={a} /></div>;
            })}
          </div>
          <label className="rl-label">Note (optional)</label>
          <TextInputView value={note} placeholder="e.g. CAB 2026-10-12, reviewed the lock risks" onChange={e => setNote(e.target.value)} />
          <p className="rl-hint">Whoever created or requested a change cannot approve it; the runner skips those and says why.</p>
        </>
      ) : (
        <div className="rl-ap-list">
          {result.changes.map(id => <div key={id} className="rl-ap-row"><ChangeIdLabel id={id} /><span className="rl-ap rl-ap--ok"><CheckCircleIcon size={10} />done</span></div>)}
          {result.skipped.map(k => <div key={k.change_id} className="rl-ap-row"><ChangeIdLabel id={k.change_id} /><span className="rl-ap-why">{k.reason}</span></div>)}
          {!result.ok && !result.skipped.length && <div className="rl-blocked"><WarningTriangleIcon size={15} /><WarnText text={result.error ?? ''} /></div>}
        </div>
      )}
    </ModalView>
  );
}

/** Edits one change's project, kind and requester in its meta.json. */
function ChangeEditModal({ change: c, projects, kinds, env, locked, onClose, onSave }: {
  change: ChangeRow; projects: Project[]; kinds: string[]; env: string; locked: boolean;
  onClose: () => void; onSave: (patch: Record<string, string | string[] | null>) => void;
}) {
  const [project, setProject] = useState(c.project);
  const [kind, setKind] = useState(c.kind);
  const [requestedBy, setRequestedBy] = useState(c.requested_by);
  const [ticket, setTicket] = useState(c.ticket ?? '');
  const patch: Record<string, string | string[] | null> = {};
  if (project !== c.project) patch.project = project;
  if (kind !== c.kind) patch.kind = kind;
  if (requestedBy.trim() !== c.requested_by) patch.requested_by = requestedBy.trim();
  if (ticket.trim() !== (c.ticket ?? '')) patch.ticket = ticket.trim();
  const changed = Object.keys(patch).length > 0;
  return (
    <ModalView open size="md" bodyStyle={{ overflow: 'visible' }} onClose={onClose} title={c.id} headerIcon={<PencilIcon size={15} />}
      subtitle={locked ? `Applied on ${env}: only the ticket can change. Roll it back to move it to another project.` : "Saved to this change's meta.json."}
      footerRight={<>
        <ButtonView variant="ghost" label="Cancel" onClick={onClose} />
        <ButtonView variant="primary" label="Save" disabled={!changed} onClick={() => onSave(patch)} />
      </>}>
      <div className="rl-form">
        <label className="rl-label">Project</label>
        <SelectInputView size="md" value={project} onChange={setProject} disabled={locked}
          options={[{ value: '', label: '(none)' }, ...projects.map(p => ({ value: p.id, label: p.name ? `${p.id} · ${p.name}` : p.id, badge: { label: (p.type ?? 'new').toUpperCase(), color: typeColor(p.type) } })),
            ...(c.project && !projects.some(p => p.id === c.project) ? [{ value: c.project, label: `${c.project} (not in releases.json)` }] : [])]} />
        <label className="rl-label">Kind</label>
        <SelectInputView size="md" value={kind} onChange={setKind} disabled={locked}
          options={[{ value: '', label: `auto: ${c.inferredKind}` }, ...kinds.map(k => ({ value: k, label: k }))]} />
        <label className="rl-label">Requested by</label>
        <TextInputView value={requestedBy} disabled={locked} placeholder="Developer" iconLeft={<UserSingleIcon size={11} />} onChange={e => setRequestedBy(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && changed) onSave(patch); }} />
        <label className="rl-label">Ticket</label>
        <TextInputView value={ticket} placeholder="Ticket id" onChange={e => setTicket(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && changed) onSave(patch); }} />
      </div>
    </ModalView>
  );
}

/** The refused preview: one line per kind of problem, however many changes it hits; the names on demand */
function RefusedBox({ env, groups }: { env: string; groups: ProblemGroup[] }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  return (
    <div className="rl-problem rl-plan-blocked">
      <ShieldAlertIcon size={15} />
      <div>
        <b>{env} would refuse this deploy</b>
        <span>Deploy runs the same checks first and stops before changing anything. Fix this, then preview again:</span>
        {groups.map(g => {
          // a few names fit on the line; more go to a list that scrolls by itself
          const all = open.has(g.key) || g.items.length <= 3;
          return (
            <div key={g.key} className="rl-refused">
              <div className="rl-refused-head">
                <b>{g.title}</b>
                {g.items.length > 3 && <ButtonView variant="secondary" label={all ? 'Show less' : `Show all ${g.items.length}`}
                  onClick={() => setOpen(s => { const n = new Set(s); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })} />}
              </div>
              {all
                ? !!g.items.length && <div className="rl-refused-list">{g.items.map(i => <div key={i.id}><code>{i.id}</code>{i.why && <span>{i.why}</span>}</div>)}</div>
                : <div className="rl-refused-names">{g.items.slice(0, 3).map(i => <code key={i.id}>{i.id}</code>)}<span>and {g.items.length - 3} more</span></div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** How far the deploy is, while it runs and after */
function DeployProgress({ run, total, env }: { run: DeployRun; total: number; env: string }) {
  const n = run.applied.length, head = run.state === 'running' ? `${n} of ${total} applied` : run.state === 'done' ? (n ? `${plural(n, 'change')} deployed to ${env}` : `Nothing to deploy: ${env} has it all already`) : `${n} of ${total} applied, then it stopped`;
  return (
    <div className={`rl-run rl-run--${run.state}`} role="status">
      {run.state === 'running' ? <span className="rl-run-spin"><LoaderView variant="spinner" size="sm" /></span> : run.state === 'done' ? <CheckCircleIcon size={18} /> : <WarningTriangleIcon size={18} />}
      <div><b>{head}</b>{run.state === 'running' && run.now && <span>Running {run.now}</span>}{run.state === 'failed' && <span>{run.failed ? <><b className="rl-mono">{run.failed}</b> left nothing behind.</> : 'Nothing more was run.'}</span>}
        <i><u style={{ width: `${total ? (100 * n) / total : 100}%` }} /></i>
        {run.error && <pre>{run.error}</pre>}</div>
    </div>
  );
}

function PlanTable({ changes, projects, reasons, run }: { changes: PlanChange[]; projects: Project[]; reasons?: Record<string, string>; run?: DeployRun }) {
  const mark = (id: string, n: number) => (!run ? n : run.applied.includes(id) ? <CheckCircleIcon size={15} style={{ color: 'var(--dm-c-4ade80)' }} /> : run.failed === id ? <WarningTriangleIcon size={15} style={{ color: 'var(--dm-c-f87171)' }} /> : run.state === 'running' && run.now === id ? <LoaderView variant="spinner" size="sm" /> : n);
  // a release of hundreds of changes: a page at a time (numbers stay the deploy order)
  const { rows, pager } = usePager(changes, String(changes.length));
  if (!changes.length) return null;
  return (
    <div className="rl-table rl-table--plan">
      <div className="rl-tr rl-th"><div>#</div><div>Change</div><div>Project</div><div>Release</div><div>Kind</div></div>
      {rows.map(c => ({ c, i: changes.indexOf(c) })).map(({ c, i }) => (
        <div key={c.change_id} className={`rl-tr${reasons?.[c.change_id] ? ' rl-tr--manual' : ''}`} title={reasons?.[c.change_id]}>
          <div className={run ? 'rl-plan-mark' : 'rl-plan-num'}>{mark(c.change_id, i + 1)}</div>
          <div className="rl-skip-change">
            <span className="rl-ellipsis"><ChangeIdLabel id={c.change_id} projectType={projects.find(p => p.id === c.project)?.type} /></span>
            {reasons?.[c.change_id] && <span className="rl-skip-reason">{reasons[c.change_id]}</span>}
          </div>
          <div><ProjectChip id={c.project || undefined} /></div>
          <div><ReleaseChip id={c.release || undefined} /></div>
          <div><KindChip kind={c.kind || undefined} /></div>
        </div>
      ))}
      {pager}
    </div>
  );
}

/** What a release deploy skips (not going, or kept off this environment): the plan table's columns, dimmed, each with its reason. */
function SkippedTable({ dropped, changes, projects }: { dropped: { change_id: string; reason: string }[]; changes: ChangeRow[]; projects: Project[] }) {
  const { rows, pager } = usePager(dropped, String(dropped.length));
  // kept off this environment (never send to prod) reads "only for test, not prod": not the same as not going
  const notFor = dropped.map(d => /^only for .+, not (\S+)$/.exec(d.reason)?.[1]).filter((e): e is string => !!e);
  const notGoing = dropped.length - notFor.length;
  const head = [notFor.length ? `${notFor.length} not for ${notFor[0]}` : '', notGoing ? `${notGoing} not going` : ''].filter(Boolean).join(' · ');
  return (
    <div className="rl-table rl-table--plan rl-table--skipped">
      <div className="rl-skip-head"><BlockedIcon size={13} /><b>{head}</b><span>skipped by this deploy</span></div>
      <div className="rl-tr rl-th"><div>#</div><div>Change</div><div>Project</div><div>Release</div><div>Kind</div></div>
      {rows.map(d => {
        const c = changes.find(x => x.id === d.change_id);
        const proj = projects.find(x => x.id === c?.project);
        return (
          <div key={d.change_id} className="rl-tr rl-tr--skipped" title={d.reason}>
            <div><span className="rl-plan-num rl-plan-num--skipped">{dropped.indexOf(d) + 1}</span></div>
            <div className="rl-skip-change">
              <span className="rl-ellipsis"><ChangeIdLabel id={d.change_id} projectType={proj?.type} /></span>
              <span className="rl-skip-reason">{d.reason}</span>
            </div>
            <div><ProjectChip id={c?.project || undefined} /></div>
            <div><ReleaseChip id={proj?.release || undefined} /></div>
            <div>{c ? <KindChip kind={kindOf(c) || undefined} /> : null}</div>
          </div>
        );
      })}
      {pager}
    </div>
  );
}

/* ── Release edit ───────────────────────────────────────────────────────── */
function ReleaseModal({ state, existing, idLock, stops, order, testEnv, noDelete, onClose, onSave, onDelete }: {
  state: { value: Release; isNew: boolean }; existing: string[];
  /** set: the id cannot change any more, and why */
  idLock?: string;
  stops: number[]; order: string[]; testEnv: string; /** why it cannot be deleted */ noDelete: string;
  onClose: () => void; onSave: (r: Release, oldId?: string) => void; onDelete?: () => void;
}) {
  const [r, setR] = useState<Release>(state.value);
  const id = r.id.trim();
  const problem = !id ? 'Give the release an id (picking a date fills it)'
    : !/^[A-Za-z0-9._-]+$/.test(id) ? 'Use letters, digits, dots, dashes and underscores'
    : id !== state.value.id && existing.includes(id) ? `Release ${id} already exists`
    : r.date && !/^\d{4}-\d{2}-\d{2}$/.test(r.date) ? 'Date: YYYY-MM-DD' : '';
  return (
    <ModalView open size="md" bodyStyle={{ overflow: 'visible' }} onClose={onClose} title={state.isNew ? 'New release' : `Release ${state.value.id}`} headerIcon={<CalendarIcon size={16} />}
      footerLeft={onDelete ? <ButtonView variant="ghost" color="var(--dm-c-f87171)" iconLeft={<TrashIcon size={12} />} label="Delete release" disabled={!!noDelete} title={noDelete || 'Its projects and changes are kept'} onClick={onDelete} /> : undefined}
      footerRight={<>
        <ButtonView variant="ghost" label="Cancel" onClick={onClose} />
        <ButtonView variant="primary" label="Save" disabled={!!problem} title={problem || undefined} onClick={() => onSave({ ...r, id }, state.value.id)} />
      </>}>
      <div className="rl-form">
        <label className="rl-label">Release id</label>
        <TextInputView value={r.id} disabled={!!idLock} placeholder="Release id" onChange={e => setR({ ...r, id: e.target.value })} />
        <label className="rl-label">Name</label>
        <TextInputView value={r.name ?? ''} placeholder="Release name" onChange={e => setR({ ...r, name: e.target.value })} />
        <label className="rl-label">Release date</label>
        <DateInputView value={r.date || null} placeholder="Pick the release date" onChange={d => setR({ ...r, date: d, id: !idLock && (!r.id || r.id === r.date || r.id === state.value.date) ? d : r.id })} />
        <label className="rl-label">Status</label>
        <SelectInputView size="md" value={r.status ?? 'planned'} onChange={v => setR({ ...r, status: v })} options={RELEASE_STATUSES.map(s => ({ value: s, label: s }))} />
        <WhereField value={r.environments} onChange={environments => setR({ ...r, environments })} stops={stops} order={order} testEnv={testEnv} />
        {problem && <div className="rl-hint rl-warn">{problem}</div>}
        {!state.isNew && (idLock
          ? <div className="rl-hint">{idLock}</div>
          : <div className="rl-hint">Nothing of this release is deployed yet, so its id can still change; its projects move with it. Picking a new date changes an id that was the old date.</div>)}
      </div>
    </ModalView>
  );
}

/* Deleting releases: only the releases go, what is in them stays */
function DeleteReleasesModal({ releases, title, counts, onClose, onDelete }: {
  releases: Release[]; title: (r: Release) => string; counts: (id: string) => [number, number]; onClose: () => void; onDelete: () => void;
}) {
  const [np, nc] = releases.map(r => counts(r.id)).reduce((a, b) => [a[0] + b[0], a[1] + b[1]], [0, 0]);
  return (
    <ModalView open size="md" onClose={onClose} title={`Delete ${plural(releases.length, 'release')}?`} headerIcon={<TrashIcon size={16} />}
      subtitle="Only the release goes, for every DBA. The work in it stays."
      footerRight={<>
        <ButtonView variant="ghost" label="Cancel" onClick={onClose} />
        <ButtonView variant="danger" iconLeft={<TrashIcon size={13} />} label={`Delete ${plural(releases.length, 'release')}`} onClick={onDelete} />
      </>}>
      <div className="rl-confirm">
        <div className="rl-del-list">{releases.map(r => { const [p, c] = counts(r.id); return <div key={r.id}><b>{title(r)}</b><span>{plural(p, 'project')}</span><span>{plural(c, 'change')}</span></div>; })}</div>
        <div className="rl-notice rl-notice--ok rl-notice--flush"><CheckCircleIcon size={13} />
          <span>{np ? <>{plural(np, 'project')} and {plural(nc, 'change')} are kept and move to <b>No release</b>. </> : null}No change file or commit is removed, and what is already deployed stays deployed.</span>
        </div>
      </div>
    </ModalView>
  );
}

/** "Where does it go?": all the way, test only, or up to another environment. `stops` = how many of `order` it may reach. */
function WhereField({ value, onChange, stops, order, testEnv, inherited }: {
  value?: string[]; onChange: (envs: string[] | undefined) => void; stops: number[]; order: string[]; testEnv: string;
  /** what its release already says ("Test only"): nothing to pick */
  inherited?: string;
}) {
  if (order.length < 2) return null;
  const last = order[order.length - 1], testAt = order.indexOf(testEnv) + 1, label = limitLabel(value, order, testEnv);
  const others = stops.filter(k => k !== order.length && k !== testAt);
  const rest = order.slice(testAt);
  const at = !label ? 'all' : label === 'Test only' ? 'test' : 'other';
  const otherAt = others.find(k => limitLabel(order.slice(0, k), order, testEnv) === label);
  return (
    <>
      <label className="rl-label">Where does it go?</label>
      {inherited ? <div className="rl-hint">{inherited}: set by its release.</div> : <>
        <RadioCardView size="md" columns={2} className="rl-go" accentColor={at === 'test' ? 'var(--dm-c-0ea5e9)' : 'var(--dm-c-6366f1)'} value={at === 'other' ? '' : at} onChange={v => onChange(v === 'test' ? order.slice(0, testAt) : undefined)}
          options={[
            { value: 'all', label: `All the way to ${last}`, description: order.join(', '), icon: <RocketLaunchIcon size={16} style={{ color: 'var(--dm-c-818cf8)' }} /> },
            { value: 'test', label: 'Test only', icon: <TestTubeIcon size={16} style={{ color: 'var(--dm-c-38bdf8)' }} />, disabled: !stops.includes(testAt),
              description: stops.includes(testAt) ? `Stops at ${testEnv}. Deploys to ${rest.join(' and ')} always skip it` : `Not possible: some of it is already past ${testEnv}` },
          ]} />
        {others.length > 0 && <div className="rl-where"><span className="rl-hint">Or stop at</span>
          <SegmentedControlView size="md" variant="rounded" accentColor="var(--bs-accent)" value={otherAt ? String(otherAt) : ''} onChange={v => onChange(order.slice(0, Number(v)))} options={[...others].sort((a, b) => a - b).map(k => ({ value: String(k), label: order[k - 1] }))} /></div>}
        {at === 'other' && !otherAt && <div className="rl-hint">Now: {label}</div>}
      </>}
    </>
  );
}

/* ── Project edit / move / drop ─────────────────────────────────────────── */
function ProjectModal({ state, releases, types, existing, changeCount, stops, order, testEnv, noDelete, onClose, onSave, onDelete }: {
  state: { value: Project; isNew: boolean }; releases: Release[]; types: string[]; existing: string[]; changeCount: number;
  stops: number[]; order: string[]; testEnv: string; noDelete: string;
  onClose: () => void; onSave: (p: Project, oldId?: string) => void; onDelete?: () => void;
}) {
  const [p, setP] = useState<Project>(state.value);
  const id = p.id.trim();
  const dropped = p.status === 'dropped';
  const problem = !id ? 'Give the project an id'
    : !/^[A-Za-z0-9._-]+$/.test(id) ? 'Use letters, digits, dots, dashes and underscores'
    : state.isNew && existing.includes(id) ? `Project ${id} already exists` : '';
  return (
    <ModalView open size="md" bodyStyle={{ overflow: 'visible' }} onClose={onClose} title={state.isNew ? 'New project' : `Project ${state.value.id}`} headerIcon={<PackageDependencyIcon size={16} />}
      subtitle={state.isNew ? undefined : `${changeCount} change${changeCount === 1 ? '' : 's'} follow this project to whichever release it is in.`}
      footerLeft={onDelete ? <ButtonView variant="ghost" color="var(--dm-c-f87171)" iconLeft={<TrashIcon size={12} />} label="Delete project" disabled={!!noDelete} title={noDelete || (changeCount ? 'Its changes are kept' : undefined)} onClick={onDelete} /> : undefined}
      footerRight={<>
        <ButtonView variant="ghost" label="Cancel" onClick={onClose} />
        <ButtonView variant={dropped ? 'danger' : 'primary'} label={dropped && state.value.status !== 'dropped' ? 'Mark not going' : 'Save'} disabled={!!problem} title={problem || undefined}
          onClick={() => onSave({ ...p, id, dropped_reason: dropped ? p.dropped_reason : undefined }, state.value.id)} />
      </>}>
      <div className="rl-form">
        <label className="rl-label">Project id</label>
        <TextInputView value={p.id} disabled={!state.isNew} placeholder="Project id" onChange={e => setP({ ...p, id: e.target.value })} />
        <label className="rl-label">Name</label>
        <TextInputView value={p.name ?? ''} placeholder="Project name" onChange={e => setP({ ...p, name: e.target.value })} />
        <label className="rl-label">Type</label>
        <SelectInputView size="md" value={p.type ?? 'new'} onChange={v => setP({ ...p, type: v })}
          options={types.map(t => ({ value: t, label: TYPE_LABEL[t] ?? t, badge: { label: t.toUpperCase(), color: typeColor(t) } }))} />
        <label className="rl-label">Release</label>
        <SelectInputView size="md" value={p.release ?? ''} onChange={v => setP({ ...p, release: v })}
          options={[{ value: '', label: 'No release' }, ...releases.filter(r => !r.archived || r.id === state.value.release).map(r => ({ value: r.id, label: `${r.id}${r.name ? ' · ' + r.name : ''}` }))]} />
        <label className="rl-label">Status</label>
        <SelectInputView size="md" value={dropped ? 'dropped' : 'active'} onChange={v => setP({ ...p, status: v })}
          options={[{ value: 'active', label: 'active: goes out with its release' }, { value: 'dropped', label: 'not going: deploy skips its changes' }]} />
        {!dropped && <WhereField value={p.environments} onChange={environments => setP({ ...p, environments })} stops={stops} order={order} testEnv={testEnv} inherited={limitLabel(releases.find(r => r.id === p.release)?.environments, order, testEnv)} />}
        {dropped && (
          <>
            <label className="rl-label">Reason</label>
            <TextInputView value={p.dropped_reason ?? ''} placeholder="Why it is not going" onChange={e => setP({ ...p, dropped_reason: e.target.value })} />
          </>
        )}
        {problem && <div className="rl-hint rl-warn">{problem}</div>}
      </div>
    </ModalView>
  );
}

/* ── Rollback: releases or projects, optionally only some kinds ─────────── */
type RollbackState = {
  scope: 'release' | 'project'; releases: string[]; projects: string[]; kinds: string[];
  loading?: boolean; changes?: PlanChange[]; warnings?: string[]; problems?: string[]; error?: string; previewedKey?: string; reason?: string;
};
const newRollback = (_c: Catalog): RollbackState => ({ scope: 'project', releases: [], projects: [], kinds: [] });
const rollbackArgs = (s: RollbackState, env: string) => [
  'revert',
  // several releases go as a list, like git revert A B (the runner also takes ranges: a..b, a^..b, a..)
  ...(s.scope === 'release' ? ['--release', s.releases.join(',')] : ['--project', s.projects.join(',')]),
  ...(s.kinds.length ? ['--kind', s.kinds.join(',')] : []),
  '--env', env,
];

/** Pills in the rollback dialog: the same height as its md buttons */
const PILL = { fontSize: 13, padding: '7px 14px', height: 34, gap: 8 } as const;

const KIND_GROUPS: { title: string; hint: string; color: string; kinds: { id: string; label: string }[] }[] = [
  { title: 'Data', hint: 'rows added, changed or removed', color: 'var(--dm-c-f59e0b)', kinds: [{ id: 'insert', label: 'Inserts' }, { id: 'update', label: 'Updates' }, { id: 'delete', label: 'Deletes' }] },
  { title: 'Structure', hint: 'tables, functions, types', color: 'var(--dm-c-818cf8)', kinds: [{ id: 'ddl', label: 'DDL' }, { id: 'function', label: 'Functions' }, { id: 'type', label: 'Types' }] },
];

function RollbackModal({ state: s, setState, catalog, appliedByProject, env, envs, onEnv, capture, losesFix, onRun, onManualRevert }: {
  state: RollbackState; setState: (s: RollbackState | null) => void; catalog: Catalog; appliedByProject: Record<string, number>; env: string; envs: string[]; onEnv: (env: string) => void;
  capture: (args: string[]) => Promise<CaptureResult>; losesFix: (ids: string[], env: string) => string[]; onRun: (args: string[]) => void;
  /** the revert script of a manual-only (danger_) change in the pick, to run by hand first */
  onManualRevert: (changeId: string) => void;
}) {
  const args = rollbackArgs(s, env);
  const key = args.join(' ');
  const ready = s.scope === 'release' ? s.releases.length > 0 : s.projects.length > 0;
  // releases in date order (the runner's order); a release's count is what its projects have applied here
  const releasesByDate = [...catalog.releases].sort((a, b) => (a.date || a.id).localeCompare(b.date || b.id));
  const appliedInRelease = (id: string) => catalog.projects.filter(p => p.release === id).reduce((n, p) => n + (appliedByProject[p.id] ?? 0), 0);
  // pick by date order: keep the list in that order so the command reads like the history
  const pickRelease = (id: string) => set({ releases: releasesByDate.map(r => r.id).filter(x => (x === id ? !s.releases.includes(id) : s.releases.includes(x))) });
  const previewed = s.previewedKey === key && !s.loading && !s.error;
  const blocked = previewed && !!s.problems?.length;
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter(x => x !== v) : [...list, v]);
  const set = (patch: Partial<RollbackState>) => setState({ ...s, ...patch });

  const runPreview = async () => {
    set({ loading: true, error: undefined });
    const r = await capture([...args, '--dry-run']);
    const d = r.data as { status?: string; changes?: PlanChange[]; warnings?: string[]; problems?: string[] };
    if (d.status === 'dry_run' || d.status === 'blocked' || d.status === 'nothing_to_revert') {
      setState({ ...s, loading: false, changes: d.changes ?? [], warnings: [...(d.warnings ?? []), ...losesFix((d.changes ?? []).map(c => c.change_id), env)], problems: d.problems ?? [], previewedKey: key, error: undefined });
    } else {
      setState({ ...s, loading: false, error: errorText(r), previewedKey: key });
    }
  };

  return (
    <ModalView open size="lg" onClose={() => setState(null)} title={`Roll back on ${env}`} headerIcon={<UndoIcon size={18} />} headerColor="var(--dm-c-ef4444)"
      subtitle="Reverts the applied changes you pick, newest first, wherever they sit in the history. Preview first: DMCR refuses when a later change outside your pick depends on them."
      maxHeight="94vh" bodyStyle={{ overflowX: 'hidden', overflowY: 'auto' }}
      footerRight={<>
        <ButtonView variant="ghost" label="Cancel" onClick={() => setState(null)} />
        <ButtonView variant="secondary" iconLeft={<EyeIcon size={15} />} label="Preview" disabled={!ready || !!s.loading} loading={s.loading} onClick={() => void runPreview()} />
        <ButtonView variant="danger" iconLeft={<UndoIcon size={15} />} label={blocked ? 'Blocked' : 'Roll back in Runner'}
          className={!previewed || blocked || !s.changes?.length ? 'rl-btn-off' : undefined}
          disabled={!previewed || blocked || !s.changes?.length}
          title={!previewed ? 'Preview this pick first' : blocked ? 'Blocked: see the problems below' : undefined}
          onClick={() => { if (s.reason?.trim()) postMsg({ type: 'setActionReason', payload: { env, reason: s.reason } }); onRun(args); }} />
      </>}>
      <div className="rb">
        {envs.length > 1 && <section className="rb-sec">
          <div className="rb-sec-title">Environment</div>
          <SegmentedControlView size="md" variant="rounded" accentColor="var(--dm-c-ef4444)" value={env} onChange={onEnv} options={envs.map(e => ({ value: e, label: e }))} />
        </section>}
        <section className="rb-sec">
          <div className="rb-sec-title"><span className="rb-num">1</span>What to roll back</div>
          <RadioCardView
            size="md"
            columns={2}
            accentColor="var(--dm-c-ef4444)"
            value={s.scope}
            onChange={v => set({ scope: v as RollbackState['scope'] })}
            options={[
              { value: 'project', label: 'Projects', description: 'One or more projects, in whichever release they went out', icon: <PackageDependencyIcon size={18} /> },
              { value: 'release', label: 'Whole releases', description: 'Everything that went out in one or more releases', icon: <CalendarIcon size={18} /> },
            ]}
          />
        </section>

        <section className="rb-sec">
          <div className="rb-sec-title"><span className="rb-num">2</span>{s.scope === 'release' ? 'Releases' : 'Projects'}</div>
          {s.scope === 'release' ? (
            catalog.releases.length === 0 ? <div className="rb-empty">No releases yet.</div> : (
              <div className="rb-pills">
                {!releasesByDate.some(r => appliedInRelease(r.id) || s.releases.includes(r.id)) && <div className="rb-empty">Nothing is deployed on {env}.</div>}
                {releasesByDate.filter(r => appliedInRelease(r.id) || s.releases.includes(r.id)).map(r => (
                  <TogglePillView key={r.id} active={s.releases.includes(r.id)} accentColor="var(--dm-c-ef4444)"
                    count={appliedInRelease(r.id)} title={`${appliedInRelease(r.id)} change(s) applied on ${env}`}
                    icon={<CalendarIcon size={13} />} style={PILL} onClick={() => pickRelease(r.id)}>
                    {r.name || r.id}<span className="rb-pill-type">{r.date || r.id}</span>
                  </TogglePillView>
                ))}
              </div>
            )
          ) : catalog.projects.length === 0 ? (
            <div className="rb-empty">No projects yet.</div>
          ) : (
            <div className="rb-pills">
              {!catalog.projects.some(p => appliedByProject[p.id] || s.projects.includes(p.id)) && <div className="rb-empty">Nothing is deployed on {env}.</div>}
              {catalog.projects.filter(p => appliedByProject[p.id] || s.projects.includes(p.id)).map(p => (
                <TogglePillView key={p.id} active={s.projects.includes(p.id)} accentColor={typeColor(p.type)}
                  count={appliedByProject[p.id] ?? 0}
                  title={`${appliedByProject[p.id] ?? 0} change(s) applied on ${env}`}
                  icon={<span className="rb-dot" style={{ background: typeColor(p.type) }} />}
                  style={PILL} onClick={() => set({ projects: toggle(s.projects, p.id) })}>
                  {p.id}{p.type ? <span className="rb-pill-type">{TYPE_LABEL[p.type] ?? p.type}</span> : null}
                </TogglePillView>
              ))}
            </div>
          )}
        </section>

        <section className="rb-sec">
          <div className="rb-sec-title"><span className="rb-num">3</span>Only some kinds of change <span className="rb-optional">optional: nothing picked means everything</span></div>
          <div className="rb-kinds">
            {KIND_GROUPS.map(g => (
              <div key={g.title} className="rb-kind-group">
                <div className="rb-kind-head"><b style={{ color: g.color }}>{g.title}</b><span>{g.hint}</span></div>
                <div className="rb-pills">
                  {g.kinds.map(k => (
                    <TogglePillView key={k.id} active={s.kinds.includes(k.id)} accentColor={g.color} style={PILL} onClick={() => set({ kinds: toggle(s.kinds, k.id) })}>
                      {k.label}
                    </TogglePillView>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="rb-sec">
          <div className="rb-sec-title">Why (optional)</div>
          <TextInputView size="md" width="fullWidth" value={s.reason ?? ''} placeholder="Saved in git with this rollback" onChange={e => setState({ ...s, reason: e.target.value })} />
        </section>

        <div className={`rb-cmd${ready ? '' : ' rb-cmd--empty'}`}>
          <span className="rb-cmd-label">Runs in the Runner tab</span>
          <code>{ready ? `dmcr ${key}` : s.scope === 'release' ? 'Pick at least one release' : 'Pick at least one project'}</code>
        </div>

        {s.previewedKey === key && !s.loading && (
          s.error ? <div className="rl-problem"><ShieldAlertIcon size={15} /><pre>{s.error}</pre></div> : (
            <div className="rb-preview">
              <div className="rl-plan-title">{s.changes?.length ? `${s.changes.length} change(s) will be reverted, newest first` : 'Nothing applied in this pick.'}</div>
              <PlanTable changes={s.changes ?? []} projects={catalog.projects} />
              {!!s.problems?.length && (
                <div className="rl-blocked">
                  {(() => {
                    // a manual-only (danger_) change in the pick: DMCR never reverts it, the DBA does, with its script
                    const manualIds = s.problems!.map(p => /^(\S+) is a manual-only \(danger_\) change/.exec(p)?.[1]).filter((x): x is string => !!x);
                    const others = s.problems!.length - manualIds.length;
                    const head = manualIds.length && !others
                      ? `${manualIds.length} manual-only change${manualIds.length === 1 ? '' : 's'} in this pick: DMCR will not revert ${manualIds.length === 1 ? 'it' : 'them'}. Run ${manualIds.length === 1 ? 'its' : 'each'} revert script by hand first, then Preview again.`
                      : `${s.problems!.length} reason${s.problems!.length === 1 ? '' : 's'} DMCR will not revert this pick`;
                    return (
                      <>
                        <div className="rl-blocked-head"><ShieldAlertIcon size={16} /><b>Blocked</b><span>{head}</span></div>
                        {s.problems!.map((p, i) => {
                          const id = /^(\S+) is a manual-only \(danger_\) change/.exec(p)?.[1];
                          return (
                            <div key={`p${i}`} className="rl-blocked-row"><span className="rl-blocked-dot" /><span><WarnText text={p} /></span>
                              {id && <ButtonView variant="primary" accentColor="var(--bs-status-error)" iconLeft={<ShieldAlertIcon size={13} />} label="Revert script for DBeaver" onClick={() => onManualRevert(id)} />}
                            </div>
                          );
                        })}
                      </>
                    );
                  })()}
                </div>
              )}
              {s.warnings?.map((w, i) => <div key={`w${i}`} className="rl-warning"><WarningTriangleIcon size={14} /><span><WarnText text={w} /></span></div>)}
            </div>
          )
        )}
      </div>
    </ModalView>
  );
}
