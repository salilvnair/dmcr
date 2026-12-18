import { useCallback, useEffect, useRef, useState } from 'react';
import { ButtonView, MergeIcon, CheckCircleIcon, WarningTriangleIcon, RefreshIcon, BranchIcon, UndoIcon, ArrowRightIcon, GithubMarkIcon } from '@salilvnair/dui';
import { postMsg } from '../../vscode';
import { ChangeIdLabel } from '../runner/views/ChangeIdLabel';
import { MergeEditor } from './MergeEditor';
import type { Conflict, ConflictReport } from './conflictTypes';
import './Conflicts.css';

/** Conflicts between projects, like git status after a merge: what both sides changed, and how it was resolved. */
/** onReport: what was found, for the tab's count and the projects' conflict chips */
export function ConflictsCard({ visible, dbaName, onChanged, onReport }: { visible: boolean; dbaName: string; onChanged: () => void; onReport?: (r: ConflictReport) => void }) {
  const [report, setReport] = useState<ConflictReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [showAuto, setShowAuto] = useState(false);
  // merge changes saved but not committed yet (change id -> folder): their row offers Commit
  const [uncommitted, setUncommitted] = useState<Record<string, string>>({});
  const [committing, setCommitting] = useState<string | null>(null);
  const [commitError, setCommitError] = useState<Record<string, string>>({});

  const report$ = useRef(onReport);
  report$.current = onReport;

  const load = useCallback(() => { setLoading(true); postMsg({ type: 'getConflicts' }); }, []);
  useEffect(() => {
    const h = (e: MessageEvent) => {
      if (e.data?.type === 'conflictsData') { setReport(e.data.payload as ConflictReport); report$.current?.(e.data.payload as ConflictReport); setUncommitted((e.data.payload?.uncommittedMerges ?? {}) as Record<string, string>); setLoading(false); }
      const rid = String(e.data?.payload?.requestId ?? '');
      if (e.data?.type === 'commitResult' && rid.startsWith('conflict-commit:')) {
        const id = rid.slice('conflict-commit:'.length);
        setCommitting(null);
        setCommitError(prev => ({ ...prev, [id]: e.data.payload?.ok ? '' : String(e.data.payload?.error ?? 'Commit failed') }));
        if (e.data.payload?.ok) postMsg({ type: 'getConflicts' });
      }
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);
  useEffect(() => { if (visible) load(); }, [visible, load]);
  useEffect(() => { const h = (e: Event) => setOpenId(String((e as CustomEvent).detail ?? '')); window.addEventListener('dmcr:open-conflict', h); return () => window.removeEventListener('dmcr:open-conflict', h); }, []);

  // no report yet, or none could be built (no changes folder or workspace config yet: { error } and no list)
  if (!report || !Array.isArray(report.conflicts)) return null;
  const open = report.conflicts.filter(c => !c.resolved);
  const conflicts = open.filter(c => c.status === 'conflict');
  const autos = open.filter(c => c.status === 'auto');
  const resolved = report.conflicts.filter(c => c.resolved);
  const current = report.conflicts.find(c => c.id === openId) ?? null;

  return (
    <section className="rl-card cf-card">
      <div className="rl-card-head">
        <div className="rl-card-title"><MergeIcon size={15} /><span className="rl-card-id">Conflicts</span>
          <span className="rl-muted">between projects, checked like a git merge: same function lines, same column on the same rows, same column or type definition</span>
        </div>
        <div className="cf-counts">
          <span className={`cf-count cf-count--bad${conflicts.length ? '' : ' is-zero'}`}><WarningTriangleIcon size={12} />{conflicts.length} conflict{conflicts.length === 1 ? '' : 's'}</span>
          <span className={`cf-count cf-count--auto${autos.length ? '' : ' is-zero'}`}><MergeIcon size={12} />{autos.length} clean merge{autos.length === 1 ? '' : 's'} to write</span>
          <span className={`cf-count cf-count--ok${resolved.length ? '' : ' is-zero'}`}><CheckCircleIcon size={12} />{resolved.length} resolved</span>
          <ButtonView variant={showAuto ? 'secondary' : 'ghost'} color="var(--dm-c-94a3b8)" iconLeft={<BranchIcon size={12} />} label={`${report.autoMerged.length} auto-merged`}
            title="Same table, different columns or rows: merges by itself" onClick={() => setShowAuto(!showAuto)} />
          <ButtonView variant="ghost" iconLeft={<RefreshIcon size={13} />} label="Check again" loading={loading} onClick={load} />
        </div>
      </div>
      {report.error && <div className="rl-card-empty cf-err"><WarningTriangleIcon size={13} /> {report.error}</div>}
      {report.saveError && <div className="rl-card-empty cf-err"><WarningTriangleIcon size={13} /> {report.saveError}</div>}

      {!report.conflicts.length && !report.error && (
        <div className="cf-clean"><CheckCircleIcon size={15} /><span><b>No conflicts.</b> {report.analyzed} changes checked: no two projects change the same lines of the database{report.autoMerged.length ? `; ${report.autoMerged.length} pair${report.autoMerged.length === 1 ? '' : 's'} share a table and merge by themselves` : ''}.</span></div>
      )}

      {report.conflicts.length > 0 && (
        <div className="cf-list">
          {report.conflicts.map(c => {
            const mid = c.resolved?.resolution === 'merge' ? c.resolved.changeId ?? '' : '';
            const folder = mid ? uncommitted[mid] : undefined;
            return <ConflictRow key={c.id} c={c} onOpen={() => setOpenId(c.id)}
              commit={mid ? { pending: !!folder, busy: committing === mid, error: commitError[mid],
                run: () => { if (!folder) return; setCommitting(mid); postMsg({ type: 'manualCommitAndPush', payload: { folderRel: folder, requestId: `conflict-commit:${mid}`, message: `feat(dmcr): add merge change ${mid}` } }); } } : undefined} />;
          })}
        </div>
      )}

      {showAuto && report.autoMerged.length > 0 && (
        <div className="cf-auto">
          {report.autoMerged.map((a, i) => (
            <div key={i} className="cf-auto-row">
              <span className="cf-auto-tag">auto-merging</span><code>{a.object}</code>
              <ChangeIdLabel id={a.changes[0]} /><span className="cf-plus">+</span><ChangeIdLabel id={a.changes[1]} />
              <span className="rl-muted">{a.why}</span>
            </div>
          ))}
        </div>
      )}

      {current && (
        <MergeEditor conflict={current} dbaName={dbaName} onClose={() => setOpenId(null)}
          onDone={() => { onChanged(); }} />
      )}
    </section>
  );
}

function ConflictRow({ c, onOpen, commit }: { c: Conflict; onOpen: () => void; commit?: { pending: boolean; busy: boolean; error?: string; run: () => void } }) {
  const tone = c.resolved ? 'ok' : c.status === 'auto' ? 'auto' : 'bad';
  return (
    <div className={`cf-row cf-row--${tone}`}>
      <span className={`cf-state cf-state--${tone}`}>{c.resolved ? 'resolved' : c.label}</span>
      <div className="cf-main">
        <div className="cf-obj"><code>{c.object}</code><span className="cf-kind">{c.kind}</span></div>
        <div className="cf-pair">
          <ChangeIdLabel id={c.ours.changeId} /><span className="cf-rel">{c.ours.release}</span>
          <span className="cf-vs" title="deploys first, then"><ArrowRightIcon size={12} /></span>
          <ChangeIdLabel id={c.theirs.changeId} /><span className="cf-rel">{c.theirs.release}</span>
        </div>
        <div className="cf-summary">
          {c.resolved
            ? c.resolved.resolution === 'merge'
              ? <>merged by <ChangeIdLabel id={c.resolved.changeId ?? ''} />{commit && !commit.pending ? <span className="cf-committed"><CheckCircleIcon size={11} />committed</span> : null}{commit?.error ? <span className="mg-commit-err"> · {commit.error}</span> : null}</>
              : <>deploy order kept ({c.theirs.project} wins){c.resolved.note ? `: ${c.resolved.note}` : ''}{c.resolved.by ? ` · ${c.resolved.by}` : ''}{c.resolved.at ? ` · ${c.resolved.at}` : ''}</>
            : c.summary}
        </div>
      </div>
      <div className="cf-actions">
        {commit?.pending && <ButtonView variant="secondary" iconLeft={<GithubMarkIcon size={13} />} label={commit.busy ? 'Committing…' : 'Commit'} loading={commit.busy} disabled={commit.busy}
          title="Commit the merge change (and push when the repository has a remote)" onClick={commit.run} />}
        {c.resolved?.resolution === 'keep-order'
          ? <ButtonView variant="ghost" iconLeft={<UndoIcon size={12} />} label="Reopen" onClick={() => postMsg({ type: 'reopenConflict', payload: { conflictId: c.id } })} />
          : !c.resolved && <ButtonView variant="secondary" color={c.status === 'conflict' ? 'var(--dm-c-fbbf24)' : 'var(--dm-c-4ade80)'} iconLeft={<MergeIcon size={13} />} label={c.status === 'conflict' ? 'Resolve' : 'Merge'} onClick={onOpen} />}
      </div>
    </div>
  );
}
