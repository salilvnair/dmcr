import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AUTO_ARCHIVE_DEFAULT, archiveList, dayTitle, finishedStore, localDay, type AutoArchive, type Catalog } from '../releases/board';
import { InfoCircleIcon, ArchiveIcon, SegmentedControlView, StepperInputView, ToggleSwitchView, ButtonView, SelectInputView, CheckCircleIcon, ModalView, TextInputView, RefreshIcon, WarningTriangleIcon } from '@salilvnair/dui';
import { ListsIcon } from './icons';
import { PAGE_SIZES, DEFAULT_DEPLOYMENTS_SIZE, DEFAULT_PAGE_SIZE, setDeploymentsPageSize, setPageSize, useDeploymentsPageSize, usePageSize } from '../../services/listPrefs';
import { postMsg, reloadPage } from '../../vscode';
import { openTab } from '../../components/UncommittedBanner';
import './DmcrConfigPanel.css';
import { FieldHint } from '../../components/FieldHint';

function PageSizeRow({ label, hint, saved, standard, onSave }: { label: string; hint: string; saved: number; standard: number; onSave: (n: number) => void }) {
  const [size, setSize] = useState(saved);
  useEffect(() => { setSize(saved); }, [saved]);
  const dirty = size !== saved;
  return (
    <div className="dc-row">
      <label className="dc-row-label">{label}<FieldHint title={label} text={hint} /></label>
      <div className="dc-row-ctl dc-inline">
        <span style={{ width: 170 }}>
          <SelectInputView size="md" width="100%" value={String(size)} onChange={v => setSize(Number(v))}
            options={PAGE_SIZES.map(n => ({ value: String(n), label: `${n} rows${n === standard ? ' (default)' : ''}` }))} />
        </span>
        <ButtonView label={dirty ? 'Save' : 'Saved'} variant={dirty ? 'primary' : 'ghost'} accentColor="var(--dm-c-6366f1)" disabled={!dirty}
          iconLeft={dirty ? undefined : <CheckCircleIcon size={13} />} onClick={() => onSave(size)} />
      </div>
    </div>
  );
}

/** Settings > General: app-wide preferences (how DMCR Web itself behaves, not your databases). */
export function ListsPanel() {
  return (
    <div className="bs-settings-pane dc-pane">
      <div className="dc-title">
        <ListsIcon className="bs-ico-sm" />
        <h3 className="bs-settings-h3" style={{ margin: 0 }}>General</h3>
        <span className="dc-title-sub">How DMCR itself looks and behaves</span>
      </div>

      <section className="dc-card">
        <div className="dc-card-head">
          <span className="dc-card-icon"><ListsIcon width={15} height={15} /></span>
          <div className="dc-card-titles"><b>Long lists</b><span>Rows per page</span></div>
        </div>
        <div className="dc-card-body">
          <PageSizeRow label="Most lists" hint="Releases, Runner results and previews. Lists longer than this get search, filters and page numbers; each list's footer can still show more" saved={usePageSize()} standard={DEFAULT_PAGE_SIZE} onSave={setPageSize} />
          <PageSizeRow label="Deployments" hint="Releases > Deployments: everything that ran, newest first" saved={useDeploymentsPageSize()} standard={DEFAULT_DEPLOYMENTS_SIZE} onSave={setDeploymentsPageSize} />
        </div>
      </section>

      <ArchiveCard />

      <DangerZone />
    </div>
  );
}

