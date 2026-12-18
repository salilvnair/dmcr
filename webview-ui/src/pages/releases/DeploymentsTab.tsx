import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ButtonView, CheckboxView, ChipView, LoaderView, PopoverView, SegmentedControlView, TextInputView,
  CheckCircleIcon, ChevronRightIcon, ColumnsIcon, MergeIcon, EyeIcon, RefreshIcon, RocketLaunchIcon, SearchIcon, ShieldAlertIcon, UndoIcon, WarningTriangleIcon, SettingsIcon,
} from '@salilvnair/dui';
import { postMsg } from '../../vscode';
import { usePager } from '../../components/BigList';
import { RunLog, pastRun, type LoggedRun } from '../../components/RunLog';
import { invalidateRunnerReads } from '../../services/runnerReads';
import { useDeploymentsPageSize } from '../../services/listPrefs';
import { ChangeIdLabel, PersonChip, ProjectChip, ReleaseChip } from '../runner/views/ChangeIdLabel';
import { dayTitle, localDay, plural } from './board';
import { groupRuns, type Deployment, type RunEvent } from './deployments';
import './DeploymentsTab.css';

type Capture = (args: string[]) => Promise<{ exitCode: number | null; data: unknown }>;

const WHAT: Record<string, { label: string; icon: ReactNode }> = {
  deploy: { label: 'Deploy', icon: <RocketLaunchIcon size={13} /> }, revert: { label: 'Rollback', icon: <UndoIcon size={13} /> },
  manual: { label: 'By hand', icon: <ShieldAlertIcon size={13} /> }, repair: { label: 'Repair', icon: <SettingsIcon size={13} /> }, baseline: { label: 'Baseline', icon: <SettingsIcon size={13} /> },
};
/** What the catalog says about a change today (the registry only keeps its id) */
export type ChangeInfo = { project: string; projectName: string; type: string; release: string; releaseName: string; hotfix: boolean; merge: boolean };
type Info = (id: string) => ChangeInfo | undefined;

const TYPES: Record<string, { label: string; color: string }> = {
  hotfix: { label: 'Hotfix', color: 'var(--dm-c-f87171)' }, merge: { label: 'Merge', color: 'var(--dm-c-4ade80)' }, new: { label: 'New', color: 'var(--dm-c-22c55e)' },
  bugfix: { label: 'Bug fix', color: 'var(--dm-c-f97316)' }, cr: { label: 'CR', color: 'var(--dm-c-818cf8)' }, other: { label: 'Other', color: 'var(--dm-c-94a3b8)' },
};
const isHotfix = (c: ChangeInfo) => c.hotfix || c.type === 'hotfix';
const typeOf = (c: ChangeInfo) => (isHotfix(c) ? 'hotfix' : c.merge ? 'merge' : TYPES[c.type] ? c.type : c.project ? 'other' : '');
const TypeChip = ({ t }: { t: string }) => <ChipView size="xs" color={TYPES[t].color} icon={t === 'hotfix' ? <ShieldAlertIcon size={11} /> : t === 'merge' ? <MergeIcon size={11} /> : undefined} label={TYPES[t].label} />;
const uniq = (a: string[]) => [...new Set(a.filter(Boolean))];

