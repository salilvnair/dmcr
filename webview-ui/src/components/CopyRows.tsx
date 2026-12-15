import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowRightIcon, ButtonView, CheckboxView, CheckCircleIcon, CodeBlockView, DiffIcon, InfoCircleIcon, LoaderView, ModalView, ReleaseIcon, RocketLaunchIcon,
  SaveIcon, SelectInputView, ShieldCheckIcon, UndoIcon, WarningTriangleIcon,
} from '@salilvnair/dui';
import { postMsg } from '../vscode';
import { invalidateRunnerReads } from '../services/runnerReads';
import { useReleaseFields } from './ReleaseFields';
import { openTab } from './UncommittedBanner';
import { usePager } from './BigList';
import { TablePicker } from './CurrentTables';
import { PageLoader } from './PageLoader';
import './CopyRows.css';

/* Shapes of the extension's answer (src/panel/main/handlers/copy-rows-handlers.ts) */
type Row = Record<string, string | null>;
type Changed = { key: Row; source: Row; target: Row; columns: string[] };
export type CopyResult = {
  table: string; source: string; target: string; prod: string; path: string[]; keyColumns: string[]; columns: string[]; countedKey?: string; leftOut: string[];
  sourceRows: number; targetRows: number; same: number; missing: number; differ: number; extra: number; added: Row[]; changed: Changed[]; complete: boolean;
  check: { status: 'passed' | 'failed' | 'skipped'; message: string; error?: string } | null;
};
type Saved = { id: string; on: string[] };

const n = (x: number, w: string) => `${x.toLocaleString('en-US')} ${w}${x === 1 ? '' : 's'}`;
const list = (a: string[]) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
let seq = 0;
const newId = () => `cr-${Date.now()}-${++seq}`;