const DAYS = [0, 7, 14, 30, 60, 90];
/** Finished releases archive by themselves. Kept in releases.json, so every DBA of the team has the same rule. */
function ArchiveCard() {
  const [saved, setSaved] = useState<AutoArchive | null>(null);
  const [rule, setRule] = useState<AutoArchive>(AUTO_ARCHIVE_DEFAULT);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const waiting = useRef('');
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.data?.type !== 'releaseData') return;
      const p = e.data.payload as { catalog?: Catalog | null; error?: string; saveError?: string; requestId?: string; releasesCommitMessage?: string };
      if (p.error && !p.catalog) { setSaved(AUTO_ARCHIVE_DEFAULT); return; }
      const next = p.catalog?.settings?.auto_archive ?? AUTO_ARCHIVE_DEFAULT, mine = !!p.requestId && p.requestId === waiting.current;
      setSaved(was => { if (!was || mine) setRule(next); return next; });
      if (mine) { waiting.current = ''; setBusy(''); setNote(p.saveError ? { ok: false, text: p.saveError } : { ok: true, text: p.releasesCommitMessage ?? 'Saved' }); }
    };
    window.addEventListener('message', on);
    postMsg({ type: 'getReleaseData' });
    return () => window.removeEventListener('message', on);
  }, []);
  const dirty = !!saved && JSON.stringify(saved) !== JSON.stringify(rule);
  const finished = useSyncExternalStore(finishedStore.subscribe, finishedStore.get);
  const today = localDay(), plan = archiveList(finished ?? [], rule), due = plan.filter(x => x.on <= today), later = plan.filter(x => x.on > today);
  const name = (x: { release: { id: string; name?: string; date?: string } }) => x.release.name || dayTitle(x.release.date || x.release.id, today);
  const some = (a: string[]) => (a.length > 3 ? `${a.slice(0, 3).join(', ')} and ${a.length - 3} more` : a.join(', '));
  const what = !finished ? 'Open Releases once to see which releases are finished.'
    : due.length ? `${dirty ? 'Once saved, this archives' : 'This archives'} ${some(due.map(name))} the next time Releases reads your databases.`
      : later.length ? `Nothing to archive today. Next: ${some(later.map(x => `${name(x)} on ${dayTitle(x.on, today)}`))}.` : 'No finished release is waiting.';
  const set = (patch: Partial<AutoArchive>) => { setNote(null); setRule(r => ({ ...r, ...patch })); };
  return (
    <section className="dc-card" data-testid="archive-settings">
      <div className="dc-card-head">
        <span className="dc-card-icon"><ArchiveIcon size={15} /></span>
        <div className="dc-card-titles"><b>Archive finished releases</b><span>A release moves to Archived by itself once its date has passed and every change is on every environment it goes to. Nothing is deleted. The same for the whole team (releases.json).</span></div>
      </div>
      <div className="dc-card-body">
        <div className="dc-row">
          <label className="dc-row-label">Automatically</label>
          <div className="dc-row-ctl dc-inline"><ToggleSwitchView checked={rule.enabled} accentColor="var(--dm-c-6366f1)" onChange={enabled => set({ enabled })} label={rule.enabled ? 'On' : 'Off: you archive releases yourself'} labelPosition="right" /></div>
        </div>
        <div className="dc-row" style={rule.enabled ? undefined : { opacity: 0.45 }}>
          <label className="dc-row-label">Days after the release date<FieldHint title="Days after the release date" text="Counted from the release's date. One you take out of Archived by hand stays out." /></label>
          <div className="dc-row-ctl dc-inline" style={{ flexWrap: 'wrap' }}>
            <StepperInputView size="md" min={0} max={365} value={rule.days} disabled={!rule.enabled} onChange={days => set({ days })} />
            <SegmentedControlView size="md" variant="rounded" accentColor="var(--bs-accent)" disabled={!rule.enabled} value={String(rule.days)} onChange={v => set({ days: Number(v) })} options={DAYS.map(d => ({ value: String(d), label: d ? String(d) : 'Same day' }))} />
          </div>
        </div>
        <div className="dc-row" style={rule.enabled ? undefined : { opacity: 0.45 }}>
          <label className="dc-row-label">Test only releases too<FieldHint title="Test only releases" text="They are finished once everything in them is on test" /></label>
          <div className="dc-row-ctl dc-inline"><ToggleSwitchView checked={rule.test_only} disabled={!rule.enabled} accentColor="var(--dm-c-6366f1)" onChange={test_only => set({ test_only })} /></div>
        </div>
        <div className="dc-row">
          <label className="dc-row-label" />
          <div className="dc-row-ctl dc-inline">
            <ButtonView label={dirty ? 'Save' : 'Saved'} variant={dirty ? 'primary' : 'ghost'} accentColor="var(--dm-c-6366f1)" disabled={!dirty} loading={!!busy} iconLeft={dirty ? undefined : <CheckCircleIcon size={13} />}
              onClick={() => { const id = `archive-${Date.now()}`; waiting.current = id; setBusy(id); postMsg({ type: 'saveReleaseSettings', payload: { auto_archive: rule, requestId: id } }); }} />
            {rule.enabled && <span className="dc-archive-next"><InfoCircleIcon size={14} />{what}{!finished && <ButtonView variant="ghost" label="Open Releases" onClick={() => openTab('releases')} />}</span>}
            {note && <span style={{ fontSize: 12, color: note.ok ? 'var(--text-muted, var(--dm-c-94a3b8))' : 'var(--dm-c-f87171)' }}>{note.text}</span>}
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * Danger zone › Erase local data: DMCR as if it were uninstalled and installed again. Everything DMCR keeps on this
 * machine goes (see services/factory-reset.ts); the databases it deploys to and the change files are not touched.
 * Typing ERASE confirms it.
 */
function DangerZone() {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.data?.type !== 'factoryResetDone') return;
      setBusy(false);
      if (!e.data.payload?.ok) { setError(String(e.data.payload?.error ?? 'The reset failed')); return; }
      // this browser's own memory of DMCR (last project, open tabs …) goes too, then DMCR starts again
      try { Object.keys(localStorage).filter(k => k.startsWith('dmcr')).forEach(k => localStorage.removeItem(k)); } catch { /* storage unavailable */ }
      reloadPage();
    };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, []);
  const close = () => { if (!busy) { setOpen(false); setTyped(''); setError(''); } };
  return (
    <section className="dc-danger-zone">
      <div className="dc-danger-title"><WarningTriangleIcon size={13} /> Danger zone</div>
      <div className="dc-card dc-reset">
        <div className="dc-card-head">
          <span className="dc-card-icon"><RefreshIcon size={15} /></span>
          <div className="dc-card-titles"><b>Erase local data</b><span>DMCR as if uninstalled and installed again: everything it keeps on this machine goes, your databases stay</span></div>
          <ButtonView variant="danger" label="Erase local data" iconLeft={<RefreshIcon size={13} />} style={{ marginLeft: 'auto' }} onClick={() => setOpen(true)} />
        </div>
      </div>
      {open && (
        <ModalView open size="md" onClose={close} title="Erase DMCR's local data" headerIcon={<WarningTriangleIcon size={16} />}
          subtitle="DMCR starts again as on a fresh install, with the setup wizard. This cannot be undone."
          footerRight={<>
            <ButtonView variant="ghost" label="Cancel" disabled={busy} onClick={close} />
            <ButtonView variant="danger" label="Erase local data" iconLeft={<RefreshIcon size={13} />} loading={busy} disabled={typed.trim().toUpperCase() !== 'ERASE' || busy}
              onClick={() => { setBusy(true); setError(''); postMsg({ type: 'factoryReset' }); }} />
          </>}>
          <div className="dc-reset-cols">
            <div>
              <b className="dc-reset-h dc-reset-h--go">Goes (this machine)</b>
              <ul>
                <li>Your environments, their passwords and release rules (dmcr.cfg goes; the setup wizard makes it again)</li>
                <li>AI providers and their keys, MCP servers</li>
                <li>DMCR's local database file: your DBA name, chats, the AI footprint, Runner history and drafts (a new, empty one is made)</li>
                <li>DMCR's storage folder, danger rules back to the default, saved UI state and open tabs</li>
                <li>DMCR's settings, except where its database file lives</li>
              </ul>
            </div>
            <div>
              <b className="dc-reset-h dc-reset-h--stay">Stays</b>
              <ul>
                <li>The databases DMCR connects to and what is in them, the dmcr registry included</li>
                <li>Your change folders, releases.json and git history</li>
                <li>The extension itself: no reinstall needed</li>
              </ul>
            </div>
          </div>
          <label className="dc-row-label" style={{ marginTop: 12 }}>Type ERASE to confirm</label>
          <TextInputView size="md" width="fullWidth" value={typed} autoFocus placeholder="ERASE" spellCheck={false} onChange={e => setTyped(e.target.value)} />
          {error && <div className="dc-reset-err"><WarningTriangleIcon size={12} /> {error}</div>}
        </ModalView>
      )}
    </section>
  );
}