/** Columns you can hide; When, Where and Changes always show */
const COLS = [
  { key: 'what', label: 'What', width: '92px' }, { key: 'changes', label: 'Changes', width: 'minmax(170px, 2.2fr)', fixed: true }, { key: 'release', label: 'Release', width: 'minmax(96px, 1fr)' }, { key: 'project', label: 'Project', width: 'minmax(96px, 1fr)' },
  { key: 'type', label: 'Type', width: 'minmax(84px, 0.7fr)' }, { key: 'by', label: 'By', width: 'minmax(96px, 150px)' }, { key: 'took', label: 'Took', width: '56px' }, { key: 'id', label: 'Id', width: '70px' },
];
const COLS_KEY = 'dmcr.deployments.hiddenCols';
const readHidden = (): string[] => { try { const v = JSON.parse(localStorage.getItem(COLS_KEY) ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

/** The first two of a list and how many more: a deployment can carry many releases and projects */
function Few({ items, names, chip }: { items: string[]; names: string[]; chip: (id: string) => ReactNode }) {
  return <span className="dt-few" title={names.join(', ') || undefined}>{items.slice(0, 2).map(i => <span key={i}>{chip(i)}</span>)}{items.length > 2 && <small>+{items.length - 2}</small>}{!items.length && <span className="dt-dim">—</span>}</span>;
}

const time = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const took = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);

/** Releases › Deployments: everything that ran on every environment, newest first, with what each change did and its log. */
export function DeploymentsTab({ envs, prod, capture, openFiles, info, version }: { info: Info; envs: string[]; prod: string; capture: Capture; openFiles: (ids: string[]) => void; /** changes when something ran: read again */ version: unknown }) {
  const [events, setEvents] = useState<Record<string, RunEvent[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [env, setEnv] = useState('all');
  const [kind, setKind] = useState('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [hidden, setHidden] = useState<string[]>(readHidden);
  const [colMenu, setColMenu] = useState<HTMLElement | null>(null);
  useEffect(() => { try { localStorage.setItem(COLS_KEY, JSON.stringify(hidden)); } catch { /* no storage */ } }, [hidden]);
  const pageSize = useDeploymentsPageSize();
  const key = envs.join('|');
  const load = useCallback(async () => {
    setLoading(true);
    await Promise.all(key.split('|').filter(Boolean).map(async e => {
      const r = await capture(['events', '--env', e]), d = r.data as { events?: RunEvent[]; message?: string } | null;
      const ok = r.exitCode === 0 && Array.isArray(d?.events);
      setEvents(x => ({ ...x, [e]: ok ? d!.events! : [] }));
      setErrors(x => { const n = { ...x }; if (ok) delete n[e]; else n[e] = String(d?.message ?? 'could not be read').split('\n')[0]; return n; });
    }));
    setLoading(false);
  }, [key, capture]);
  useEffect(() => { void load(); }, [load, version]);

  const all = useMemo(() => groupRuns(events), [events]);
  const of = useMemo(() => new Map(all.map(d => {
    const cs = d.changes.map(c => info(c.id)).filter((c): c is ChangeInfo => !!c);
    const pair = (id: 'release' | 'project', name: 'releaseName' | 'projectName') => [...new Map(cs.filter(c => c[id]).map(c => [c[id], c[name]])).entries()];
    const release = pair('release', 'releaseName'), project = pair('project', 'projectName');
    return [d.key, { release: release.map(r => r[1]), project: project.map(p => p[0]), names: project.map(p => p[1]), types: uniq(cs.map(typeOf)), hotfix: cs.some(isHotfix) }];
  })), [all, info]);
  const q = query.trim().toLowerCase();
  const inEnv = all.filter(d => env === 'all' || d.env === env);
  const is: Record<string, (d: Deployment) => boolean> = { all: () => true, deploy: d => d.action === 'deploy', revert: d => d.action === 'revert', hotfix: d => !!of.get(d.key)?.hotfix, failed: d => d.failed > 0 };
  const shown = inEnv.filter(d => is[kind](d) && (!q || `${d.id} ${d.actor} ${d.changes.map(c => c.id).join(' ')} ${[...of.get(d.key)!.release, ...of.get(d.key)!.project, ...of.get(d.key)!.names].join(' ')}`.toLowerCase().includes(q)));
  const { rows, pager } = usePager(shown, `${env}|${kind}|${q}`, undefined, pageSize);
  const cols = COLS.filter(c => c.fixed || !hidden.includes(c.key)), canHide = COLS.filter(c => !c.fixed);
  const grid = { gridTemplateColumns: `18px 104px 84px ${cols.map(c => c.width).join(' ')}` };
  const today = localDay();
  return (
    <div className="dt">
      <div className="rv-bar">
        <span className="rv-find"><TextInputView size="md" width="fullWidth" value={query} placeholder="Find a change, release, project, person or id" iconLeft={<SearchIcon size={13} />} onChange={e => setQuery(e.target.value)} /></span>
        {envs.length > 1 && <SegmentedControlView size="md" variant="rounded" accentColor="var(--bs-accent)" value={env} onChange={setEnv} options={[{ value: 'all', label: 'Everywhere' }, ...envs.map(e => ({ value: e, label: e }))]} />}
        <SegmentedControlView size="md" variant="rounded" accentColor="var(--bs-accent)" value={kind} onChange={setKind} options={([['all', 'All'], ['deploy', 'Deploys'], ['revert', 'Rollbacks'], ['hotfix', 'Hotfixes'], ['failed', 'Failed']] as const).map(([v, l]) => ({ value: v, label: `${l} ${inEnv.filter(is[v]).length}` }))} />
        <span className="rv-gap" />
        <ButtonView size="md" variant="secondary" iconLeft={<ColumnsIcon size={13} />} label={cols.length < COLS.length ? `${cols.length + 2} of ${COLS.length + 2} columns` : `${COLS.length + 2} columns`} title="Pick the columns to show" onClick={e => setColMenu(e.currentTarget as HTMLElement)} />
        <ButtonView size="md" variant="ghost" iconLeft={<RefreshIcon size={13} />} label="Refresh" loading={loading} onClick={() => { invalidateRunnerReads(); void load(); }} />
      </div>
      {Object.entries(errors).map(([e, why]) => <div key={e} className="rl-notice rl-notice--warn"><WarningTriangleIcon size={13} /><span><b>{e}</b> could not be read: {why}</span></div>)}
      {loading && !all.length ? <LoaderView variant="dots" label="Reading what ran" center /> : (
        <div className="dt-list">
          <div className="dt-row dt-head" style={grid}><i /><span>When</span><span>Where</span>{cols.map(c => <span key={c.key} className={c.fixed ? undefined : 'dt-opt'}>{c.label}</span>)}</div>
          {rows.map(d => {
            const is = open.has(d.key), w = WHAT[d.action] ?? { label: d.action, icon: <SettingsIcon size={13} /> }, o = of.get(d.key)!;
            const cell: Record<string, ReactNode> = {
              what: <span className="dt-what">{w.icon}{w.label}</span>,
              changes: <span className={`dt-changes${d.failed ? ' is-bad' : ''}`}>{d.failed ? <WarningTriangleIcon size={14} /> : <CheckCircleIcon size={14} />}<span><b>{d.failed ? (d.ok ? `${d.ok} done, ${d.failed} failed` : 'Failed') : plural(d.ok, 'change')}</b><small title={d.changes.map(c => c.id).join('\n')}>{d.changes.map(c => c.id).join(', ')}</small></span></span>,
              release: <Few items={o.release} names={o.release} chip={i => <ReleaseChip id={i} />} />,
              project: <Few items={o.project} names={o.names} chip={i => <ProjectChip id={i} />} />,
              type: <Few items={o.types} names={o.types.map(t => TYPES[t].label)} chip={t => <TypeChip t={t} />} />,
              by: <span className="dt-by">{d.actor && <PersonChip name={d.actor} />}</span>,
              took: <span className="dt-dim">{d.ms ? took(d.ms) : ''}</span>,
              id: <span className="dt-dim rl-mono" title={d.id || undefined}>{d.id.slice(0, 7)}</span>,
            };
            return (
              <div key={d.key} className={`dt-item${is ? ' is-open' : ''}`}>
                <div className="dt-row dt-click" style={grid} role="button" tabIndex={0} aria-expanded={is} onClick={() => setOpen(s => { const n = new Set(s); if (is) n.delete(d.key); else n.add(d.key); return n; })}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } }}>
                  <span className={`rv-chev${is ? ' is-open' : ''}`}><ChevronRightIcon size={13} /></span>
                  <span className="dt-when"><b>{time(d.at)}</b><small>{dayTitle(localDay(d.at), today)}</small></span>
                  <span><span className={`dt-env${d.env === prod ? ' dt-env--prod' : ''}`}>{d.env}</span></span>
                  {cols.map(c => <span key={c.key} className={c.fixed ? 'dt-cell' : 'dt-cell dt-opt'}>{cell[c.key]}</span>)}
                </div>
                {is && <Detail d={d} openFiles={openFiles} info={info} />}
              </div>
            );
          })}
          {!shown.length && <div className="rv-empty">{all.length ? 'Nothing matches.' : 'Nothing has been deployed yet.'}</div>}
        </div>
      )}
      {pager}
      <PopoverView open={!!colMenu} anchorEl={colMenu} onClose={() => setColMenu(null)} size="md">
        <div className="rv-envs"><b>Columns to show</b>{canHide.map(c => <CheckboxView key={c.key} size="md" label={c.label} checked={!hidden.includes(c.key)} onChange={on => setHidden(h => (on ? h.filter(x => x !== c.key) : [...h, c.key]))} />)}</div>
      </PopoverView>
    </div>
  );
}

function Detail({ d, openFiles, info }: { info: Info; d: Deployment; openFiles: (ids: string[]) => void }) {
  const [log, setLog] = useState<LoggedRun | null | undefined>(d.id ? undefined : null);
  useEffect(() => {
    if (!d.id) return;
    const h = (e: MessageEvent) => {
      const p = e.data?.type === 'runLog' ? e.data.payload as { env: string; id: string; command?: string; log?: string } : null;
      if (p && p.id === d.id && p.env === d.env) setLog(p.log ? pastRun(p.command ?? d.action, p.log, !d.failed) : null);
    };
    window.addEventListener('message', h);
    postMsg({ type: 'runLog', payload: { env: d.env, id: d.id } });
    return () => window.removeEventListener('message', h);
  }, [d]);
  return (
    <div className="dt-detail">
      {d.changes.map((c, i) => ({ c, i, x: info(c.id) })).map(({ c, i, x }) => (
        <div key={`${c.id}${i}`} className={`dt-change${c.ok ? '' : ' is-bad'}`}>
          {c.ok ? <CheckCircleIcon size={14} /> : <WarningTriangleIcon size={14} />}
          <ChangeIdLabel id={c.id} />{x?.release && <ReleaseChip id={x.releaseName} />}{x?.project && <ProjectChip id={x.project} />}{x && typeOf(x) && <TypeChip t={typeOf(x)} />}<span className="dt-dim">{c.ms ? took(c.ms) : ''}</span>
          {!c.ok && <ChipView size="xs" color="var(--dm-c-f87171)" label="rolled back, nothing left" />}
          <span className="rv-gap" /><ButtonView size="sm" variant="ghost" iconLeft={<EyeIcon size={12} />} label="SQL" onClick={() => openFiles([c.id])} />
          {c.message && <pre>{c.message}</pre>}
        </div>
      ))}
      {log ? <RunLog runs={[log]} /> : log === null && <div className="dt-nolog">{d.id ? 'No saved log: it ran on another PC, or before DMCR kept logs.' : 'Done by hand, so there is no log.'}</div>}
    </div>
  );
}
