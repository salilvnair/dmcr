import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import {
  ButtonView, IconButtonView, ChipView, CheckboxView, ContextMenuView, PopoverView, SegmentedControlView, SkeletonView, TextInputView, LoaderView,
  ArchiveIcon, InfoCircleIcon, BlockedIcon, CalendarIcon, CheckCircleIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CollapseAllIcon, ColumnsIcon,
  DatabaseTableIcon, ExpandAllIcon, EyeIcon, LayersIcon, LockIcon, MergeIcon, MoreHorizontalIcon, PackageDependencyIcon, PlusIcon, RocketLaunchIcon, SearchIcon,
  HistoryClockIcon, ShieldAlertIcon, TestTubeIcon, TrashIcon, UndoIcon, UserCheckIcon, WarningTriangleIcon,
} from '@salilvnair/dui';
import { LockLintChip, type LintFinding } from '../../components/LockLint';
import { usePager } from '../../components/BigList';
import { ChangeIdLabel } from '../runner/views/ChangeIdLabel';
import { AUTO_ARCHIVE_DEFAULT, archiveDay, dayTitle, groupReleases, limitLabel, plural, type Board, type BoardChange, type Group, type Project, type Release } from './board';
import './ReleasesBoard.css';

export type BoardRow = BoardChange & { kind: string; inferredKind: string; requested_by: string; created_by: string; dropped_reason: string; metaError?: string; /** a merge change: the two it puts together */ merges?: string[]; lint?: LintFinding[] };
export type EnvApprovals = { required: boolean; byId: Record<string, { state: string }> } | null;
export type DeployAsk = {
  title: string; env: string; ids: string[];
  /** --release X / --project X when everything of it goes; else the runner gets the list of changes */
  scope?: string[];
  /** changes of it left out: not on the environment before it yet / never for this one */
  waiting: number; never: number;
};

export interface BoardActions {
  deploy: (d: DeployAsk) => void;
  approve: (env: string, ids: string[], release?: string) => void;
  manualScript: (id: string, env: string) => void;
  markApplied: (id: string, env: string) => void;
  openFiles: (ids: string[], title?: ReactNode) => void;
  newProject: (release: string) => void;
  newTestRelease: () => void;
  editRelease: (r: Release) => void;
  editProject: (p: Project) => void;
  editChange: (id: string) => void;
  archive: (ids: string[], on: boolean) => void;
  deleteReleases: (ids: string[]) => void;
  deleteProject: (id: string) => void;
  moveProjects: (ids: string[], release: string) => void;
  /** undefined = every environment */
  setLimit: (kind: 'release' | 'project' | 'change', id: string, envs: string[] | undefined) => void;
  notGoing: (kind: 'project' | 'change', id: string) => void;
  bringBack: (kind: 'project' | 'change', id: string) => void;
  rollback: (scope: 'release' | 'project', id: string) => void;
  test: (id: string) => void;
  openSettings: () => void;
}