/** One question to the extension and its answer, matched by requestId */
function ask<T>(type: string, payload: Record<string, unknown>, answer: string, onProgress?: (text: string) => void): Promise<T> {
  const requestId = newId();
  return new Promise(resolve => {
    const quiet = setTimeout(() => { window.removeEventListener('message', h); resolve({ error: 'DMCR did not answer. It was probably updated while it was running: restart it and try again.' } as T); }, type === 'copyRowsSave' ? 180_000 : 30_000);
    const h = (e: MessageEvent) => {
      const p = e.data?.payload;
      if (p?.requestId !== requestId) return;
      if (type !== 'copyRowsSave') clearTimeout(quiet);
      if (e.data.type === 'copyRowsProgress') { onProgress?.(String(p.text ?? '')); return; }
      if (e.data.type !== answer) return;
      clearTimeout(quiet); window.removeEventListener('message', h); resolve(p as T);
    };
    window.addEventListener('message', h);
    postMsg({ type, payload: { ...payload, requestId } });
  });
}
type RunResult = { exitCode: number | null; data: { status?: string; message?: string; changes?: { change_id: string; status: string; error?: string; reason?: string }[]; problems?: string[] } };
/** A runner command for this card only; its history still goes to git like any deploy */
function runner(args: string[]): Promise<RunResult> {
  const captureId = newId();
  invalidateRunnerReads();
  return new Promise(resolve => {
    const h = (e: MessageEvent) => {
      if (e.data?.type !== 'dmcrCaptureResult' || e.data.payload?.captureId !== captureId) return;
      window.removeEventListener('message', h); invalidateRunnerReads(); resolve(e.data.payload as RunResult);
    };
    window.addEventListener('message', h);
    postMsg({ type: 'runDmcr', payload: { args: [...args, '--json'], captureId } });
  });
}
const whyNot = (r: RunResult, id: string) => {
  const c = r.data?.changes?.find(x => x.change_id === id);
  return String(c?.error ?? c?.reason ?? r.data?.message ?? r.data?.problems?.join('; ') ?? `exit ${r.exitCode}`).replace(/\x1b\[[0-9;]*[mA-Za-z]/g, '').split('\n').filter(l => l.trim()).slice(0, 4).join('\n');
};

const memory = {
  get(id?: string): Saved | null { try { return id ? JSON.parse(localStorage.getItem(`dmcr.copyrows.${id}`) ?? 'null') : null; } catch { return null; } },
  set(id: string | undefined, s: Saved) { try { if (id) localStorage.setItem(`dmcr.copyrows.${id}`, JSON.stringify(s)); } catch { /* no storage */ } },
};

/** What was compared, checked, saved and deployed, in one card: no trip to another tab. */
export function CopyRowsCard({ result: r, cardId, conditions, onAgain }: { result: CopyResult; cardId?: string; /** the question also picked rows: say that all were compared */ conditions?: boolean; onAgain?: () => void }) {
  const [off, setOff] = useState<Set<number>>(new Set());
  const [withChanged, setWithChanged] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(() => memory.get(cardId));
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [confirm, setConfirm] = useState<'deploy' | 'rollback' | ''>('');
  const [sql, setSql] = useState('');
  const { fields, releaseMeta, dbaName, remember } = useReleaseFields();
  const added = useMemo(() => r.added.filter((_, i) => !off.has(i)), [r.added, off]);
  const changed = withChanged ? r.changed : [];
  const spec = useMemo(() => ({ table: r.table, source: r.source, target: r.target, columns: r.columns, keyColumns: r.keyColumns, countedKey: r.countedKey, added, changed }), [r, added, withChanged]); // eslint-disable-line react-hooks/exhaustive-deps
  const count = added.length + changed.length, done = !!saved && r.path.every(e => saved.on.includes(e));
  const next = saved ? r.path.filter(e => !saved.on.includes(e)) : r.path;
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => { if (count) void ask<{ sql: string }>('copyRowsSql', spec, 'copyRowsSql').then(x => { if (live) setSql(x.sql); }); else setSql(''); }, 150);
    return () => { live = false; clearTimeout(t); };
  }, [spec, count]);
  const keep = (s: Saved | null) => { setSaved(s); if (s) memory.set(cardId, s); };
  // a failed check is never deployed from here
  const failed = r.check?.status === 'failed' ? `The check on ${r.source} failed` : '';
  const missing = !releaseMeta.project ? 'Pick a project' : !releaseMeta.requestedBy ? 'Say who asked for it' : dbaName === '' ? 'Set your DBA name first (Settings > DMCR Config)' : !count ? 'Tick at least one row' : '';

  const save = useCallback(async (): Promise<Saved | null> => {
    setError(''); setBusy('Saving and committing');
    const x = await ask<{ id?: string; error?: string; commit?: string; notRecorded?: string }>('copyRowsSave', { ...spec, path: r.path, project: releaseMeta.project, requestedBy: releaseMeta.requestedBy }, 'copyRowsSaved');
    setBusy('');
    if (!x.id) { setError(x.error ?? 'Not saved'); return null; }
    remember();
    invalidateRunnerReads();
    const s = { id: x.id, on: [] };
    keep(s);
    setNote(x.notRecorded ? `Saved as ${x.id}, but it could not be recorded on ${r.source}: ${x.notRecorded}` : '');
    if (x.notRecorded) { setError(`It cannot be deployed yet: ${r.source} has the rows, but the change is not recorded there.`); return null; }
    return s;
  }, [spec, r, releaseMeta, remember]); // eslint-disable-line react-hooks/exhaustive-deps
  const deploy = async () => {
    setConfirm('');
    let s = saved ?? await save();
    if (!s) return;
    for (const env of r.path) {
      if (s.on.includes(env)) continue;
      setError(''); setBusy(`Deploying to ${env}`);
      const x = await runner(['deploy', '--only', s.id, '--env', env]);
      const ok = x.exitCode === 0 && (x.data?.changes?.some(c => c.change_id === s!.id && c.status === 'success') || /nothing to deploy/i.test(x.data?.message ?? ''));
      if (!ok) { setBusy(''); setError(`Not deployed to ${env}: ${whyNot(x, s.id)}`); return; }
      s = { ...s, on: [...s.on, env] };
      keep(s);
    }
    setBusy('');
  };
  const rollback = async () => {
    setConfirm(''); setError('');
    if (!saved) return;
    let s = saved;
    for (const env of [...r.path].reverse()) {
      if (!s.on.includes(env)) continue;
      setBusy(`Rolling back on ${env}`);
      const x = await runner(['revert', s.id, '--env', env]);
      if (x.exitCode !== 0) { setBusy(''); setError(`Not rolled back on ${env}: ${whyNot(x, s.id)}`); return; }
      s = { ...s, on: s.on.filter(e => e !== env) };
      keep(s);
    }
    setBusy('');
  };

  const step = (state: 'done' | 'now' | 'later' | 'bad', icon: ReactNode, title: string, text: string) => <div className={`cr-step cr-step--${state}`}>{state === 'done' ? <CheckCircleIcon size={15} /> : icon}<span><b>{title}</b>{text}</span></div>;
  const nothing = !r.missing && !r.differ;
  if (nothing) return (
    <div className="cr"><div className="cr-body"><div className="cr-note cr-note--ok"><CheckCircleIcon size={15} /><span><b>Nothing to copy.</b> {r.target} already has every {r.table} row {r.source} has ({n(r.sourceRows, 'row')}){r.extra ? `, and ${n(r.extra, 'row')} of its own` : ''}.</span></div>
      {onAgain && <div className="cr-foot"><ButtonView variant="secondary" label="Compare another table" onClick={onAgain} /></div>}</div></div>
  );
  return (
    <div className="cr" data-testid="copy-rows">
      <div className="cr-steps">
        {step('done', null, 'Compared', `${r.source} has ${r.sourceRows.toLocaleString('en-US')}, ${r.target} has ${r.targetRows.toLocaleString('en-US')}`)}
        {step(r.check?.status === 'passed' ? 'done' : r.check?.status === 'failed' ? 'bad' : 'later', r.check?.status === 'failed' ? <WarningTriangleIcon size={15} /> : <ShieldCheckIcon size={15} />, r.check?.status === 'passed' ? `Checked on ${r.source}` : 'Check', r.check?.status === 'passed' ? 'rows out, back in, all undone' : r.check?.status === 'failed' ? 'it failed, see below' : 'not run, see below')}
        {step(saved ? 'done' : 'now', <SaveIcon size={15} />, saved ? 'Saved' : 'Save', saved ? saved.id : 'pick where it goes')}
        {step(done ? 'done' : saved ? 'now' : 'later', <RocketLaunchIcon size={15} />, `${done ? 'Deployed' : 'Deploy'} to ${list(r.path)}`, done ? `${n(count, 'row')} copied` : 'you confirm first')}
      </div>
      <div className="cr-body">
        {r.added.length > 0 && <RowsTable r={r} off={off} done={done} setOff={saved ? undefined : setOff} />}
        {!r.missing && <div className="cr-note"><InfoCircleIcon size={15} /><span>{r.target} has every row. {n(r.differ, 'row')} {r.differ === 1 ? 'has' : 'have'} other values there.</span></div>}
        {conditions && !saved && <div className="cr-note"><InfoCircleIcon size={15} /><span>All {r.table} rows were compared. Untick the ones you don't want.</span></div>}
        {r.differ > 0 && r.complete && !saved && <CheckboxView size="md" checked={withChanged} onChange={setWithChanged} label={`Also update ${n(r.differ, 'row')} ${r.target} has with other values`} accentColor="var(--dm-c-6366f1)" />}
        {withChanged && <ChangedList r={r} />}
        {r.leftOut.length > 0 && <p className="cr-dim">Matched by {list(r.keyColumns)}. {r.target} gives the new rows their own {list(r.leftOut)}.</p>}
        {r.extra > 0 && <p className="cr-dim">{n(r.extra, 'row')} only {r.target} has {r.extra === 1 ? 'stays' : 'stay'} as {r.extra === 1 ? 'it is' : 'they are'}.</p>}
        {!r.complete && <div className="cr-note cr-note--warn"><WarningTriangleIcon size={15} /><span><b>Too many rows for one change.</b> {n(r.missing + r.differ, 'row')} differ; a change holds 1,000 at most. Load them with a script, or compare them in Diff.</span></div>}
        {r.check && r.check.status !== 'passed' && <div className={`cr-note cr-note--${r.check.status === 'failed' ? 'bad' : 'info'}`}>{r.check.status === 'failed' ? <WarningTriangleIcon size={15} /> : <InfoCircleIcon size={15} />}<span>{r.check.message}{r.check.error && <code>{r.check.error.split('\n').slice(0, 4).join('\n')}</code>}</span></div>}
        {sql && <details className="cr-sql"><summary>deploy.sql</summary><CodeBlockView code={sql.trim()} language="sql" maxHeight="280px" style={{ minWidth: 0 }} /></details>}
        {!saved && r.complete && fields}
        {note && <div className="cr-note cr-note--warn"><WarningTriangleIcon size={15} /><span>{note}</span></div>}
        {error && <div className="cr-note cr-note--bad"><WarningTriangleIcon size={15} /><span>{error}</span></div>}
        {saved && !done && !busy && !error && <div className="cr-note cr-note--info"><InfoCircleIcon size={15} /><span>Saved as <b className="cr-mono">{saved.id}</b> and committed.{r.source !== r.prod ? ` ${r.source} has these rows already, so it is recorded there and does not run again.` : ''}</span></div>}
        {done && <div className="cr-note cr-note--ok"><CheckCircleIcon size={15} /><span><b>Done.</b> {n(count, 'row')} copied to {list(r.path)} and verified.</span></div>}
        <div className="cr-foot">
          {busy ? <span className="cr-busy"><LoaderView variant="spinner" size="sm" />{busy}…</span> : <>
            {onAgain && <ButtonView variant="ghost" label="Compare another table" onClick={onAgain} />}
            {saved && <ButtonView variant="ghost" iconLeft={<ReleaseIcon size={13} />} label="Show in Releases" onClick={() => openTab('releases')} />}
            <span style={{ flex: 1 }} />
            {saved && saved.on.length > 0 && <ButtonView variant="secondary" color="var(--dm-c-f87171)" iconLeft={<UndoIcon size={13} />} label={`Roll back on ${list(saved.on)}`} onClick={() => setConfirm('rollback')} />}
            {!saved && r.complete && <ButtonView variant="secondary" iconLeft={<SaveIcon size={13} />} label="Save only" disabled={!!missing} title={missing || undefined} onClick={() => void save()} />}
            {!done && r.complete && <ButtonView variant={r.path.includes(r.prod) ? 'danger' : 'primary'} accentColor="var(--dm-c-6366f1)" iconLeft={<RocketLaunchIcon size={13} />} label={`${saved ? 'Deploy' : 'Save and deploy'} to ${list(next)}`} disabled={!!failed || (!saved && !!missing)} title={failed || (!saved && missing) || undefined} onClick={() => setConfirm('deploy')} />}
          </>}
        </div>
        {!busy && !saved && r.complete && missing && <p className="cr-dim cr-right">{missing} to go on.</p>}
      </div>

      {confirm && (
        <ModalView open size="md" onClose={() => setConfirm('')} headerIcon={confirm === 'deploy' ? <RocketLaunchIcon size={16} /> : <UndoIcon size={16} />}
          title={confirm === 'deploy' ? `Deploy 1 change to ${list(next)}` : `Roll back on ${list(saved?.on ?? [])}`}
          subtitle={confirm === 'deploy' ? (saved ? 'Already saved. Nothing has run yet.' : 'Saves it first, then deploys. Nothing has run yet.') : 'The copied rows are taken out again, and changed values put back.'}
          footerRight={<>
            <ButtonView variant="ghost" label="Cancel" onClick={() => setConfirm('')} />
            <ButtonView variant={confirm === 'rollback' || r.path.includes(r.prod) ? 'danger' : 'primary'} iconLeft={confirm === 'deploy' ? <RocketLaunchIcon size={13} /> : <UndoIcon size={13} />} label={confirm === 'deploy' ? `Deploy to ${list(next)}` : 'Roll back'} onClick={() => void (confirm === 'deploy' ? deploy() : rollback())} />
          </>}>
          <div className="cr-confirm">
            <div className="cr-envs">{(confirm === 'deploy' ? next : [...(saved?.on ?? [])].reverse()).map((e, i) => <div key={e}><span>{i + 1}</span><b>{e}</b><em>{confirm === 'deploy' ? [added.length ? `adds ${n(added.length, 'row')}` : '', changed.length ? `updates ${n(changed.length, 'row')}` : ''].filter(Boolean).join(', ') : 'undone exactly'}</em></div>)}</div>
            {confirm === 'deploy' && sql && <CodeBlockView code={sql.trim()} language="sql" maxHeight="260px" style={{ minWidth: 0 }} />}
            {confirm === 'deploy' && <div className="cr-note cr-note--info"><InfoCircleIcon size={15} /><span>Only this change goes, nothing else that is waiting.{next.length > 1 ? ' One environment after the other; if one fails, it stops there.' : ''}</span></div>}
          </div>
        </ModalView>
      )}
    </div>
  );
}

