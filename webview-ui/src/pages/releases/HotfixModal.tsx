import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ModalView, ButtonView, TextInputView, SelectInputView, SegmentedControlView, EditorView, LoaderView,
  ArrowRightIcon, CheckCircleIcon, CodeIcon, EyeIcon, MergeIcon, RefreshIcon, SearchIcon, ShieldAlertIcon, WarningTriangleIcon,
} from '@salilvnair/dui';
import { postMsg } from '../../vscode';
import { MOST_RESULTS, searchNames } from '../../services/searchNames';
import { RunLog, useRunLog } from '../../components/RunLog';
import { ChangeIdLabel } from '../runner/views/ChangeIdLabel';
import type { Catalog } from './board';
import '../../components/SideRail.css';
import './ImportModal.css';
import './HotfixModal.css';

/* From hotfix-handlers.ts */
type Item = { name: string; detail: string; kind: 'routine' | 'view' };
type Change = { changeName: string; deploySql: string; verifySql: string; revertSql: string };
type Checked = { change?: Change; base?: string; danger?: boolean; trial?: { ok: boolean; details: string } | null; meets?: { id: string; project: string; object: string }[]; error?: string };

const NEW = '\u0000new';

/** Releases > New > Hotfix: a fix written on what production runs, tried there and undone, then saved to go there first. */
export function HotfixModal({ envs, prodEnv, promoteFrom, order, catalog, today, dbaName, onClose, onSaved }: {
  envs: string[]; prodEnv: string; promoteFrom: Record<string, string>; order: string[]; catalog: Catalog; today: string; dbaName: string;
  onClose: () => void; onSaved: (id: string, env: string, danger: boolean, note: string) => void;
}) {
  // production by itself; another environment that takes only what ran before it can be picked
  const targets = envs.filter(e => promoteFrom[e]);
  const [env, setEnv] = useState(targets.includes(prodEnv) ? prodEnv : targets[0] ?? prodEnv);
  const before = order.slice(0, Math.max(0, order.indexOf(env)));
  const [mode, setMode] = useState<'object' | 'sql'>('object');
  const [items, setItems] = useState<Item[] | null>(null);
  const [listError, setListError] = useState('');
  const [find, setFind] = useState('');
  const [picked, setPicked] = useState<Item | null>(null);
  const [opening, setOpening] = useState(false);
  const [original, setOriginal] = useState('');
  const [sql, setSql] = useState('');
  const [reason, setReason] = useState('');
  const [requestedBy, setRequestedBy] = useState('');
  const [ticket, setTicket] = useState('');
  const [step, setStep] = useState('');
  const [busy, setBusy] = useState<'' | 'check' | 'save'>('');
  const [error, setError] = useState('');
  const [checked, setChecked] = useState<(Checked & { sql: string }) | null>(null);
  const [tab, setTab] = useState('fix');

  const hotProjects = useMemo(() => catalog.projects.filter(p => p.type === 'hotfix' && p.status !== 'dropped' && !p.environments?.length && !catalog.releases.find(r => r.id === p.release)?.archived), [catalog]);
  const releases = catalog.releases.filter(r => !r.archived && !r.environments?.length);
  const freeId = useMemo(() => { const b = `HOTFIX-${today.slice(5).replace('-', '')}`; let id = b; for (let n = 2; catalog.projects.some(p => p.id.toLowerCase() === id.toLowerCase()); n++) id = `${b}-${n}`; return id; }, [catalog, today]);
  const [project, setProject] = useState(NEW);
  const [release, setRelease] = useState(releases.find(r => (r.date || r.id) === today)?.id ?? NEW);

  // what the runner does on that environment, like the Runner tab shows it
  const log = useRunLog();
  const add = useRef(log); add.current = log;
  const logBox = useRef<HTMLDivElement>(null);
  const req = useRef(0);
  const sent = useRef('');
  const ask = (type: string, payload: Record<string, unknown>) => { const requestId = `hf-${++req.current}`; postMsg({ type, payload: { requestId, env, ...payload } }); return requestId; };
  const waiting = useRef<Record<string, string>>({});
  const cb = useRef(onSaved); cb.current = onSaved;
  const loadList = () => { setItems(null); setListError(''); waiting.current.list = ask('hotfixList', {}); };
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const { type, payload: p } = (e.data ?? {}) as { type?: string; payload?: Record<string, never> };
      const w = waiting.current;
      if (type === 'hotfixList' && p?.requestId === w.list) { setItems(p!.items); setListError(p!.error ?? ''); }
      if (type === 'hotfixOpen' && p?.requestId === w.open) { setOpening(false); if (p!.error) { setError(p!.error); setPicked(null); } else { setOriginal(p!.sql); setSql(p!.sql); } }
      if (type === 'hotfixLog' && p?.requestId === w.check) {
        const l = p as unknown as { start?: string[]; text?: string; ok?: boolean };
        if (l.start) { add.current.start(l.start); requestAnimationFrame(() => logBox.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })); }
        else if (l.text) add.current.add(l.text, l.text); else add.current.end(!!l.ok);
      }
      if (type === 'hotfixStep' && p?.requestId === w.check) setStep(p!.text);
      if (type === 'hotfixChecked' && p?.requestId === w.check) { setBusy(''); setStep(''); if (p!.error) setError(p!.error); else { setChecked({ ...(p as unknown as Checked), sql: sent.current }); } }
      if (type === 'hotfixSaved' && p?.requestId === w.save) { setBusy(''); if (p!.error) setError(p!.error); else cb.current(p!.id, w.env, !!p!.danger, p!.note ?? ''); }
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);
  useEffect(() => { setPicked(null); setSql(''); setOriginal(''); setChecked(null); setFind(''); loadList(); }, [env]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (i: Item) => { setPicked(i); setOpening(true); setError(''); setChecked(null); waiting.current.open = ask('hotfixOpen', { kind: i.kind, name: i.name, detail: i.detail }); };
  const check = () => { setError(''); setChecked(null); setTab('fix'); setBusy('check'); log.reset(); sent.current = sql; waiting.current.check = ask('hotfixCheck', { sql, reason }); };
  const good = checked && checked.sql === sql ? checked : null;
  const save = () => {
    if (!good?.change) return;
    setError(''); setBusy('save'); waiting.current.env = env;
    const p = project !== NEW ? { id: project } : { id: freeId, release: release === NEW ? today : release, releaseName: 'Hotfix', isNew: true };
    waiting.current.save = ask('hotfixSave', { change: good.change, base: good.base, reason: reason.trim(), requestedBy: requestedBy.trim(), ticket: ticket.trim(), project: p });
  };
  const changed = sql.trim() !== '' && sql.trim() !== original.trim();
  const missing = !sql.trim() ? (mode === 'object' ? `Pick the function or view to fix` : 'Write the SQL') : !changed ? 'Make the fix in the editor first' : !reason.trim() ? 'Say why it is urgent' : !requestedBy.trim() ? 'Say who asked for it' : '';
  const canSave = !!good?.change && (good.danger || good.trial?.ok);
  const hits = searchNames(items ?? [], find), shown = find.trim() ? hits.slice(0, MOST_RESULTS) : [];
  const shownSql = tab === 'deploy' ? good?.change?.deploySql : tab === 'verify' ? good?.change?.verifySql : tab === 'revert' ? good?.change?.revertSql : tab === 'was' ? original : undefined;
  const locked = !!busy;

  return (
    <ModalView open size="xxl" height="95vh" maxHeight="95vh" className="im-modal hf-modal" onClose={() => { if (!locked) onClose(); }} headerIcon={<ShieldAlertIcon size={16} />} headerColor="var(--dm-c-ef4444)"
      title={`Hotfix from ${env}`} subtitle={`Written on what ${env} runs now, so nothing unfinished goes with it.`}
      bodyStyle={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, overflow: 'auto' }}
      footerRight={<>
        <ButtonView variant="ghost" label="Cancel" disabled={locked} onClick={onClose} />
        {!canSave ? <ButtonView variant="secondary" className="dm-soft dm-soft--red" iconLeft={<ShieldAlertIcon size={13} />} label={busy === 'check' ? step || 'Checking' : `Check it on ${env}`} loading={busy === 'check'} disabled={locked || opening || !!missing} title={missing || `Runs on ${env} and is undone: nothing stays`} onClick={check} />
          : <ButtonView variant="secondary" className="dm-soft dm-soft--green" iconLeft={<CheckCircleIcon size={13} />} label={good?.danger ? 'Save and get the script' : `Save and go to deploy`} loading={busy === 'save'} disabled={locked || !!missing} title={missing || undefined} onClick={save} />}
      </>}>
      <div className="hf-path">
        <span>Goes to</span>
        {targets.length > 1 ? <SelectInputView size="md" value={env} disabled={locked} onChange={setEnv} options={targets.map(e => ({ value: e, label: e }))} /> : <b className="hf-env hf-env--prod">{env}</b>}
        {before.length > 0 && <><ArrowRightIcon size={13} /><span>then</span>{before.map(e => <b key={e} className="hf-env">{e}</b>)}</>}
        <span className="im-gap" />
        <SegmentedControlView size="md" variant="rounded" value={mode} disabled={locked} onChange={v => { setMode(v as 'object'); setPicked(null); setSql(''); setOriginal(''); setChecked(null); setTab('fix'); }} options={[{ value: 'object', label: 'Function or view' }, { value: 'sql', label: 'Other SQL' }]} />
      </div>

      {mode === 'object' && (picked ? (
        <div className="hf-picked">{picked.kind === 'view' ? <EyeIcon size={14} /> : <CodeIcon size={14} />}<b>{picked.name}</b>{picked.kind === 'routine' && <small>({picked.detail})</small>}<span className="im-gap" />
          <ButtonView variant="ghost" label="Pick another" disabled={locked} onClick={() => { setPicked(null); setSql(''); setOriginal(''); setChecked(null); }} /></div>
      ) : (
        <div className="tbp">
          <label className="tbp-search"><SearchIcon size={14} /><input autoFocus value={find} onChange={e => setFind(e.target.value)} placeholder={items === null ? `Reading ${env}…` : `Type to search ${items.length} on ${env}`} aria-label="Find a function or view" /><span className="tbp-env">{env}</span></label>
          {(listError || find.trim()) && <div className="tbp-list">
            {listError && <div className="tbp-note tbp-note--error">Could not read {env}: {listError} <ButtonView variant="ghost" iconLeft={<RefreshIcon size={12} />} label="Try again" onClick={loadList} /></div>}
            {!listError && items !== null && !shown.length && <div className="tbp-note">Nothing matches.</div>}
            {shown.map(i => <button key={`${i.kind}${i.name}(${i.detail})`} type="button" className="tbp-row" onClick={() => open(i)}>{i.kind === 'view' ? <EyeIcon size={14} /> : <CodeIcon size={14} />}<span className="tbp-name"><b>{i.name}</b>{i.kind === 'routine' && <small>({i.detail})</small>}</span><small>Fix</small></button>)}
            {hits.length > MOST_RESULTS && <div className="tbp-note">{hits.length - MOST_RESULTS} more. Keep typing to narrow it down.</div>}
          </div>}
        </div>
      ))}

      {opening && <div className="im-busy"><LoaderView variant="spinner" size="sm" /> Reading it from {env}</div>}
      {(mode === 'sql' || (picked && !opening)) && <>
        {(original || good) && <SegmentedControlView size="md" variant="rounded" value={tab} onChange={setTab} options={[{ value: 'fix', label: 'Your fix' }, ...(original ? [{ value: 'was', label: `On ${env} now` }] : []), ...(good?.change ? [{ value: 'deploy', label: 'deploy.sql' }, { value: 'verify', label: 'verify.sql' }, { value: 'revert', label: 'revert.sql' }] : [])]} />}
        <div className="im-editor hf-editor"><EditorView key={tab} value={shownSql ?? sql} onChange={shownSql === undefined && !locked ? (v: string | undefined) => setSql(v ?? '') : undefined} readOnly={shownSql !== undefined || locked} language="sql" height="100%" fontSize={13} editorOptions={{ minimap: false, scrollBeyondLastLine: false, wordWrap: 'on' }} /></div>

        <div className="hf-form">
          <label className="im-field hf-wide"><span className="im-label">Why it is urgent</span><TextInputView size="md" width="fullWidth" value={reason} disabled={locked} placeholder="Wrong totals on invoices" onChange={e => setReason(e.target.value)} /></label>
          <label className="im-field"><span className="im-label">Requested by</span><TextInputView size="md" width="fullWidth" value={requestedBy} disabled={locked} placeholder={`Who asked${dbaName ? `, not ${dbaName}` : ''}`} onChange={e => setRequestedBy(e.target.value)} /></label>
          <label className="im-field"><span className="im-label">Ticket</span><TextInputView size="md" width="fullWidth" value={ticket} disabled={locked} placeholder="Optional" onChange={e => setTicket(e.target.value)} /></label>
          <label className="im-field"><span className="im-label">Project</span><SelectInputView size="md" width="100%" value={project} disabled={locked} onChange={setProject} options={[{ value: NEW, label: `New: ${freeId}` }, ...hotProjects.map(p => ({ value: p.id, label: p.name ? `${p.id} · ${p.name}` : p.id }))]} /></label>
          {project === NEW && <label className="im-field"><span className="im-label">Release</span><SelectInputView size="md" width="100%" value={release} disabled={locked} onChange={setRelease} options={[...(releases.some(r => r.id === today) ? [] : [{ value: NEW, label: `New: Hotfix, ${today}` }]), ...releases.map(r => ({ value: r.id, label: r.name ? `${r.name} · ${r.date || r.id}` : r.id }))]} /></label>}
        </div>
      </>}

      {busy === 'check' && <div className="im-busy"><LoaderView variant="spinner" size="sm" /> {step || 'Checking'}</div>}
      <div ref={logBox} className="hf-log"><RunLog runs={log.runs} /></div>
      {error && <div className="im-box im-box--err"><WarningTriangleIcon size={14} /><span>{error}</span></div>}
      {good && <>
        {good.danger ? <div className="im-box im-box--danger"><ShieldAlertIcon size={14} /><span><b>This one is run by hand.</b> It drops or empties something, so DMCR does not run it. Save it to get the script for DBeaver.</span></div>
          : good.trial?.ok ? <div className="im-box im-box--ok" data-testid="hf-ok"><CheckCircleIcon size={14} /><span>It works on {env}: deployed, checked, reverted and undone. Nothing stayed there.</span></div>
          : <div className="im-box im-box--err"><WarningTriangleIcon size={14} /><span>It does not work on {env}. Nothing stayed there. {good.trial?.details}</span></div>}
        {!!good.meets?.length && <div className="im-box im-box--warn" data-testid="hf-meets"><MergeIcon size={14} /><span>
          {good.meets.map(m => <span key={m.id} className="hf-meet"><ChangeIdLabel id={m.id} /> ({m.project}) changes <code>{m.object}</code> too.</span>)}
          {' '}It is not on {env}, so this fix can go now. Afterwards DMCR asks you to merge the two, and {good.meets.length === 1 ? 'that change' : 'those changes'} cannot reach {env} until you have.
        </span></div>}
      </>}
    </ModalView>
  );
}