type View = 'releases' | 'projects' | 'changes' | 'test' | 'conflicts' | 'runs';
type MenuItem = { id: string; label: string; description?: string; icon?: ReactNode; iconColor?: string; danger?: boolean; disabled?: boolean; separator?: boolean; onClick?: () => void };
const PAGE = 15;
const HIDDEN_KEY = 'dmcr.releases.hiddenEnvs';
const readHidden = (): string[] => { try { const v = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
const stop = (e: MouseEvent) => e.stopPropagation();
const flip = <T,>(set: Set<T>, v: T, on = !set.has(v)) => { const n = new Set(set); if (on) n.add(v); else n.delete(v); return n; };
const ACC = 'var(--dm-c-818cf8)', RED = 'var(--dm-c-f87171)', SKY = 'var(--dm-c-38bdf8)';

export function ReleasesBoard({ board: b, rows, testEnv, errors, approvals, today, lockedWhy, savingKey, conflictProjects, conflictCount, conflicts, runs, act, empty }: {
  board: Board; rows: Map<string, BoardRow>; testEnv: string;
  /** environments that could not be read, and why */
  errors: Record<string, string>; approvals: Record<string, EnvApprovals>; today: string;
  /** set: nothing can be changed or deployed yet (no DBA name) */
  lockedWhy?: string; savingKey?: string;
  conflictProjects: Set<string>; conflictCount: number; conflicts: ReactNode; runs: ReactNode; act: BoardActions;
  /** shown in place of the list while there are no releases */
  empty: ReactNode;
}) {
  const [view, setView] = useState<View>('releases');
  const [cur, setCur] = useState<string | null>(null);
  const [filter, setFilter] = useState('active');
  const [pFilter, setPFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [openReleases, setOpenReleases] = useState<Set<string>>(new Set());
  const [openProjects, setOpenProjects] = useState<Set<string>>(new Set());
  const [pickR, setPickR] = useState<Set<string>>(new Set());
  const [pickC, setPickC] = useState<Set<string>>(new Set());
  // where the bar of ticked rows was dragged to; null = under the table
  const [hudAt, setHudAt] = useState<HudAt>(null);
  const [hidden, setHidden] = useState<string[]>(readHidden);
  const [menu, setMenu] = useState<{ el: HTMLElement; items: MenuItem[] } | null>(null);
  const [envMenu, setEnvMenu] = useState<HTMLElement | null>(null);
  const [picker, setPicker] = useState<{ el: HTMLElement; title?: string; loose?: boolean; archived?: boolean; pick: (id: string) => void } | null>(null);
  // a hotfix that has to be merged: its Merge button opens the Conflicts tab
  useEffect(() => { const h = () => { setView('conflicts'); setCur(null); }; window.addEventListener('dmcr:open-conflict', h); return () => window.removeEventListener('dmcr:open-conflict', h); }, []);
  const q = query.trim().toLowerCase();

  const order = b.order, last = order[order.length - 1] ?? '';
  const envs = order.filter(e => !hidden.includes(e));
  useEffect(() => { try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(hidden)); } catch { /* no storage */ } }, [hidden]);
  // a deleted or renamed release: back to the list
  useEffect(() => { if (cur && !b.release.has(cur)) setCur(null); }, [b, cur]);
  useEffect(() => { setPickC(new Set()); }, [cur, view]);
  useEffect(() => { setPickR(new Set()); }, [view, filter]);
  // what was picked and is gone (deleted, moved out) is not picked any more
  const pickedR = useMemo(() => [...pickR].filter(id => b.release.has(id)), [pickR, b]);
  const canDelete = pickedR.filter(id => !b.noDelete(b.changesIn(id)));
  const pickedC = useMemo(() => [...pickC].filter(id => b.change.has(id)), [pickC, b]);

  const title = (r: Release) => r.name || dayTitle(r.date || r.id, today);
  const loose = b.projectsOf('');
  const isTest = (x: { environments?: string[] } | undefined) => limitLabel(x?.environments, order, testEnv) === 'Test only';
  // test only releases have their own tab; the Releases tab lists what ships
  const allActive = b.catalog.releases.filter(r => !r.archived), active = allActive.filter(r => !isTest(r)), testReleases = allActive.filter(isTest), archived = b.catalog.releases.filter(r => r.archived);
  const activeProjects = useMemo(() => b.catalog.projects.filter(p => !b.releaseOf(p)?.archived), [b]);
  const activeChanges = useMemo(() => [...activeProjects.flatMap(p => b.changesOf(p.id)), ...b.changesOf('')], [b, activeProjects]);
  const noProject = b.changesOf('');
  const lag = useMemo(() => new Map(b.hotfixesToSync().map(x => [x.change.id, x.missing])), [b]);
  // marked test only themselves: what is in a test only release (or project) is listed with it, not again
  const testProjects = activeProjects.filter(p => p.status !== 'dropped' && isTest(p) && !isTest(b.releaseOf(p)));
  const testChanges = activeChanges.filter(c => { const p = b.project.get(c.project); return !b.notGoing(c) && isTest(c) && !isTest(p) && !isTest(b.releaseOf(p)); });

  /** Where a project or change stops, its project and release counted: '' = it goes all the way */
  const limitOfProject = (p: Project) => limitLabel(order.filter(e => b.projectGoesTo(p, e)), order, testEnv);
  const limitOfChange = (c: BoardChange) => limitLabel(order.filter(e => b.goesTo(c, e)), order, testEnv);
  const hitP = (p: Project) => `${p.id} ${p.name ?? ''}`.toLowerCase().includes(q) || b.changesOf(p.id).some(c => c.id.toLowerCase().includes(q));
  const hitName = (r: Release) => `${r.id} ${title(r)} ${dayTitle(r.date || r.id, today)}`.toLowerCase().includes(q);
  const hitR = (r: Release) => !q || hitName(r) || b.projectsOf(r.id).some(hitP);
  const sorted = (ps: Project[]) => {
    const rank = (p: Project) => (conflictProjects.has(p.id) ? 0 : p.status === 'dropped' ? 3 : b.unfinished(b.changesOf(p.id)) ? 1 : 2);
    return ps.map(p => ({ p, k: rank(p) })).sort((x, y) => x.k - y.k).map(x => x.p);
  };

  const go = (id: string, find = '') => { setCur(id); setView(v => (v === 'test' && isTest(b.release.get(id)) ? 'test' : 'releases')); setPFilter('all'); setQuery(find); setOpenProjects(b.project.has(find) ? new Set([find]) : new Set()); };
  const tab = (v: View) => { setView(v); setCur(null); setQuery(''); setFilter('active'); };
  const openMenu = (e: MouseEvent, items: MenuItem[]) => { e.stopPropagation(); setMenu({ el: e.currentTarget as HTMLElement, items }); };

  /* ── deploy from a cell ── */
  const ask = (name: string, env: string, changes: BoardChange[], scope?: string[]) => {
    const n = b.count(changes, env);
    act.deploy({ title: name, env, ids: n.ready, waiting: n.waiting, never: n.never, scope: n.waiting ? undefined : scope });
  };

  /* ── "Where does it go?" ── */
  const limitItems = (kind: 'release' | 'project' | 'change', id: string, own: string[] | undefined, changes: BoardChange[], parent: (env: string) => boolean): MenuItem[] => {
    if (order.length < 2) return [];
    const sep = { id: `sep-${kind}`, label: '', separator: true };
    if (!b.loaded) return [{ id: 'where', label: 'Where does it go?', description: 'Known once every environment is read', disabled: true }, sep];
    const reach = order.reduce((n, e, i) => (parent(e) ? i + 1 : n), 0), far = b.furthest(changes) + 1, now = limitLabel(own, order, testEnv);
    const stops = [...new Set([order.length, order.indexOf(testEnv) + 1, ...order.map((_, i) => order.length - i)])].filter(k => k >= 1 && k <= reach && k >= far);
    const items = stops.map<MenuItem>(k => {
      const list = k === order.length ? undefined : order.slice(0, k), label = limitLabel(list, order, testEnv), on = label === now || (!now && k === reach && k < order.length);
      return {
        id: `stop-${k}`, label: label || `All the way to ${last}`, description: label === 'Test only' ? `Never goes to ${order.slice(k).join(', ')}` : undefined,
        icon: on ? <CheckIcon size={13} /> : !label ? <RocketLaunchIcon size={13} /> : label === 'Test only' ? <TestTubeIcon size={13} /> : <LockIcon size={13} />, iconColor: on ? 'var(--dm-c-4ade80)' : undefined,
        onClick: on ? undefined : () => act.setLimit(kind, id, list),
      };
    });
    const testAt = order.indexOf(testEnv) + 1;
    if (testAt < far && far > 0) items.push({ id: 'no-test', label: 'Test only', description: `Not possible: ${changes.length > 1 ? 'some of it is' : 'it is'} already on ${order[far - 1]}`, icon: <TestTubeIcon size={13} />, disabled: true });
    if (kind !== 'release' && reach < order.length) items.push({ id: 'from', label: reach ? `Cannot go past ${order[reach - 1]}` : 'Not going', description: `Set by its ${kind === 'project' ? 'release' : 'project or release'}`, icon: <InfoCircleIcon size={13} />, disabled: true });
    if (!items.length || lockedWhy) return [];
    return [{ id: 'where', label: 'Where does it go?', disabled: true }, ...items, sep];
  };

  /** The everyday actions, as icons on the row; the rest is under the three dots */
  type Quick = { icon: ReactNode; title: string; onClick: () => void; off?: string | false; color?: string };
  const releaseQuick = (r: Release): Quick[] => [
    { icon: <EditIcon size={13} />, title: 'Edit release', off: b.noEdit(b.changesIn(r.id)), onClick: () => act.editRelease(r) },
    { icon: <UndoIcon size={13} />, title: 'Roll back', off: b.furthest(b.changesIn(r.id)) < 0 && 'Nothing of it is deployed', onClick: () => act.rollback('release', r.id) },
    { icon: <ArchiveIcon size={13} />, title: r.archived ? 'Back to active' : 'Archive', color: r.archived ? ACC : b.releaseFinished(r, today) ? 'var(--dm-c-4ade80)' : undefined, onClick: () => act.archive([r.id], !r.archived) },
    { icon: <TrashIcon size={13} />, title: 'Delete release', off: b.noDelete(b.changesIn(r.id)), onClick: () => act.deleteReleases([r.id]) },
  ];
  const goingQuick = (kind: 'project' | 'change', id: string, dropped: boolean, deployed: boolean): Quick => (dropped
    ? { icon: <CheckCircleIcon size={13} />, title: 'Going again', color: 'var(--dm-c-4ade80)', onClick: () => act.bringBack(kind, id) }
    : { icon: <BlockedIcon size={13} />, title: 'Not going: no deploy picks it up', off: deployed && 'It is deployed: roll it back first', onClick: () => act.notGoing(kind, id) });
  const projectQuick = (p: Project): Quick[] => {
    const far = b.furthest(b.changesOf(p.id));
    return [
      { icon: <EditIcon size={13} />, title: 'Edit project', off: b.noEdit(b.changesOf(p.id)), onClick: () => act.editProject(p) },
      { icon: <UndoIcon size={13} />, title: 'Roll back', off: far < 0 && 'Nothing of it is deployed', onClick: () => act.rollback('project', p.id) },
      goingQuick('project', p.id, p.status === 'dropped', far === order.length - 1 && far >= 0 && !b.unfinished(b.changesOf(p.id))),
      { icon: <TrashIcon size={13} />, title: 'Delete project', off: b.noDelete(b.changesOf(p.id)), onClick: () => act.deleteProject(p.id) },
    ];
  };
  const changeQuick = (c: BoardRow): Quick[] => {
    const p = b.project.get(c.project), far = b.furthest([c]), testAt = order.indexOf(testEnv), own = isTest(c), dropped = c.status === 'dropped';
    const inherited = !own && limitOfChange(c) === 'Test only';
    return [
      { icon: <EditIcon size={13} />, title: 'Edit change', off: b.noEdit([c]), onClick: () => act.editChange(c.id) },
      ...(order.length > 1 ? [{ icon: <TestTubeIcon size={13} />, title: own ? `Send it to ${last} again` : inherited ? `Test only: set by its ${isTest(p) ? 'project' : 'release'}` : 'Test only', color: own || inherited ? SKY : undefined,
        off: inherited ? `Test only: set by its ${isTest(p) ? 'project' : 'release'}` : dropped ? 'Not going' : !own && far > testAt && `Already on ${order[far]}`, onClick: () => act.setLimit('change', c.id, own ? undefined : order.slice(0, testAt + 1)) }] : []),
      goingQuick('change', c.id, dropped, far >= 0),
    ];
  };

  const releaseMenu = (r: Release): MenuItem[] => {
    const cs = b.changesIn(r.id);
    return [
      ...(cur === r.id ? [] : [{ id: 'open', label: 'Open the release', icon: <ChevronRightIcon size={13} />, onClick: () => go(r.id) }, { id: 's0', label: '', separator: true }]),
      ...(r.archived ? [] : limitItems('release', r.id, r.environments, cs, () => true)),
      { id: 'del', label: 'Delete release', description: b.noDelete(cs) || 'Keeps its projects and changes', icon: <TrashIcon size={13} />, danger: !b.noDelete(cs), disabled: !!lockedWhy || !!b.noDelete(cs), onClick: () => act.deleteReleases([r.id]) },
    ];
  };
  const projectMenu = (p: Project, el: HTMLElement): MenuItem[] => {
    const cs = b.changesOf(p.id), dropped = p.status === 'dropped', rel = b.releaseOf(p);
    return [
      ...(dropped ? []
        : limitItems('project', p.id, p.environments, cs, e => !rel?.environments?.length || rel.environments.some(x => x.toLowerCase() === e.toLowerCase()))),
      { id: 'move', label: 'Move to a release', description: b.noEdit(cs) || undefined, icon: <CalendarIcon size={13} />, disabled: !!lockedWhy || !!b.noEdit(cs), onClick: () => setPicker({ el, title: `Move ${p.id} to`, loose: !!rel, pick: to => act.moveProjects([p.id], to) }) },
      { id: 'files', label: 'See its SQL', icon: <EyeIcon size={13} />, disabled: !cs.length, onClick: () => act.openFiles(cs.map(c => c.id), <span className="rl-mono">{p.id} · {plural(cs.length, 'change')}</span>) },
      { id: 'del', label: 'Delete project', description: b.noDelete(cs) || (cs.length ? 'Keeps its changes' : undefined), icon: <TrashIcon size={13} />, danger: !b.noDelete(cs), disabled: !!lockedWhy || !!b.noDelete(cs), onClick: () => act.deleteProject(p.id) },
    ];
  };
  const changeMenu = (c: BoardRow): MenuItem[] => {
    const p = b.project.get(c.project), dropped = c.status === 'dropped';
    const testable = order.some(e => e !== b.prod && b.state(c, e) === 'ready');
    return [
      ...(dropped || order.length < 3 ? []
        : limitItems('change', c.id, c.environments, [c], e => !p || b.projectGoesTo(p, e))),
      { id: 'sql', label: 'See its SQL', icon: <EyeIcon size={13} />, onClick: () => act.openFiles([c.id]) },
      ...(testable ? [{ id: 'test', label: 'Round-trip test', description: 'Deploy, check, roll back: nothing stays', icon: <TestTubeIcon size={13} />, onClick: () => act.test(c.id) }] : []),
    ];
  };

  /* ── cells ── */
  const envCell = (env: string, changes: BoardChange[], name: string, scope?: string[], single = false, release?: string) => {
    if (!b.applied[env]) return <span key={env} className="rv-cell">{errors[env] ? <span className="rv-dim" title={errors[env]}><WarningTriangleIcon size={13} /></span> : <SkeletonView variant="text" width={single ? 22 : 52} height={11} />}</span>;
    const n = b.count(changes, env);
    const need = approvals[env]?.required ? n.ready.filter(id => approvals[env]?.byId[id]?.state !== 'approved') : [];
    const isProd = env === b.prod;
    if (!n.total) return <span key={env} className="rv-cell rv-dim" title={n.never ? `Never goes to ${env}` : n.off ? 'Not going' : undefined}>{n.never ? <LockIcon size={12} /> : n.off ? '–' : ''}</span>;
    const frac = `${n.on}/${n.total}`;
    const rocket = n.ready.length > 0 && (
      <ButtonView size="md" variant="secondary" color={isProd ? RED : ACC} className={`rv-dep${isProd ? ' rv-dep--prod' : ''}`} iconLeft={<RocketLaunchIcon size={12} />} label={single ? undefined : String(n.ready.length)}
        disabled={!!lockedWhy} title={lockedWhy ?? `Deploy ${single ? name : plural(n.ready.length, 'change')} to ${env}`} aria-label={`Deploy ${single ? name : `${n.ready.length} of ${name}`} to ${env}`}
        onClick={e => { e.stopPropagation(); ask(name, env, changes, scope); }} />
    );
    const sign = need.length > 0 && (
      <IconButtonView size="md" variant="ghost" color="var(--dm-c-fbbf24)" icon={<UserCheckIcon size={13} />} disabled={!!lockedWhy} title={`${plural(need.length, 'change')} need a sign-off for ${env}`} aria-label={`Approve for ${env}`}
        onClick={e => { e.stopPropagation(); act.approve(env, n.ready, release); }} />
    );
    const hand = n.manual.length > 0 && (
      <IconButtonView size="md" variant="ghost" color="var(--bs-status-error)" icon={<ShieldAlertIcon size={13} />} title={`${plural(n.manual.length, 'change')} to run by hand on ${env}`} aria-label={`Run by hand on ${env}`}
        onClick={e => openMenu(e, n.manual.slice(0, 12).flatMap(id => [
          { id: `s-${id}`, label: n.manual.length > 1 ? `Script: ${id}` : 'Script for DBeaver', description: `Run it on ${env} yourself`, icon: <ShieldAlertIcon size={13} />, onClick: () => act.manualScript(id, env) },
          { id: `m-${id}`, label: n.manual.length > 1 ? `Mark applied: ${id}` : 'Mark applied', description: 'It already ran by hand; DMCR checks it', icon: <CheckCircleIcon size={13} />, disabled: !!lockedWhy, onClick: () => act.markApplied(id, env) },
        ]))} />
    );
    if (single) return <span key={env} className={`rv-cell${n.on ? ' rv-ok' : ''}`} title={n.on ? `On ${env}` : undefined}>{n.on ? <CheckIcon size={13} /> : rocket || hand || <span className="rv-dim" title={`Not on ${b.promoteFrom[env]} yet`}>waiting</span>}{sign}</span>;
    if (n.on === n.total) return <span key={env} className="rv-cell rv-ok" title={`All ${n.on} on ${env}`}><CheckIcon size={13} />{n.on}</span>;
    return <span key={env} className="rv-cell">{rocket}{hand}{sign}<em title={n.waiting ? `${n.waiting} not on ${b.promoteFrom[env]} yet` : undefined}>{frac}</em></span>;
  };
  const dots = (label: string, quick: Quick[], items: (el: HTMLElement) => MenuItem[], saving = false, blank = false) => (saving
    ? <span className="rv-acts"><LoaderView variant="spinner" size="sm" /></span>
    : <span className="rv-acts" onClick={stop}>{quick.map(a => <IconButtonView key={a.title} size="md" variant="ghost" icon={a.icon} color={a.color} disabled={!!lockedWhy || !!a.off} title={lockedWhy ?? (a.off || a.title)} aria-label={`${a.title}: ${label}`} onClick={a.onClick} />)}{blank && <i className="rv-noact" />}<IconButtonView size="md" variant="ghost" icon={<MoreHorizontalIcon size={14} />} title={`More for ${label}`} aria-label={`More for ${label}`} onClick={e => openMenu(e, items(e.currentTarget as HTMLElement))} /></span>);
  const limitChip = (label: string) => label && <ChipView size="xs" color={SKY} icon={label === 'Test only' ? <TestTubeIcon size={11} /> : <LockIcon size={11} />} label={label} />;
  const chev = (open: boolean, label: string, onClick?: () => void) => <button type="button" className={`rv-chev${open ? ' is-open' : ''}`} aria-expanded={open} aria-label={label} onClick={onClick ? e => { e.stopPropagation(); onClick(); } : undefined}><ChevronRightIcon size={13} /></button>;

  /* ── rows ── */
  const changeRow = (c: BoardRow, o: { flat?: boolean; tick?: boolean; gap?: boolean } = {}) => {
    const p = b.project.get(c.project);
    return (
      <div key={c.id} className="rv-r rv-change" onClick={() => act.openFiles([c.id])} title={c.metaError ? `meta.json: ${c.metaError}` : undefined}>
        {o.tick ? <span className="rv-tick" onClick={stop}><CheckboxView size="sm" checked={pickC.has(c.id)} onChange={on => setPickC(s => flip(s, c.id, on))} /></span> : o.gap ? <i /> : null}
        <span className="rv-c1">
          <span className="rv-l1"><ChangeIdLabel id={c.id} projectType={p?.type} />{c.metaError && <WarningTriangleIcon size={12} />}{c.status === 'dropped' && <ChipView size="xs" icon={<BlockedIcon size={11} />} label="Not going" color="var(--dm-c-94a3b8)" />}{c.environments?.length ? limitChip(limitOfChange(c)) : null}{!!c.merges?.length && <span title={`Puts ${c.merges.join(' and ')} together, so the one that goes last does not undo the other`}><ChipView size="xs" color="var(--dm-c-4ade80)" icon={<MergeIcon size={11} />} label={`Merges ${c.merges.map(m => m.split('_')[0]).join(' + ')}`} /></span>}{lag.has(c.id) && <ChipView size="xs" color={RED} icon={<ShieldAlertIcon size={11} />} label={`On ${c.hotfix!.env}, not on ${lag.get(c.id)!.join(', ')}`} />}</span>
          <span className="rv-sub">
            {o.flat && (p ? <><button type="button" className="rv-lnk rl-mono" onClick={e => { e.stopPropagation(); if (b.releaseOf(p)) go(p.release!, p.id); }}>{p.id}</button> · </> : <><span className="rl-warn">no project</span> · </>)}
            {[c.kind || c.inferredKind, c.requested_by || c.created_by].filter(Boolean).join(' · ')} <LockLintChip findings={c.lint} />{c.status === 'dropped' && c.dropped_reason ? ` · ${c.dropped_reason}` : ''}
          </span>
        </span>
        {envs.map(e => envCell(e, [c], c.id, undefined, true))}
        {dots(c.id, changeQuick(c), () => changeMenu(c), savingKey === `change:${c.id}`, !o.flat)}
      </div>
    );
  };
  const projectRow = (p: Project, o: { showRelease?: boolean; tick?: boolean; gap?: boolean } = {}) => {
    const cs = b.changesOf(p.id), open = openProjects.has(p.id), n = cs.filter(c => pickC.has(c.id)).length, rel = b.releaseOf(p);
    return (
      <div key={p.id} className={`rv-p${open ? ' is-open' : ''}`}>
        <div className={`rv-r rv-click${p.status === 'dropped' ? ' rv-off' : ''}`} onClick={() => setOpenProjects(s => flip(s, p.id))}>
          {o.tick ? <span className="rv-tick" onClick={stop}><CheckboxView size="sm" checked={cs.length > 0 && n === cs.length} indeterminate={n > 0 && n < cs.length} disabled={!cs.length} onChange={on => setPickC(s => cs.reduce((x, c) => flip(x, c.id, on), s))} /></span> : o.gap ? <i /> : null}
          <span className="rv-c1">
            <span className="rv-l1">{chev(open, `Changes of ${p.id}`)}<b className="rl-mono rv-id" title={p.id}>{p.id}</b>
              {conflictProjects.has(p.id) && <span onClick={stop}><ChipView size="xs" color={RED} icon={<MergeIcon size={11} />} label="Conflict" onClick={() => tab('conflicts')} /></span>}
              {p.status === 'dropped' ? <ChipView size="xs" icon={<BlockedIcon size={11} />} label="Not going" color="var(--dm-c-94a3b8)" /> : limitChip(limitOfProject(p))}</span>
            <span className="rv-sub rv-in">{[p.name, plural(cs.length, 'change'), o.showRelease ? '' : TYPE[p.type ?? ''] ?? p.type, p.status === 'dropped' ? p.dropped_reason : ''].filter(Boolean).join(' · ')}
              {o.showRelease && <> · {rel ? <button type="button" className="rv-lnk" onClick={e => { e.stopPropagation(); go(rel.id, p.id); }}>{title(rel)}</button> : 'no release'}</>}</span>
          </span>
          {envs.map(e => envCell(e, cs, p.id, ['--project', p.id]))}
          {dots(p.id, projectQuick(p), el => projectMenu(p, el), savingKey === `project:${p.id}`)}
        </div>
        {open && <div className="rv-kids">{cs.length ? <Paged items={cs} id={p.id}>{c => changeRow(rows.get(c.id)!, { tick: o.tick, gap: o.gap })}</Paged> : <div className="rv-empty">No changes in it yet. Pick this project when you save a change.</div>}</div>}
      </div>
    );
  };
  const releaseRow = (r: Release) => {
    const cs = b.changesIn(r.id), ps = b.projectsOf(r.id), open = openReleases.has(r.id), found = q && !hitName(r) ? ps.filter(hitP) : [];
    const testOnly = r.environments?.length ? 0 : ps.filter(p => limitLabel(p.environments, order, testEnv) === 'Test only').length;
    return (
      <div key={r.id} className={`rv-rel${open ? ' is-open' : ''}`}>
        <div className="rv-r rv-click" onClick={() => setOpenReleases(s => flip(s, r.id))}>
          <span className="rv-tick" onClick={stop}><CheckboxView size="sm" checked={pickR.has(r.id)} onChange={on => setPickR(s => flip(s, r.id, on))} /></span>
          <span className="rv-c1 rv-c1--rel">{chev(open, `Projects of ${title(r)}`)}<DateTile date={r.date || r.id} />
            <span className="rv-names"><span className="rv-l1"><button type="button" className="rv-lnk rv-name" onClick={e => { e.stopPropagation(); go(r.id, found.length ? query : ''); }}>{title(r)}</button>{limitChip(limitLabel(r.environments, order, testEnv))}{r.status === 'cancelled' && <ChipView size="xs" label="cancelled" color="var(--dm-c-94a3b8)" />}</span>
              <span className="rv-sub">{found.length ? `has ${found.slice(0, 2).map(p => p.id).join(', ')}${found.length > 2 ? ` and ${found.length - 2} more` : ''}` : <>{r.name ? `${dayTitle(r.date || r.id, today)} · ` : ''}{plural(ps.length, 'project')} · {plural(cs.length, 'change')}{testOnly ? <> · <b className="rv-sky">{plural(testOnly, 'project')} test only</b></> : null}{r.archived_auto && r.archived ? ` · archived by itself ${dayTitle(r.archived_at ?? '', today)}` : ''}</>}</span></span>
          </span>
          {envs.map(e => envCell(e, cs, title(r), ['--release', r.id], false, r.id))}
          {dots(title(r), releaseQuick(r), () => releaseMenu(r), savingKey === `release:${r.id}`)}
        </div>
        {open && <div className="rv-rkids">{sorted(ps).slice(0, 10).map(p => projectRow(p, { gap: true }))}{!ps.length && <div className="rv-empty">No projects in it yet.</div>}
          <div className="rv-rfoot"><ButtonView size="md" variant="secondary" color={ACC} className="rv-addp" iconLeft={<PlusIcon size={13} />} label="Add project" aria-label={`Add a project to ${title(r)}`} disabled={!!lockedWhy} title={lockedWhy} onClick={() => act.newProject(r.id)} />
          <ButtonView size="md" variant="ghost" label={ps.length > 10 ? `Open the release to see all ${ps.length} projects` : 'Open the release'} iconRight={<ChevronRightIcon size={12} />} onClick={() => go(r.id)} /></div></div>}
      </div>
    );
  };

  /* ── pieces ── */
  const head = (label: ReactNode, tick?: ReactNode) => (
    <div className="rv-r rv-hd">{tick}<span className="rv-c1 rv-c1--hd">{label}</span>
      {envs.map(e => <span key={e} className={`rv-eh${e === b.prod ? ' rv-eh--prod' : ''}`} title={errors[e]}>{e}{errors[e] && <WarningTriangleIcon size={12} />}</span>)}<span /></div>
  );
  const table = (children: ReactNode, tick = false) => <div className={`rv-mx${tick ? ' rv-tk' : ''}${envs.length > 5 ? ' rv-many' : ''}`} style={{ ['--n' as string]: envs.length }}><div className="rv-mi">{children}</div></div>;
  const expandBtns = (all: () => void, none: () => void) => <>
    <span className="rv-xb"><ButtonView size="sm" variant="ghost" iconLeft={<ExpandAllIcon size={12} />} label="Expand all" onClick={all} /><ButtonView size="sm" variant="ghost" iconLeft={<CollapseAllIcon size={12} />} label="Collapse all" onClick={none} /></span>
    <span className="rv-xs"><IconButtonView size="sm" variant="ghost" icon={<ExpandAllIcon size={13} />} title="Expand all" aria-label="Expand all" onClick={all} /><IconButtonView size="sm" variant="ghost" icon={<CollapseAllIcon size={13} />} title="Collapse all" aria-label="Collapse all" onClick={none} /></span></>;
  const bar = (placeholder: string, value: string, set: (v: string) => void, options: [string, string, number][]) => (
    <div className="rv-bar">
      <span className="rv-find"><TextInputView size="md" width="fullWidth" value={query} placeholder={placeholder} iconLeft={<SearchIcon size={13} />} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); } }} /></span>
      <SegmentedControlView size="md" variant="rounded" accentColor="var(--bs-accent)" value={value} onChange={set} options={options.map(([v, l, n]) => ({ value: v, label: `${l} ${n}` }))} />
      <span className="rv-gap" />
      {order.length > 1 && <ButtonView size="md" variant="secondary" iconLeft={<ColumnsIcon size={13} />} label={envs.length < order.length ? `${envs.length} of ${order.length} environments` : plural(order.length, 'environment')} onClick={e => setEnvMenu(e.currentTarget as HTMLElement)} />}
    </div>
  );
  const nothing = <div className="rv-empty">Nothing matches.</div>;

  /** Finished ones: archive them now, or when they go by themselves */
  const doneNote = (list: Release[]) => {
    const rule = b.catalog.settings?.auto_archive ?? AUTO_ARCHIVE_DEFAULT, on = rule.enabled && (list[0] && isTest(list[0]) ? rule.test_only : true);
    const done = list.filter(r => b.releaseFinished(r, today)), next = done.filter(r => !r.keep_active && archiveDay(r, rule)).map(r => archiveDay(r, rule)).sort()[0];
    return done.length > 0 && !q && (
      <div className="rv-note"><CheckCircleIcon size={14} /><span>{done.length === 1 ? `${title(done[0])} is finished.` : `${done.length} releases are finished.`} {on && next ? (next <= today ? '' : `${done.length === 1 ? 'It archives' : 'The next one archives'} by itself on ${dayTitle(next, today)}.`) : on ? '' : 'Automatic archiving is off.'}</span>
        <ButtonView size="md" variant="secondary" iconLeft={<ArchiveIcon size={13} />} label="Archive now" disabled={!!lockedWhy} onClick={() => act.archive(done.map(r => r.id), true)} />
        <ButtonView size="md" variant="ghost" label="Settings" onClick={act.openSettings} /></div>
    );
  };

  /* ── the list of releases ── */
  const listView = () => {
    if (!b.catalog.releases.length) return empty;
    const ready = active.filter(r => b.applied[last] && b.count(b.changesIn(r.id), last).ready.length > 0);
    const from = filter === 'arch' ? archived : filter === 'ready' ? ready : active;
    const shown = from.filter(hitR), groups = groupReleases(shown, today, order, testEnv);
    const isOpen = (g: Group) => (q ? true : openGroups[g.key] ?? !g.shut);
    const setAll = (on: boolean) => setOpenGroups(s => ({ ...s, ...Object.fromEntries(groups.map(g => [g.key, on])) }));
    const anyOpen = groups.some(isOpen), n = shown.filter(r => pickR.has(r.id)).length;
    const looseShown = filter === 'active' ? loose.filter(p => !q || hitP(p)) : [];
    const elsewhere = q && !shown.length && !looseShown.length ? (filter === 'arch' ? active : archived).filter(hitR).length : 0;
    const inTest = q && !shown.length && !looseShown.length && !elsewhere ? testReleases.filter(hitR).length : 0;
    return (
      <>
        {bar('Find a release, project or change', filter, setFilter, [['active', 'Active', active.length], ...(last && b.applied[last] ? [['ready', `Ready for ${last}`, ready.length] as [string, string, number]] : []), ['arch', 'Archived', archived.length]])}
        {filter !== 'arch' && doneNote(active)}
        <section className="rv-card">
          {table(<>
            {head(<><button type="button" className="rv-gt" aria-expanded={anyOpen} title="Open or close every group" onClick={() => setAll(!anyOpen)}><span className={`rv-chev${anyOpen ? ' is-open' : ''}`}><ChevronRightIcon size={13} /></span>Release</button>
              {expandBtns(() => { setAll(true); setOpenReleases(new Set(shown.map(r => r.id))); }, () => { setAll(false); setOpenReleases(new Set()); setOpenProjects(new Set()); })}</>,
              <span className="rv-tick"><CheckboxView size="sm" checked={shown.length > 0 && n === shown.length} indeterminate={n > 0 && n < shown.length} onChange={on => setPickR(on ? new Set(shown.map(r => r.id)) : new Set())} /></span>)}
            {groups.map(g => {
              const open = isOpen(g), w = filter === 'arch' || !b.applied[last] ? 0 : g.releases.filter(r => b.count(b.changesIn(r.id), last).ready.length).length;
              return (
                <div key={g.key}>
                  <button type="button" className={`rv-grp${g.late ? ' rv-grp--late' : ''}`} aria-expanded={open} onClick={() => setOpenGroups(s => ({ ...s, [g.key]: !open }))}>
                    <span><span className={`rv-chev${open ? ' is-open' : ''}`}><ChevronRightIcon size={13} /></span>{g.title}<ChipView size="xs" label={plural(g.releases.length, 'release')} color="var(--dm-c-94a3b8)" />{w > 0 && <ChipView size="xs" label={`${w} ready for ${last}`} color={RED} />}</span></button>
                  {open && <Paged items={g.releases} id={`${filter}|${q}`}>{releaseRow}</Paged>}
                </div>
              );
            })}
            {looseShown.length > 0 && (() => {
              const open = q ? true : openGroups.loose ?? true;
              return (
                <div>
                  <button type="button" className="rv-grp" aria-expanded={open} onClick={() => setOpenGroups(s => ({ ...s, loose: !open }))}><span><span className={`rv-chev${open ? ' is-open' : ''}`}><ChevronRightIcon size={13} /></span>No release<ChipView size="xs" label={plural(looseShown.length, 'project')} color="var(--dm-c-94a3b8)" /></span></button>
                  {open && <Paged items={sorted(looseShown)} id={`loose|${q}`}>{p => projectRow(p, { gap: true })}</Paged>}
                </div>
              );
            })()}
            {inTest > 0 && <div className="rv-empty">Not here, but {plural(inTest, 'test only release')} {inTest === 1 ? 'has' : 'have'} it. <ButtonView size="md" variant="secondary" label="Show" onClick={() => setView('test')} /></div>}
            {!shown.length && !looseShown.length && !inTest && (elsewhere ? <div className="rv-empty">Not here, but {plural(elsewhere, filter === 'arch' ? 'active release' : 'archived release')} {elsewhere === 1 ? 'has' : 'have'} it. <ButtonView size="md" variant="secondary" label="Show" onClick={() => setFilter(filter === 'arch' ? 'active' : 'arch')} /></div> : q ? nothing : <div className="rv-empty">{filter === 'arch' ? 'Nothing archived yet.' : filter === 'ready' ? `Nothing is waiting for ${last}.` : testReleases.length ? 'Every active release is test only: see the Test only tab.' : 'Every release is archived.'}</div>)}
          </>, true)}
        </section>
      </>
    );
  };

  /* ── one release ── */
  const releaseView = (r: Release) => {
    const ps = b.projectsOf(r.id), cs = b.changesIn(r.id), mates = groupReleases(b.catalog.releases.filter(x => !x.archived === !r.archived), today, order, testEnv).flatMap(g => g.releases), ix = mates.findIndex(x => x.id === r.id);
    const F: Record<string, (p: Project) => boolean> = {
      all: () => true, todo: p => p.status !== 'dropped' && b.unfinished(b.changesOf(p.id)), done: p => b.finished(b.changesOf(p.id)),
      held: p => p.status === 'dropped' || !!limitLabel(p.environments, order, testEnv) || b.changesOf(p.id).some(c => c.status === 'dropped' || !!c.environments?.length), con: p => conflictProjects.has(p.id),
    };
    const shown = sorted(ps.filter(p => F[pFilter](p) && (!q || hitP(p)))), ids = shown.flatMap(p => b.changesOf(p.id).map(c => c.id)), n = ids.filter(id => pickC.has(id)).length;
    return (
      <>
        <div className="rv-crumb">
          <ButtonView size="md" variant="ghost" iconLeft={<ChevronLeftIcon size={13} />} label={view === 'test' ? 'Test only' : 'All releases'} onClick={() => { setCur(null); setQuery(''); }} />
          <ButtonView size="md" variant="secondary" iconLeft={<CalendarIcon size={13} />} iconRight={<ChevronDownIcon size={12} />} label={title(r)} onClick={e => setPicker({ el: e.currentTarget as HTMLElement, archived: true, pick: id => go(id) })} />
          <IconButtonView size="md" variant="ghost" icon={<ChevronLeftIcon size={13} />} title="Earlier release" aria-label="Earlier release" disabled={ix <= 0} onClick={() => go(mates[ix - 1].id)} />
          <IconButtonView size="md" variant="ghost" icon={<ChevronRightIcon size={13} />} title="Later release" aria-label="Later release" disabled={ix < 0 || ix >= mates.length - 1} onClick={() => go(mates[ix + 1].id)} />
          {r.archived && <ChipView size="sm" icon={<ArchiveIcon size={11} />} label="Archived" color="var(--dm-c-94a3b8)" />}{limitChip(limitLabel(r.environments, order, testEnv))}
          <span className="rv-gap" />
          <ButtonView size="md" variant="secondary" iconLeft={<PlusIcon size={13} />} label="Add project" disabled={!!lockedWhy} title={lockedWhy} onClick={() => act.newProject(r.id)} />
        </div>
        <section className="rv-card">{table(<>
          {head('')}
          <div className="rv-r rv-total"><span className="rv-c1 rv-c1--rel"><DateTile date={r.date || r.id} /><span className="rv-names"><b>Whole release</b><span className="rv-sub">{plural(ps.length, 'project')} · {plural(cs.length, 'change')}</span></span></span>
            {envs.map(e => {
              if (!b.applied[e]) return <span key={e} className="rv-sum">{errors[e] ? <span className="rv-dim" title={errors[e]}>not read</span> : <SkeletonView variant="block" width={78} height={28} />}</span>;
              const x = b.count(cs, e);
              return <span key={e} className="rv-sum"><i className="rv-pb"><u style={{ width: `${x.total ? (100 * x.on) / x.total : 0}%` }} /></i><em>{x.total ? `${x.on} of ${x.total}` : ''}</em>
                {x.ready.length ? <ButtonView size="md" variant={e === b.prod ? 'secondary' : 'primary'} color={e === b.prod ? RED : undefined} className={e === b.prod ? 'rv-dep rv-dep--prod' : undefined} accentColor="var(--dm-c-6366f1)" iconLeft={<RocketLaunchIcon size={12} />} label={`Deploy ${x.ready.length}`} disabled={!!lockedWhy} title={lockedWhy ?? `Deploy ${plural(x.ready.length, 'change')} to ${e}`} onClick={() => ask(title(r), e, cs, ['--release', r.id])} />
                  : x.total && x.on === x.total ? <span className="rv-st rv-ok"><CheckIcon size={12} />done</span> : <span className="rv-st">{x.total ? (x.manual.length && !x.waiting ? 'by hand' : 'nothing ready') : x.never ? <><LockIcon size={12} />never</> : 'no changes'}</span>}</span>;
            })}
            {dots(title(r), releaseQuick(r), () => releaseMenu(r), savingKey === `release:${r.id}`)}</div></>)}</section>
        {bar('Find a project or change', pFilter, setPFilter, ([['all', 'All'], ['todo', 'Not finished'], ['done', 'Finished'], ['held', 'Held back'], ['con', 'Conflicts']] as const).map(([k, l]) => [k, l, ps.filter(F[k]).length]))}
        <section className="rv-card">{table(<>
          {head(<>Project{expandBtns(() => setOpenProjects(new Set(shown.map(p => p.id))), () => setOpenProjects(new Set()))}</>,
            <span className="rv-tick"><CheckboxView size="sm" checked={ids.length > 0 && n === ids.length} indeterminate={n > 0 && n < ids.length} disabled={!ids.length} onChange={on => setPickC(on ? new Set(ids) : new Set())} /></span>)}
          {shown.length ? <Paged items={shown} id={`${r.id}|${pFilter}|${q}`}>{p => projectRow(p, { tick: true })}</Paged> : <div className="rv-empty">{ps.length ? 'Nothing matches.' : 'No projects in this release yet.'}</div>}
        </>, true)}</section>
      </>
    );
  };

  /* ── everything that never ships: releases, projects and single changes ── */
  const testView = () => {
    const rs = groupReleases(testReleases.filter(hitR), today, order, testEnv).flatMap(g => g.releases), ps = testProjects.filter(p => !q || hitP(p)), cs = testChanges.filter(c => !q || `${c.id} ${c.project}`.toLowerCase().includes(q));
    const n = rs.filter(r => pickR.has(r.id)).length;
    const part = (key: string, label: string, count: string, body: ReactNode) => {
      const open = q ? true : openGroups[key] ?? true;
      return <div key={key}><button type="button" className="rv-grp" aria-expanded={open} onClick={() => setOpenGroups(s => ({ ...s, [key]: !open }))}><span><span className={`rv-chev${open ? ' is-open' : ''}`}><ChevronRightIcon size={13} /></span>{label}<ChipView size="xs" label={count} color={SKY} /></span></button>{open && body}</div>;
    };
    const setAll = (on: boolean) => setOpenGroups(s => ({ ...s, 'test-r': on, 'test-p': on, 'test-c': on }));
    return (
      <>
        <div className="rv-bar">
          <span className="rv-find"><TextInputView size="md" width="fullWidth" value={query} placeholder="Find a test only release, project or change" iconLeft={<SearchIcon size={13} />} onChange={e => setQuery(e.target.value)} /></span>
          <span className="rv-sub">Stops at {testEnv}. Deploys to {last} always skip it.</span><span className="rv-gap" />
          <ButtonView size="md" variant="secondary" iconLeft={<PlusIcon size={13} />} label="New test only release" disabled={!!lockedWhy} title={lockedWhy} onClick={act.newTestRelease} />
        </div>
        {doneNote(testReleases)}
        <section className="rv-card">{table(<>
          {head(<>Test only{expandBtns(() => { setAll(true); setOpenReleases(new Set(rs.map(r => r.id))); }, () => { setAll(false); setOpenReleases(new Set()); setOpenProjects(new Set()); })}</>,
            <span className="rv-tick"><CheckboxView size="sm" checked={rs.length > 0 && n === rs.length} indeterminate={n > 0 && n < rs.length} disabled={!rs.length} onChange={on => setPickR(on ? new Set(rs.map(r => r.id)) : new Set())} /></span>)}
          {rs.length > 0 && part('test-r', 'Releases', plural(rs.length, 'release'), <Paged items={rs} id={`tr|${q}`}>{releaseRow}</Paged>)}
          {ps.length > 0 && part('test-p', 'Projects in other releases', plural(ps.length, 'project'), <Paged items={ps} id={`tp|${q}`}>{p => projectRow(p, { showRelease: true, gap: true })}</Paged>)}
          {cs.length > 0 && part('test-c', 'Single changes', plural(cs.length, 'change'), <Paged items={cs} id={`tc|${q}`}>{c => changeRow(rows.get(c.id)!, { flat: true, gap: true })}</Paged>)}
          {!rs.length && !ps.length && !cs.length && (q ? nothing : <div className="rv-empty">Nothing is test only yet. Create a test only release here, or pick Test only in the menu of a release, project or change.</div>)}
        </>, true)}</section>
      </>
    );
  };

  /* ── every project / every change ── */
  const projectsView = () => {
    const eff = (p: Project) => limitOfProject(p), going = activeProjects.filter(p => p.status !== 'dropped');
    const F: Record<string, Project[]> = {
      active: activeProjects, test: going.filter(p => eff(p) === 'Test only'), early: going.filter(p => eff(p) && eff(p) !== 'Test only'),
      none: activeProjects.filter(p => p.status === 'dropped'), loose, arch: b.catalog.projects.filter(p => b.releaseOf(p)?.archived),
    };
    const k = F[filter] ? filter : 'active', shown = F[k].filter(p => !q || hitP(p));
    return (
      <>
        {bar('Find a project or change', k, setFilter, [['active', 'Active', F.active.length], ['test', 'Test only', F.test.length], ...(F.early.length ? [['early', 'Stops early', F.early.length] as [string, string, number]] : []), ['none', 'Not going', F.none.length], ...(loose.length ? [['loose', 'No release', loose.length] as [string, string, number]] : []), ['arch', 'Archived', F.arch.length]])}
        <section className="rv-card">{table(<>{head(<>Project{expandBtns(() => setOpenProjects(new Set(shown.slice(0, 50).map(p => p.id))), () => setOpenProjects(new Set()))}</>)}
          {shown.length ? <Paged items={shown} id={`${k}|${q}`}>{p => projectRow(p, { showRelease: true })}</Paged> : nothing}</>)}</section>
      </>
    );
  };
  const changesView = () => {
    const F: Record<string, BoardChange[]> = {
      active: activeChanges, todo: b.loaded ? activeChanges.filter(c => b.unfinished([c])) : [], test: activeChanges.filter(c => !b.notGoing(c) && limitOfChange(c) === 'Test only'),
      none: activeChanges.filter(c => b.notGoing(c)), loose: noProject,
    };
    const k = F[filter] ? filter : 'active', shown = F[k].filter(c => !q || `${c.id} ${c.project} ${rows.get(c.id)?.requested_by ?? ''}`.toLowerCase().includes(q));
    return (
      <>
        {bar('Find a change, project or requester', k, setFilter, [['active', 'All', F.active.length], ...(b.loaded ? [['todo', 'Not finished', F.todo.length] as [string, string, number]] : []), ['test', 'Test only', F.test.length], ['none', 'Not going', F.none.length], ...(noProject.length ? [['loose', 'No project', noProject.length] as [string, string, number]] : [])])}
        <section className="rv-card">{table(<>{head('Change')}{shown.length ? <Paged items={[...shown].reverse()} id={`${k}|${q}`}>{c => changeRow(rows.get(c.id)!, { flat: true })}</Paged> : activeChanges.length ? nothing : <div className="rv-empty">No change folders yet.</div>}</>)}</section>
      </>
    );
  };

  /* ── what is ticked ── */
  const selBar = () => {
    if ((view === 'releases' || view === 'test') && !cur && pickedR.length) {
      const act0 = pickedR.filter(id => !b.release.get(id)?.archived), arch0 = pickedR.filter(id => b.release.get(id)?.archived);
      return <SelBar at={hudAt} onMove={setHudAt}><b>{plural(pickedR.length, 'release')} ticked</b><span className="rv-dim">{plural(pickedR.reduce((n, id) => n + b.projectsOf(id).length, 0), 'project')}</span><span className="rv-gap" />
        {act0.length > 0 && <ButtonView size="md" variant="secondary" iconLeft={<ArchiveIcon size={13} />} label={`Archive ${act0.length}`} disabled={!!lockedWhy} onClick={() => { act.archive(act0, true); setPickR(new Set()); }} />}
        {arch0.length > 0 && <ButtonView size="md" variant="secondary" iconLeft={<UndoIcon size={13} />} label={`Back to active ${arch0.length}`} disabled={!!lockedWhy} onClick={() => { act.archive(arch0, false); setPickR(new Set()); }} />}
        <ButtonView size="md" variant="secondary" color={RED} iconLeft={<TrashIcon size={13} />} label={`Delete ${canDelete.length}`} disabled={!!lockedWhy || !canDelete.length} title={canDelete.length < pickedR.length ? 'Deployed releases are left out: they cannot be deleted' : undefined} onClick={() => act.deleteReleases(canDelete)} />
        <ButtonView size="md" variant="ghost" label="Clear" onClick={() => setPickR(new Set())} /></SelBar>;
    }
    if (!cur || !pickedC.length) return null;
    const cs = pickedC.map(id => b.change.get(id)!), ps = [...new Set(cs.map(c => c.project))];
    const can = order.filter(e => b.applied[e] && b.count(cs, e).ready.length);
    return <SelBar at={hudAt} onMove={setHudAt}><b>{plural(cs.length, 'change')} ticked</b><span className="rv-dim">in {plural(ps.length, 'project')}</span><span className="rv-gap" />
      {can.map(e => <ButtonView key={e} size="md" variant={e === b.prod ? 'secondary' : 'primary'} accentColor="var(--dm-c-6366f1)" color={e === b.prod ? RED : undefined} iconLeft={<RocketLaunchIcon size={12} />} label={`${b.count(cs, e).ready.length} to ${e}`} disabled={!!lockedWhy} onClick={() => ask(plural(cs.length, 'ticked change'), e, cs)} />)}
      {!can.length && <span className="rv-dim">Nothing here is ready to deploy</span>}
      <ButtonView size="md" variant="secondary" iconLeft={<CalendarIcon size={13} />} label={ps.length > 1 ? `Move ${ps.length} projects` : 'Move project'} disabled={!!lockedWhy || ps.some(x => !!b.noEdit(b.changesOf(x)))} title={ps.some(x => !!b.noEdit(b.changesOf(x))) ? 'A project that is fully deployed stays in its release' : undefined} onClick={e => setPicker({ el: e.currentTarget as HTMLElement, title: `Move ${plural(ps.length, 'project')} to`, loose: true, pick: to => { act.moveProjects(ps, to); setPickC(new Set()); } })} />
      <ButtonView size="md" variant="ghost" label="Clear" onClick={() => setPickC(new Set())} /></SelBar>;
  };

  const tabs: [View, ReactNode, string, number | null][] = [
    ['releases', <CalendarIcon key="r" size={14} />, 'Releases', active.length], ['projects', <PackageDependencyIcon key="p" size={14} />, 'Projects', activeProjects.length],
    ['changes', <DatabaseTableIcon key="c" size={14} />, 'Changes', activeChanges.length],
    ...(order.length > 1 ? [['test', <TestTubeIcon key="t" size={14} />, 'Test only', testReleases.length + testProjects.length + testChanges.length] as [View, ReactNode, string, number]] : []), ['conflicts', <MergeIcon key="x" size={14} />, 'Conflicts', conflictCount],
    ['runs', <HistoryClockIcon key="h" size={14} />, 'Deployments', null],
  ];
  const r = cur ? b.release.get(cur) : undefined;
  return (
    <div className="rv">
      <div className="rv-tabs" role="tablist">{tabs.map(([k, icon, label, n]) => (
        <button key={k} type="button" role="tab" aria-selected={view === k} className={view === k ? 'is-on' : ''} onClick={() => tab(k)}>{icon}{label}{n !== null && <span className={`rv-n${k === 'conflicts' && n ? ' rv-n--bad' : ''}`}>{n}</span>}</button>))}</div>
      <div className="rv-main" key={cur ?? view} style={{ display: view === 'conflicts' ? 'none' : undefined }}>
        {view === 'releases' || view === 'test' ? (r ? releaseView(r) : view === 'test' ? testView() : listView()) : view === 'projects' ? projectsView() : view === 'changes' ? changesView() : view === 'runs' ? runs : null}
        {selBar()}
      </div>
      {/* always mounted: its count shows on the tab before it is opened */}
      <div className="rv-main" style={{ display: view === 'conflicts' ? undefined : 'none' }}>{conflicts}</div>
      <ContextMenuView open={!!menu} anchorEl={menu?.el ?? null} items={menu?.items ?? []} onClose={() => setMenu(null)} width="lg" align="right" />
      <PopoverView open={!!envMenu} anchorEl={envMenu} onClose={() => setEnvMenu(null)} size="md">
        <div className="rv-envs"><b>Columns to show</b>{order.map(e => <CheckboxView key={e} size="md" label={e} checked={!hidden.includes(e)} disabled={!hidden.includes(e) && envs.length === 1} onChange={on => setHidden(h => (on ? h.filter(x => x !== e) : [...h, e]))} />)}</div>
      </PopoverView>
      {picker && <ReleasePicker {...picker} board={b} today={today} title={title} heading={picker.title} onClose={() => setPicker(null)} />}
    </div>
  );
}