const cell = (v: string | null | undefined) => (v == null ? <i>NULL</i> : v.length > 80 ? `${v.slice(0, 80)}…` : v);
function RowsTable({ r, off, done, setOff }: { r: CopyResult; off: Set<number>; done: boolean; setOff?: (s: Set<number>) => void }) {
  const items = useMemo(() => r.added.map((row, i) => ({ row, i })), [r.added]);
  const { rows, pager } = usePager(items, r.table, 15, 15);
  const on = r.added.length - off.size;
  return (
    <div>
      <b className="cr-title">{n(r.missing, 'row')} {done ? (r.missing === 1 ? 'was' : 'were') : r.missing === 1 ? 'is' : 'are'} missing on {r.target}{off.size ? `, ${on} ticked` : ''}</b>
      <div className="cr-table"><table><thead><tr>{setOff && <th><CheckboxView size="sm" checked={off.size === 0} indeterminate={off.size > 0 && on > 0} onChange={v => setOff(v ? new Set() : new Set(items.map(x => x.i)))} /></th>}{r.columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{rows.map(({ row, i }) => <tr key={i} className={off.has(i) ? 'is-off' : ''}>{setOff && <td><CheckboxView size="sm" checked={!off.has(i)} onChange={v => { const s = new Set(off); if (v) s.delete(i); else s.add(i); setOff(s); }} /></td>}{r.columns.map(c => <td key={c} title={row[c] ?? undefined}>{cell(row[c])}</td>)}</tr>)}</tbody></table></div>
      {pager}
    </div>
  );
}
function ChangedList({ r }: { r: CopyResult }) {
  const { rows, pager } = usePager(r.changed, `${r.table}-c`, 15, 15);
  return <div><div className="cr-table"><table><thead><tr>{r.keyColumns.map(k => <th key={k}>{k}</th>)}<th>On {r.target} now</th><th>From {r.source}</th></tr></thead>
    <tbody>{rows.map((c, i) => <tr key={i}>{r.keyColumns.map(k => <td key={k}>{cell(c.key[k])}</td>)}<td>{c.columns.map(x => <div key={x}>{x}: {cell(c.target[x])}</div>)}</td><td>{c.columns.map(x => <div key={x}>{x}: <b>{cell(c.source[x])}</b></div>)}</td></tr>)}</tbody></table></div>{pager}</div>;
}

/** DML › Copy rows: pick the table and the two environments */
export function CopyRowsStart() {
  const [envs, setEnvs] = useState<string[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [table, setTable] = useState('');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<CopyResult | null>(null);
  const set = useRef(false);
  useEffect(() => {
    const h = (e: MessageEvent) => {
      if (e.data?.type !== 'releaseData' || !Array.isArray(e.data.payload?.envs)) return;
      const all = e.data.payload.envs as string[], prod = String(e.data.payload.prodEnv ?? '');
      setEnvs(all);
      if (set.current) return;
      set.current = true;
      const rest = all.filter(x => x !== prod), src = rest.find(x => /test|(^|[_-])(st|sit|qa)$/i.test(x)) ?? rest[rest.length - 1] ?? all[0] ?? '';
      setFrom(src); setTo(prod || all.find(x => x !== src) || '');
    };
    window.addEventListener('message', h);
    postMsg({ type: 'getReleaseData' });
    return () => window.removeEventListener('message', h);
  }, []);
  const go = async () => {
    setError(''); setProgress('Starting');
    const x = await ask<{ result?: CopyResult; error?: string }>('copyRowsCompare', { table: table.trim(), source: from, target: to }, 'copyRowsResult', setProgress);
    setProgress('');
    if (x.result) setResult(x.result); else setError(x.error ?? 'Could not compare');
  };
  if (progress) return <PageLoader icon={<DiffIcon size={42} />} title={`Comparing ${table}`} sub={progress} />;
  if (result) return <CopyRowsCard key={`${result.table}-${result.source}-${result.target}`} result={result} onAgain={() => setResult(null)} />;
  const opts = envs.map(e => ({ value: e, label: e }));
  return (
    <div className="cr"><div className="cr-body">
      {envs.length === 1 && <div className="cr-note cr-note--info"><InfoCircleIcon size={15} /><span>Copying needs two environments. Add another one in Settings, DMCR Config.</span></div>}
      <div className="cr-from"><label><span>From</span><SelectInputView size="md" width="100%" value={from} onChange={setFrom} options={opts} /></label><ArrowRightIcon size={16} /><label><span>To</span><SelectInputView size="md" width="100%" value={to} onChange={setTo} options={opts} /></label></div>
      <div><b className="cr-title">Table</b><TablePicker value={table} onChange={setTable} /></div>
      {error && <div className="cr-note cr-note--bad"><WarningTriangleIcon size={15} /><span>{error}</span></div>}
      <div className="cr-foot"><span className="cr-dim">DMCR compares both databases and shows the rows {to || 'the target'} does not have. {to || 'The target'} is only read until you deploy.</span><span style={{ flex: 1 }} />
        <ButtonView variant="primary" accentColor="var(--dm-c-6366f1)" iconLeft={<DiffIcon size={13} />} label="Find the missing rows" disabled={!table.trim() || !from || !to || from === to} title={from && from === to ? 'Pick two different environments' : undefined} onClick={() => void go()} /></div>
    </div></div>
  );
}

/** The Assistant's answer to "copy the products rows from test to prod" */
function CopyRowsReply({ payload }: { payload: unknown }) {
  const p = payload as { cardId?: string; result?: CopyResult; conditions?: boolean; error?: string; table?: string; source?: string; target?: string };
  if (p?.result) return <CopyRowsCard result={p.result} cardId={p.cardId} conditions={p.conditions} />;
  return <div className="cr"><div className="cr-body"><div className="cr-note cr-note--bad"><WarningTriangleIcon size={15} /><span>Could not compare <b className="cr-mono">{p?.table}</b> on {p?.source} and {p?.target}: {p?.error}</span></div></div></div>;
}
export const copyRowsRendererProvider = {
  key: 'DmcrCopyRows',
  priority: 250,
  hideBubble: true,
  match: ({ effectiveType }: { effectiveType: string }) => effectiveType === 'DmcrCopyRows',
  Component: CopyRowsReply,
};