type HudAt = { x: number; y: number } | null;
/** What to do with the ticked rows: as wide as the table under it. Dragged by its handle it floats where you leave it. */
function SelBar({ at, onMove, children }: { at: HudAt; onMove: (at: HudAt) => void; children: ReactNode }) {
  const bar = useRef<HTMLDivElement>(null);
  const from = useRef<{ dx: number; dy: number; x: number; y: number; moved: boolean } | null>(null);
  const down = (e: PointerEvent<HTMLSpanElement>) => {
    if (e.button) return;
    const me = bar.current!.getBoundingClientRect();
    from.current = { dx: e.clientX - me.left, dy: e.clientY - me.top, x: e.clientX, y: e.clientY, moved: !!at };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
  };
  const move = (e: PointerEvent<HTMLSpanElement>) => {
    const f = from.current, box = bar.current?.closest('.rv')?.getBoundingClientRect();
    if (!f || !box || (!f.moved && Math.hypot(e.clientX - f.x, e.clientY - f.y) < 5)) return;
    f.moved = true;
    const me = bar.current!.getBoundingClientRect(), keep = (v: number, most: number) => Math.round(Math.max(8, Math.min(v, most)));
    // the first move still measures the full width: the right edge counts once it floats
    onMove({ x: keep(e.clientX - f.dx - box.left, box.width - (at ? me.width : 80) - 8), y: keep(e.clientY - f.dy - box.top, box.height - me.height - 8) });
  };
  const up = () => { from.current = null; };
  return (
    <div ref={bar} className={`rv-sel${at ? ' rv-sel--free' : ''}`} data-testid="rv-sel" style={at ? { left: `min(${at.x}px, calc(100% - 120px))`, top: `min(${at.y}px, calc(100% - 54px))` } : undefined}>
      <span className="rv-grip" title={at ? 'Drag to move; double-click to put it back under the table' : 'Drag to move'} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onDoubleClick={() => onMove(null)}>
        <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">{[3, 8, 13].flatMap(y => [2.5, 7.5].map(x => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.3" />))}</svg>
      </span>
      {children}
      {at && <IconButtonView size="md" variant="ghost" icon={<CollapseAllIcon size={13} />} title="Put it back under the table" aria-label="Put it back under the table" onClick={() => onMove(null)} />}
    </div>
  );
}

function EditIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
    </svg>
  );
}

const TYPE: Record<string, string> = { new: 'New', bugfix: 'Bug fix', cr: 'CR', hotfix: 'Hotfix', other: 'Other' };

/** A list 15 at a time, with the page footer when there are more */
function Paged<T>({ items, id, children }: { items: T[]; id: string; children: (item: T) => ReactNode }) {
  const { rows, pager } = usePager(items, id, PAGE, PAGE);
  return <>{rows.map(children)}{pager}</>;
}

/** Find a release by name or date, and pick it */
function ReleasePicker({ el, heading, loose, archived, pick, board, title, today, onClose }: {
  el: HTMLElement; heading?: string; loose?: boolean; archived?: boolean; pick: (id: string) => void; board: Board; title: (r: Release) => string; today: string; onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { const t = setTimeout(() => box.current?.querySelector('input')?.focus({ preventScroll: true }), 30); return () => clearTimeout(t); }, []);
  const day = (r: Release) => r.date || r.id;
  const list = board.catalog.releases.filter(r => (archived || !r.archived) && `${r.id} ${title(r)} ${dayTitle(day(r), today)}`.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || (a.archived ? day(b).localeCompare(day(a)) : day(a).localeCompare(day(b))));
  return (
    <PopoverView open anchorEl={el} onClose={onClose} size="md">
      <div className="rv-pick" ref={box}>
        {heading && <b>{heading}</b>}
        <TextInputView size="md" width="fullWidth" value={q} placeholder="Find a release" iconLeft={<SearchIcon size={13} />} onChange={e => setQ(e.target.value)} />
        <div className="rv-pick-list">
          {list.slice(0, 60).map(r => <button key={r.id} type="button" onClick={() => { pick(r.id); onClose(); }}>{r.archived ? <ArchiveIcon size={13} /> : r.environments?.length ? <TestTubeIcon size={13} /> : <CalendarIcon size={13} />}<b>{title(r)}</b><small>{[r.name ? day(r) : '', plural(board.projectsOf(r.id).length, 'project'), r.archived ? 'archived' : ''].filter(Boolean).join(' · ')}</small></button>)}
          {loose && !q && <button type="button" onClick={() => { pick(''); onClose(); }}><LayersIcon size={13} /><b>No release</b><small>Release deploys skip it</small></button>}
          {!list.length && <div className="rv-empty">No release matches.</div>}
        </div>
      </div>
    </PopoverView>
  );
}

/* Calendar-style tile: month over day */
export function DateTile({ date }: { date: string }) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const month = m ? new Date(Number(m[1]), Number(m[2]) - 1, 1).toLocaleString('en', { month: 'short' }) : '';
  return <span className="rl-date">{m ? <><span className="rl-date-month">{month}</span><span className="rl-date-day">{Number(m[3])}</span></> : <CalendarIcon size={16} />}</span>;
}
