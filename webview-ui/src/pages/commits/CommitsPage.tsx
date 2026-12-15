import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownIcon, ArrowUpIcon, BranchIcon, ButtonView, CheckIcon, CheckboxView, ChevronDownIcon, CloudDownloadIcon, CloudUploadIcon, CommitIcon,
  DiffEditorView, EditorView, FileTextIcon, FolderIcon, LoaderView, MergeIcon, PlusIcon, RefreshIcon, SearchInputView, SegmentedControlView,
  SkeletonView, TextInputView, UndoIcon, VirtualizedListView, WarningTriangleIcon,
} from '@salilvnair/dui';
import { postMsg } from '../../vscode';
import { ChangeIdLabel } from '../runner/views/ChangeIdLabel';
import { openChanges } from '../../components/ChangeViewerHost';
import { PageLoader } from '../../components/PageLoader';
import './CommitsPage.css';
import { CopyIconSwap } from '../../components/CopyButton';

/** Review at most this many changes' files at once (all 977 asked for every file of every change and hung) */
const REVIEW_MAX = 20;
/** Change chips shown above the files; the rest are counted */
const CHIPS_MAX = 12;
/** The Not committed list builds only the rows on screen from this many on (dui VirtualizedListView) */
const VIRTUAL_FROM = 40;
const WORK_ROW_H = 33;
const reviewIds = (ids: string[]) => ids.slice(0, REVIEW_MAX);

type StatusFile = { path: string; status: string };
type Uncommitted = { changeId: string; files: StatusFile[] };
type Commit = {
  sha: string; short: string; author: string; email: string; date: string; subject: string; body: string;
  refs: string[]; parents: string[]; files: { path: string; status: string; adds: number; dels: number }[]; changeIds: string[];
};
type Overview = {
  repo: boolean; root?: string; changesRel?: string; branch?: string; branches?: string[]; upstream?: string;
  ahead?: number; behind?: number; remotes?: string[]; uncommitted?: Uncommitted[]; otherUncommitted?: StatusFile[];
  commits?: Commit[]; totalCommits?: number; canUndo?: boolean;
  /** a pull or merge waiting on its conflicts */
  merge?: Merge | null;
  /** the other DBAs' pushed branches not checked out here, and the branch everyone merges into */
  remoteBranches?: string[]; mainBranch?: string; fetchError?: string;
};
type Merge = { kind: 'pull' | 'bring-in' | 'merge-into'; from: string; into: string; files: string[] };
type ConflictFile = { path: string; mine: string; theirs: string; base: string; merged: string; mineBy: string; theirsBy: string; deleted?: 'mine' | 'theirs' };
type Conflicts = { merge: Merge | null; mineLabel: string; theirsLabel: string; files: ConflictFile[] };
type DiffFile = { path: string; status: string; changeId?: string; before: string; after: string; binary?: boolean };
type Selection = { kind: 'commit'; sha: string } | { kind: 'work'; changeIds: string[] } | { kind: 'conflict'; path: string } | null;
type Busy = '' | 'commit' | 'undo' | 'push' | 'pull' | 'branch' | 'bringin' | 'mergeinto' | 'finishmerge' | 'abort' | 'resolve';

/** what a waiting merge is, in words */
function mergeTitle(m: Merge): string {
  if (m.kind === 'pull') return `The pull from ${m.from} stopped: you and another DBA changed the same lines`;
  if (m.kind === 'bring-in') return `Bringing ${m.from} into ${m.into} stopped on the same lines changed on both`;
  return `Merging ${m.from} into ${m.into} stopped on the same lines changed on both`;
}

const STATUS: Record<string, { label: string; cls: string }> = {
  A: { label: 'A', cls: 'add' }, M: { label: 'M', cls: 'mod' }, D: { label: 'D', cls: 'del' }, R: { label: 'R', cls: 'mod' },
};

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  const m = s / 60, h = m / 60, d = h / 24;
  if (m < 60) return `${Math.floor(m)} min ago`;
  if (h < 24) return `${Math.floor(h)} h ago`;
  if (d < 30) return `${Math.floor(d)} day${Math.floor(d) === 1 ? '' : 's'} ago`;
  return new Date(iso).toLocaleDateString();
}
function dayLabel(iso: string): string {
  const d = new Date(iso); const t = new Date();
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  const y = new Date(t); y.setDate(t.getDate() - 1);
  if (same(d, t)) return 'Today';
  if (same(d, y)) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' });
}
const PAGE = 300;
const ROW_H = 96;
const CHIP_W = 96;   // a compact change chip (number + project) and its gap
const fileName = (p: string) => p.split('/').pop() ?? p;
const fileDir = (p: string) => p.split('/').slice(0, -1).join('/');
const lang = (p: string) => /\.sql$/i.test(p) ? 'sql' : /\.json$/i.test(p) ? 'json' : /\.(md|markdown)$/i.test(p) ? 'markdown' : /\.(ps1)$/i.test(p) ? 'powershell' : /\.sh$/i.test(p) ? 'shell' : 'plaintext';

/** The default commit message for these changes (add when all their files are new) */
function defaultMessage(items: Uncommitted[]): string {
  if (!items.length) return '';
  const allNew = items.every(i => i.files.every(f => f.status === 'A'));
  const verb = allNew ? 'add' : 'update';
  if (items.length === 1) return `feat(dmcr): ${verb} change ${items[0].changeId}`;
  // a long pick: the count and the range, not hundreds of ids in one line
  return items.length <= 8 ? `feat(dmcr): ${verb} changes ${items.map(i => i.changeId).join(', ')}`
    : `feat(dmcr): ${verb} ${items.length} changes (${items[0].changeId} … ${items[items.length - 1].changeId})`;
}

function Copy({ text, title }: { text: string; title?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="cm-copy" title={title ?? `Copy ${text}`} onClick={e => {
      e.stopPropagation();
      navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }).catch(() => undefined);
    }}>{<CopyIconSwap copied={done} size={12} />}</button>
  );
}

function FileStatus({ s }: { s: string }) {
  const st = STATUS[s] ?? STATUS.M;
  return <span className={`cm-fs cm-fs--${st.cls}`}>{st.label}</span>;
}

export default function CommitsPage(_props: { isDark?: boolean }) {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [sel, setSel] = useState<Selection>(null);
  const [diff, setDiff] = useState<{ key: string; files: DiffFile[] } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [file, setFile] = useState('');
  const [layout, setLayout] = useState<'side' | 'inline'>('side');
  const [query, setQuery] = useState('');
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [messageEdited, setMessageEdited] = useState(false);
  const [busy, setBusy] = useState<Busy>('');
  const [newBranch, setNewBranch] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Conflicts | null>(null);
  const [handText, setHandText] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const diffKey = useRef('');
  // a commit never changes: its diff is fetched once (also ahead of a click, on hover)
  const diffCache = useRef(new Map<string, DiffFile[]>());
  const asked = useRef(new Set<string>());
  const limitRef = useRef(PAGE);
  // the history list is windowed: only the rows on screen are mounted
  const logRef = useRef<HTMLDivElement>(null);
  const [logHeight, setLogHeight] = useState(400);
  const [logWidth, setLogWidth] = useState(400);
  useEffect(() => {
    const el = logRef.current; if (!el) return;
    const size = () => { setLogHeight(Math.max(120, el.clientHeight)); setLogWidth(el.clientWidth); };
    const ro = new ResizeObserver(size);
    ro.observe(el); size();
    return () => ro.disconnect();
  }, [!!data?.repo]); // eslint-disable-line react-hooks/exhaustive-deps

  // fetch: ask the remote too, so ↓N counts what the other DBAs pushed
  const refresh = useCallback((fetch = false) => { setLoading(true); postMsg({ type: 'gitOverview', payload: { limit: limitRef.current, fetch } }); }, []);
  const sync = (type: 'gitPull' | 'gitPush' | 'gitBringIn' | 'gitMergeInto' | 'gitFinishMerge' | 'gitAbortMerge', b: Busy) => { setBusy(b); setNote(null); postMsg({ type }); };
  const loadMore = () => { limitRef.current += PAGE; refresh(); };
  const prefetch = (sha: string) => {
    const key = `c:${sha}`;
    if (diffCache.current.has(key) || asked.current.has(key)) return;
    asked.current.add(key);
    postMsg({ type: 'gitCommitDiff', payload: { sha } });
  };

  useEffect(() => {
    const h = (e: MessageEvent) => {
      const m = e.data; if (!m?.type) return;
      if (m.type === 'gitOverview') {
        if (m.payload?.uncommittedOnly) return;   // the Releases tab's banner asked
        const o = m.payload as Overview;
        setData(o); setLoading(false);
        const ids = (o.uncommitted ?? []).map(u => u.changeId);
        setPicked(prev => { const keep = prev.filter(id => ids.includes(id)); return keep.length || !ids.length ? keep : ids; });
        if (o.merge) postMsg({ type: 'gitConflicts' }); else setConflicts(null);
        setSel(prev => {
          if (prev?.kind === 'conflict' && o.merge) return prev;
          if (o.merge?.files.length) return { kind: 'conflict', path: o.merge.files[0] };
          if (prev?.kind === 'commit' && (o.commits ?? []).some(c => c.sha === prev.sha)) return prev;
          if (prev?.kind === 'work' && prev.changeIds.every(id => ids.includes(id))) return prev;
          return ids.length ? { kind: 'work', changeIds: ids } : o.commits?.[0] ? { kind: 'commit', sha: o.commits[0].sha } : null;
        });
      }
      if (m.type === 'gitCommitDiff' || m.type === 'gitWorkingDiff') {
        const key = m.type === 'gitCommitDiff' ? `c:${m.payload?.sha}` : `w:${(m.payload?.changeIds ?? []).join(',')}`;
        const files = (m.payload?.ok ? m.payload.files : []) as DiffFile[];
        if (m.type === 'gitCommitDiff' && m.payload?.ok) diffCache.current.set(key, files);
        asked.current.delete(key);
        if (key !== diffKey.current) return;          // a prefetch, or an older click
        setDiffLoading(false);
        setDiff({ key, files });
        setFile(f => files.some(x => x.path === f) ? f : (files.find(x => /deploy\.sql$/.test(x.path)) ?? files[0])?.path ?? '');
      }
      if (m.type === 'gitCommitted') {
        if (m.payload?.from === 'banner') { refresh(); return; }
        setBusy('');
        if (m.payload?.ok) { setNote({ ok: true, text: `Committed ${m.payload.hash}: ${m.payload.message}` }); setMessageEdited(false); setSel(null); }
        else setNote({ ok: false, text: m.payload?.error ?? 'Commit failed' });
        refresh();
      }
      if (m.type === 'gitUndone') {
        setBusy(''); setConfirmUndo(false);
        setNote(m.payload?.ok ? { ok: true, text: `Undid ${m.payload.sha}: its files are back under Not committed` } : { ok: false, text: m.payload?.error ?? 'Undo failed' });
        setSel(null); refresh();
      }
      if (m.type === 'gitSynced') {
        setBusy('');
        setNote({ ok: !!m.payload?.ok, text: m.payload?.message ?? (m.payload?.ok ? 'Done' : 'Failed') });
        if (m.payload?.conflict) setSel(null);
        refresh();
      }
      if (m.type === 'gitConflicts' && m.payload?.ok) setConflicts(m.payload as Conflicts);
      if (m.type === 'gitResolved') {
        setBusy('');
        if (!m.payload?.ok) setNote({ ok: false, text: m.payload?.message ?? 'Could not resolve the file' });
        else { setHandText(null); setNote({ ok: true, text: `${fileName(String(m.payload.path))}: ${m.payload.how === 'mine' ? 'kept yours' : m.payload.how === 'theirs' ? 'took theirs' : 'your hand-merged text'}` }); }
        refresh();
      }
      if (m.type === 'gitBranchSwitched') {
        setBusy('');
        setNote({ ok: !!m.payload?.ok, text: m.payload?.message ?? '' });
        setSel(null); refresh();
      }
    };
    window.addEventListener('message', h);
    refresh(true);
    return () => window.removeEventListener('message', h);
  }, [refresh]);

  // the diff of what is selected: from the cache at once, else a loader until it arrives
  useEffect(() => {
    if (!sel || sel.kind === 'conflict') { setDiff(null); diffKey.current = ''; setDiffLoading(false); return; }
    const key = sel.kind === 'commit' ? `c:${sel.sha}` : `w:${reviewIds(sel.changeIds).join(',')}`;
    if (key === diffKey.current && diff?.key === key && sel.kind === 'commit') return;
    diffKey.current = key;
    const cached = diffCache.current.get(key);
    if (cached) {
      setDiff({ key, files: cached }); setDiffLoading(false);
      setFile(f => cached.some(x => x.path === f) ? f : (cached.find(x => /deploy\.sql$/.test(x.path)) ?? cached[0])?.path ?? '');
      return;
    }
    if (diff?.key !== key) setDiff(null);              // never show the previous selection's files
    setDiffLoading(true);
    if (sel.kind === 'commit') { if (!asked.current.has(key)) { asked.current.add(key); postMsg({ type: 'gitCommitDiff', payload: { sha: sel.sha } }); } }
    else postMsg({ type: 'gitWorkingDiff', payload: { changeIds: reviewIds(sel.changeIds) } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, data]);

  const uncommitted = data?.uncommitted ?? [];
  const pickedItems = uncommitted.filter(u => picked.includes(u.changeId));
  useEffect(() => { if (!messageEdited) setMessage(defaultMessage(pickedItems)); }, [picked.join(','), uncommitted.length, messageEdited]); // eslint-disable-line react-hooks/exhaustive-deps

  const commits = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.commits ?? []).filter(c =>
      (!onlyChanges || c.changeIds.length) &&
      (!q || c.subject.toLowerCase().includes(q) || c.sha.startsWith(q) || c.author.toLowerCase().includes(q) || c.changeIds.some(id => id.toLowerCase().includes(q))));
  }, [data, query, onlyChanges]);

  // how many number + project chips fit on a row (rail, padding and the +N take the rest)
  const chipFit = Math.max(1, Math.floor((logWidth - 110) / CHIP_W));
  const rows = useMemo(() => {
    let last = '';
    return commits.map((c, i) => {
      const day = dayLabel(c.date);
      const first = day !== last; last = day;
      return { c, day: first ? day : '', last: i === commits.length - 1, adds: c.files.reduce((n, f) => n + f.adds, 0), dels: c.files.reduce((n, f) => n + f.dels, 0) };
    });
  }, [commits]);

  const selCommit = sel?.kind === 'commit' ? data?.commits?.find(c => c.sha === sel.sha) : undefined;
  const head = data?.commits?.[0];
  const files = diff?.files ?? [];
  const cur = files.find(f => f.path === file);
  // a new or deleted file has one side only: inline, so it gets the whole width
  const oneSided = !!cur && (!cur.before || !cur.after);
  const sideBySide = layout === 'side' && !oneSided;
  const changeIdsInSel = sel?.kind === 'commit' ? selCommit?.changeIds ?? [] : sel?.kind === 'work' ? sel.changeIds : [];

  const commit = () => {
    if (!pickedItems.length || !message.trim()) return;
    setBusy('commit'); setNote(null);
    postMsg({ type: 'gitCommitChanges', payload: { changeIds: pickedItems.map(p => p.changeId), message: message.trim() } });
  };

  if (!data && loading) return <div className="cm-root"><PageLoader icon={<CommitIcon size={42} />} title="Reading the commits" sub="The branch, its history and what is not committed yet" /></div>;
  if (data && !data.repo) {
    return (
      <div className="cm-root cm-center">
        <div className="cm-empty"><WarningTriangleIcon size={18} /><div><b>The changes folder is not in a git repository</b><span>Commits show up here once it is.</span></div></div>
      </div>
    );
  }

  return (
    <div className="cm-root" data-testid="commits-page">
      {/* header: branch, sync state, search */}
      <div className="cm-head">
        <div className="cm-title"><CommitIcon size={16} />Commits</div>
        <div className="cm-branch-wrap">
          <button type="button" className={`cm-branch${branchOpen ? ' is-open' : ''}`} onClick={() => setBranchOpen(o => !o)} title="Switch branch">
            <BranchIcon size={12} /><span>{data?.branch}</span><ChevronDownIcon size={11} className="cm-chev" />
          </button>
          {branchOpen && (
            <div className="cm-branch-menu" onMouseLeave={() => { if (newBranch === null) setBranchOpen(false); }}>
              {(data?.branches ?? []).map(b => (
                <button key={b} type="button" className={`cm-branch-item${b === data?.branch ? ' is-current' : ''}`} disabled={b === data?.branch}
                  onClick={() => { setBranchOpen(false); setBusy('branch'); postMsg({ type: 'gitSwitch', payload: { branch: b } }); }}>
                  <BranchIcon size={11} />{b}{b === data?.branch && <CheckIcon size={11} />}
                </button>
              ))}
              {(data?.remoteBranches ?? []).length > 0 && <div className="cm-branch-sep">Pushed by other DBAs</div>}
              {(data?.remoteBranches ?? []).map(b => (
                <button key={`r:${b}`} type="button" className="cm-branch-item is-remote" title={`Check out ${b} from the remote`}
                  onClick={() => { setBranchOpen(false); setBusy('branch'); postMsg({ type: 'gitSwitch', payload: { branch: b } }); }}>
                  <CloudDownloadIcon size={11} />{b}
                </button>
              ))}
              <div className="cm-branch-sep" />
              {newBranch === null
                ? <button type="button" className="cm-branch-item is-new" onClick={() => setNewBranch('')}><PlusIcon size={11} />New branch…</button>
                : (
                  <div className="cm-branch-new">
                    <TextInputView size="md" width="fullWidth" autoFocus value={newBranch} placeholder={`from ${data?.branch}, e.g. leo/coupon-price`} spellCheck={false}
                      onChange={e => setNewBranch(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter' && newBranch.trim()) { setBranchOpen(false); setBusy('branch'); postMsg({ type: 'gitNewBranch', payload: { branch: newBranch.trim() } }); setNewBranch(null); } if (e.key === 'Escape') setNewBranch(null); }} />
                    <ButtonView variant="primary" size="md" label="Create" disabled={!newBranch.trim()}
                      onClick={() => { setBranchOpen(false); setBusy('branch'); postMsg({ type: 'gitNewBranch', payload: { branch: newBranch.trim() } }); setNewBranch(null); }} />
                  </div>
                )}
            </div>
          )}
        </div>
        {data?.upstream
          ? <span className="cm-sync" title={`Tracking ${data.upstream}`}><ArrowUpIcon size={11} />{data.ahead}<ArrowDownIcon size={11} />{data.behind}<span className="cm-sync-up">{data.upstream}</span></span>
          : <span className="cm-sync cm-sync--local" title="No remote branch: commits stay on this machine">local only</span>}
        <span className="cm-stat"><b>{data?.totalCommits ?? 0}</b> commits</span>
        {uncommitted.length > 0 && <span className="cm-stat cm-stat--warn"><b>{uncommitted.length}</b> not committed</span>}
        <span className="cm-path" title={data?.root}><FolderIcon size={11} />{data?.root}{data?.changesRel ? <em>/{data.changesRel}</em> : null}</span>
        <span className="cm-grow" />
        {!!data?.mainBranch && data.branch !== data.mainBranch && !data.merge && (
          <>
            <ButtonView variant="ghost" iconLeft={<ArrowDownIcon size={13} />} label={busy === 'bringin' ? 'Bringing in…' : `Bring ${data.mainBranch} in`} disabled={!!busy}
              title={`Merge what ${data.mainBranch} has now into ${data.branch}, then push ${data.branch}`} onClick={() => sync('gitBringIn', 'bringin')} />
            <ButtonView variant="ghost" iconLeft={<MergeIcon size={13} />} label={busy === 'mergeinto' ? 'Merging…' : `Merge into ${data.mainBranch}`} disabled={!!busy || uncommitted.length > 0}
              title={uncommitted.length ? 'Commit the changes first' : `Merge ${data.branch} into ${data.mainBranch} and push ${data.mainBranch}; you end up on ${data.mainBranch}`} onClick={() => sync('gitMergeInto', 'mergeinto')} />
          </>
        )}
        {!!data?.remotes?.length && !data.merge && (
          <>
            <ButtonView variant="ghost" iconLeft={<CloudDownloadIcon size={13} />} label={busy === 'pull' ? 'Pulling…' : `Pull${data.behind ? ` (${data.behind})` : ''}`} disabled={!!busy}
              title="Bring in what the other DBAs pushed" onClick={() => sync('gitPull', 'pull')} />
            <ButtonView variant="ghost" iconLeft={<CloudUploadIcon size={13} />} label={busy === 'push' ? 'Pushing…' : `Push${data.ahead ? ` (${data.ahead})` : ''}`} disabled={!!busy}
              title="Pull first, then push your commits" onClick={() => sync('gitPush', 'push')} />
          </>
        )}
        <ButtonView variant="ghost" iconLeft={loading ? undefined : <RefreshIcon size={13} />} loading={loading} label={loading ? 'Loading…' : 'Refresh'} onClick={() => refresh(true)} />
      </div>

      {data?.fetchError && <div className="cm-note is-err"><WarningTriangleIcon size={13} /><span>Could not reach the remote: {data.fetchError}</span></div>}
      {note && <div className={`cm-note${note.ok ? ' is-ok' : ' is-err'}`}>{note.ok ? <CheckIcon size={13} /> : <WarningTriangleIcon size={13} />}<span>{note.text}</span><button type="button" onClick={() => setNote(null)}>×</button></div>}

      <div className="cm-body">
        {/* left: not committed + history */}
        <div className="cm-left">
          {data?.merge && (
            <section className="cm-merge" data-testid="cm-merge">
              <div className="cm-work-head"><MergeIcon size={14} /><b>Merge waiting</b><span className="cm-grow" /><span className="cm-muted">{data.merge.files.length ? `${data.merge.files.length} to resolve` : 'all resolved'}</span></div>
              <div className="cm-merge-why">{mergeTitle(data.merge)}</div>
              <ul className="cm-work-list">
                {(conflicts?.files.length ? conflicts.files.map(f => f.path) : data.merge.files).map(f => {
                  const left = data.merge!.files.includes(f);
                  return (
                    <li key={f} className={`cm-work-row${sel?.kind === 'conflict' && sel.path === f ? ' is-active' : ''}`} onClick={() => { setSel({ kind: 'conflict', path: f }); setHandText(null); }}>
                      {left ? <WarningTriangleIcon size={13} className="cm-merge-ico" /> : <CheckIcon size={13} className="cm-merge-ok" />}
                      <span className="cm-merge-file" title={f}>{f}</span>
                      <span className="cm-grow" />
                      <span className={`cm-mini ${left ? 'cm-mini--del' : 'cm-mini--add'}`}>{left ? 'both changed' : 'resolved'}</span>
                    </li>
                  );
                })}
              </ul>
              <div className="cm-compose-row">
                <ButtonView variant="ghost" label={busy === 'abort' ? 'Cancelling…' : 'Cancel merge'} disabled={!!busy} title="Put everything back as it was before the merge" onClick={() => sync('gitAbortMerge', 'abort')} />
                <span className="cm-grow" />
                <ButtonView variant="primary" iconLeft={<MergeIcon size={13} />} disabled={!!busy || data.merge.files.length > 0}
                  label={busy === 'finishmerge' ? 'Finishing…' : data.merge.files.length ? `Resolve ${data.merge.files.length} more` : 'Finish merge and push'} onClick={() => sync('gitFinishMerge', 'finishmerge')} />
              </div>
            </section>
          )}
          {uncommitted.length > 0 && (
            <section className="cm-work">
              <div className="cm-work-head">
                <span className="cm-pulse" />
                <b>Not committed</b>
                <span className="cm-muted">{uncommitted.length} change{uncommitted.length === 1 ? '' : 's'} saved, not in git yet</span>
                <span className="cm-grow" />
                <button type="button" className="cm-link" onClick={() => setPicked(picked.length === uncommitted.length ? [] : uncommitted.map(u => u.changeId))}>{picked.length === uncommitted.length ? 'None' : 'All'}</button>
              </div>
              {(() => {
              const row = (u: Uncommitted, asLi: boolean) => {
                  const on = picked.includes(u.changeId);
                  const active = sel?.kind === 'work' && sel.changeIds.length === 1 && sel.changeIds[0] === u.changeId;
                  const Tag = asLi ? 'li' : 'div';
                  return (
                    <Tag key={u.changeId} className={`cm-work-row${active ? ' is-active' : ''}`} onClick={() => setSel({ kind: 'work', changeIds: [u.changeId] })}>
                      <span onClick={e => e.stopPropagation()}><CheckboxView size="sm" checked={on} accentColor="var(--dm-c-f59e0b)" onChange={c => setPicked(p => c ? [...p, u.changeId] : p.filter(x => x !== u.changeId))} /></span>
                      <FolderIcon size={13} className="cm-folder" />
                      <ChangeIdLabel id={u.changeId} static />
                      <span className="cm-grow" />
                      <span className="cm-files-mini">{['A', 'M', 'D'].map(s => { const n = u.files.filter(f => f.status === s || (s === 'M' && f.status === 'R')).length; return n ? <span key={s} className={`cm-mini cm-mini--${STATUS[s].cls}`}>{s}{n}</span> : null; })}</span>
                    </Tag>
                  );
              };
              return uncommitted.length >= VIRTUAL_FROM
                ? <VirtualizedListView items={uncommitted} itemHeight={WORK_ROW_H} height={Math.min(380, uncommitted.length * WORK_ROW_H)} className="cm-work-virtual"
                    renderItem={u => <div className="cm-work-vrow">{row(u, false)}</div>} />
                : <ul className="cm-work-list">{uncommitted.map(u => row(u, true))}</ul>;
              })()}
              <div className="cm-compose">
                <TextInputView size="md" width="fullWidth" value={message} placeholder="Commit message"
                  onChange={e => { setMessage(e.target.value); setMessageEdited(true); }}
                  onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commit(); }} />
                <div className="cm-compose-row">
                  <button type="button" className="cm-link" onClick={() => setSel({ kind: 'work', changeIds: picked.length ? picked : uncommitted.map(u => u.changeId) })}>Review all picked</button>
                  <span className="cm-grow" />
                  <ButtonView variant="primary" iconLeft={<CommitIcon size={13} />} disabled={!pickedItems.length || !message.trim() || !!busy}
                    label={busy === 'commit' ? 'Committing…' : `Commit ${pickedItems.length || ''} change${pickedItems.length === 1 ? '' : 's'}`} onClick={commit} />
                </div>
              </div>
            </section>
          )}
          {(data?.otherUncommitted?.length ?? 0) > 0 && (
            <div className="cm-other" title={(data?.otherUncommitted ?? []).map(f => f.path).join('\n')}>
              <WarningTriangleIcon size={12} />{data?.otherUncommitted?.length} other file{data?.otherUncommitted?.length === 1 ? '' : 's'} outside the change folders not committed (DMCR leaves those alone)
            </div>
          )}

          <div className="cm-tools">
            <SearchInputView size="md" value={query} onChange={setQuery} placeholder="Search message, sha, author or change" style={{ flex: 1 }} />
            <span className="cm-only"><CheckboxView size="sm" checked={onlyChanges} onChange={setOnlyChanges} label="Changes only" /></span>
          </div>

          <div className="cm-log" ref={logRef}>
            {rows.length > 0 ? (
              <VirtualizedListView
                items={rows}
                itemHeight={ROW_H}
                height={logHeight}
                overscan={6}
                className="cm-log-scroll"
                renderItem={({ c, day, last, adds, dels }) => {
                  const active = sel?.kind === 'commit' && sel.sha === c.sha;
                  const isHead = c.sha === head?.sha;
                  return (
                    <div className={`cm-commit${active ? ' is-active' : ''}${c.parents.length > 1 ? ' is-merge' : ''}`}
                      onClick={() => setSel({ kind: 'commit', sha: c.sha })} onMouseEnter={() => prefetch(c.sha)}>
                      <span className="cm-rail"><span className="cm-dot" />{!last && <span className="cm-line" />}</span>
                      <div className="cm-commit-main">
                        <div className="cm-commit-top">
                          <span className="cm-subject" title={c.subject}>{c.subject}</span>
                          {day && <span className="cm-day-chip">{day}</span>}
                        </div>
                        <div className="cm-commit-meta">
                          <span className="cm-sha">{c.short}</span>
                          {isHead && <span className="cm-ref cm-ref--head">HEAD</span>}
                          {c.refs.filter(r => !r.startsWith('HEAD') && !r.endsWith('/HEAD')).slice(0, 2).map(r => <span key={r} className="cm-ref">{r.replace('tag: ', '#')}</span>)}
                          <span className="cm-author">{c.author}</span>
                          <span className="cm-when" title={new Date(c.date).toLocaleString()}>{ago(c.date)}</span>
                          <span className="cm-grow" />
                          {(adds > 0 || dels > 0) && <span className="cm-delta"><em>+{adds}</em><i>−{dels}</i></span>}
                        </div>
                        <div className="cm-commit-changes">
                          {/* one change: its full name; several: number + project chips, the rest as +N */}
                          {c.changeIds.length === 1
                            ? <span className="cm-chg cm-chg--one"><ChangeIdLabel id={c.changeIds[0]} static /></span>
                            : c.changeIds.slice(0, c.changeIds.length > chipFit ? chipFit - 1 : chipFit).map(id => <span key={id} className="cm-chg"><ChangeIdLabel id={id} static compact /></span>)}
                          {c.changeIds.length > chipFit && <span className="cm-more" title={c.changeIds.join(', ')}>+{c.changeIds.length - chipFit + 1} more</span>}
                          {!c.changeIds.length && <span className="cm-nochg">{c.files.length} file{c.files.length === 1 ? '' : 's'}, no change folder</span>}
                        </div>
                      </div>
                    </div>
                  );
                }}
              />
            ) : <div className="cm-muted cm-pad">{loading ? '' : query || onlyChanges ? 'No commit matches.' : 'No commits yet.'}</div>}
          </div>
          <div className="cm-log-foot">
            <span>{commits.length} shown · {(data?.commits ?? []).length} loaded of {data?.totalCommits ?? 0}</span>
            {(data?.commits?.length ?? 0) < (data?.totalCommits ?? 0) && (
              <ButtonView variant="ghost" label={loading ? 'Loading…' : `Load ${Math.min(PAGE, (data?.totalCommits ?? 0) - (data?.commits?.length ?? 0))} more`} disabled={loading} onClick={loadMore} />
            )}
          </div>
        </div>

        {/* right: what is selected, file by file */}
        <div className="cm-right">
          {!sel && <div className="cm-center"><div className="cm-empty"><CommitIcon size={18} /><div><b>Pick a commit or a change</b><span>Its files and their diffs show here.</span></div></div></div>}

          {sel?.kind === 'conflict' && (() => {
            const f = conflicts?.files.find(x => x.path === sel.path);
            const open = !!data?.merge?.files.includes(sel.path);
            if (!f) return <PageLoader icon={<MergeIcon size={42} />} title="Reading the conflict" sub={sel.path} />;
            const resolve = (how: 'mine' | 'theirs' | 'text') => { setBusy('resolve'); postMsg({ type: 'gitResolveFile', payload: { path: f.path, how, text: how === 'text' ? handText : undefined } }); };
            return (
              <div className="cm-conflict" data-testid="cm-conflict">
                <div className="cm-detail-head">
                  <div className="cm-detail-title"><WarningTriangleIcon size={14} className="cm-merge-ico" />{f.path}</div>
                  <div className="cm-detail-meta">
                    <span className="cm-muted">{open ? 'Both sides changed the same lines: pick one, or merge them by hand' : 'Resolved: Finish merge commits it'}</span>
                    <span className="cm-grow" />
                    {open && handText === null && (
                      <>
                        <ButtonView variant="secondary" label={`Keep mine${f.mineBy ? ` (${f.mineBy})` : ''}`} disabled={!!busy} onClick={() => resolve('mine')} />
                        <ButtonView variant="secondary" label={`Take theirs${f.theirsBy ? ` (${f.theirsBy})` : ''}`} disabled={!!busy} onClick={() => resolve('theirs')} />
                        <ButtonView variant="ghost" label="Edit by hand" disabled={!!busy || !!f.deleted} onClick={() => setHandText(f.merged)} />
                      </>
                    )}
                    {open && handText !== null && (
                      <>
                        <ButtonView variant="ghost" label="Back" onClick={() => setHandText(null)} />
                        <ButtonView variant="primary" label="Use this text" disabled={!!busy || /^(<{7}|>{7}|={7})( |$)/m.test(handText)} title={/^(<{7}|>{7}|={7})( |$)/m.test(handText) ? 'Remove the <<<<<<< ======= >>>>>>> lines first' : ''} onClick={() => resolve('text')} />
                      </>
                    )}
                  </div>
                </div>
                {handText === null ? (
                  <>
                    <div className="cm-conflict-sides"><span>Theirs · {conflicts?.theirsLabel}{f.theirsBy ? ` · ${f.theirsBy}` : ''}{f.deleted === 'theirs' ? ' · deleted' : ''}</span><span>Mine · {conflicts?.mineLabel}{f.mineBy ? ` · ${f.mineBy}` : ''}{f.deleted === 'mine' ? ' · deleted' : ''}</span></div>
                    <div className="cm-editor-body"><DiffEditorView original={f.theirs} modified={f.mine} language={lang(f.path)} readOnly renderSideBySide height="100%" fontSize={12} /></div>
                  </>
                ) : (
                  <>
                    <div className="cm-conflict-sides"><span>The file with both sides between &lt;&lt;&lt;&lt;&lt;&lt;&lt; ======= &gt;&gt;&gt;&gt;&gt;&gt;&gt;: keep what you want, delete those lines</span></div>
                    <div className="cm-editor-body"><EditorView value={handText} onChange={v => setHandText(v)} language={lang(f.path) as 'sql'} height="100%" /></div>
                  </>
                )}
              </div>
            );
          })()}
          {sel?.kind === 'commit' && selCommit && (
            <div className="cm-detail-head">
              <div className="cm-detail-title">{selCommit.subject}</div>
              {selCommit.body && <pre className="cm-detail-body">{selCommit.body}</pre>}
              <div className="cm-detail-meta">
                <span className="cm-sha cm-sha--big">{selCommit.short}</span><Copy text={selCommit.sha} title="Copy the full commit id" />
                <span className="cm-avatar">{selCommit.author.slice(0, 1).toUpperCase()}</span>
                <span className="cm-author-big">{selCommit.author}</span>
                <span className="cm-when" title={selCommit.date}>{new Date(selCommit.date).toLocaleString()}</span>
                {selCommit.parents[0] && <span className="cm-parent">parent <code>{selCommit.parents[0].slice(0, 7)}</code></span>}
                <span className="cm-grow" />
                {selCommit.sha === head?.sha && data?.canUndo && (
                  confirmUndo
                    ? <span className="cm-confirm">Undo this commit? Its files go back to Not committed.
                        <ButtonView variant="danger" label={busy === 'undo' ? 'Undoing…' : 'Undo'} disabled={!!busy} onClick={() => { setBusy('undo'); postMsg({ type: 'gitUndoLastCommit', payload: { sha: selCommit.sha } }); }} />
                        <ButtonView variant="ghost" label="Keep" onClick={() => setConfirmUndo(false)} /></span>
                    : <ButtonView variant="ghost" iconLeft={<UndoIcon size={13} />} label="Undo commit" title="Not pushed yet: undo it and keep its files as not committed" onClick={() => setConfirmUndo(true)} />
                )}
              </div>
            </div>
          )}
          {sel?.kind === 'work' && (
            <div className="cm-detail-head cm-detail-head--work">
              <div className="cm-detail-title"><span className="cm-pulse" />Not committed</div>
              <div className="cm-detail-meta">
                <span className="cm-muted">Saved on disk, compared with the last commit</span>
                <span className="cm-grow" />
                {sel.changeIds.length === 1 && !picked.includes(sel.changeIds[0]) && <ButtonView variant="ghost" label="Pick for commit" onClick={() => setPicked(p => [...p, sel.changeIds[0]])} />}
              </div>
            </div>
          )}

          {sel && changeIdsInSel.length > 0 && (
            <div className="cm-detail-changes">
              {changeIdsInSel.slice(0, CHIPS_MAX).map(id => <span key={id} className="cm-chg"><ChangeIdLabel id={id} /></span>)}
              {changeIdsInSel.length > CHIPS_MAX && <span className="cm-muted">+{changeIdsInSel.length - CHIPS_MAX} more</span>}
              {sel?.kind === 'work' && changeIdsInSel.length > REVIEW_MAX && <span className="cm-review-note">Files of the first {REVIEW_MAX} shown: pick fewer, or click one change on the left, to see the rest</span>}
              <button type="button" className="cm-link" onClick={() => openChanges(changeIdsInSel, `${changeIdsInSel.length} change${changeIdsInSel.length === 1 ? '' : 's'}`)}>Open the change files</button>
            </div>
          )}

          {sel && sel.kind !== 'conflict' && (
            <div className="cm-diff">
              <div className="cm-files">
                <div className="cm-files-head">{diffLoading && !files.length ? 'Loading files…' : `${files.length} file${files.length === 1 ? '' : 's'}`}</div>
                {diffLoading && !files.length && [0, 1, 2, 3, 4].map(i => <div key={i} className="cm-file-skel"><SkeletonView variant="text" width={170 - i * 14} height={12} /><SkeletonView variant="text" width={110} height={10} /></div>)}
                {files.map(f => {
                  const st = selCommit?.files.find(x => x.path === f.path);
                  return (
                    <button key={f.path} type="button" className={`cm-file${f.path === file ? ' is-active' : ''}`} onClick={() => setFile(f.path)} title={f.path}>
                      <FileStatus s={f.status} />
                      <FileTextIcon size={12} className="cm-file-ico" />
                      <span className="cm-file-name">{fileName(f.path)}</span>
                      <span className="cm-file-dir">{f.changeId || fileDir(f.path)}</span>
                      {st && (st.adds > 0 || st.dels > 0) && <span className="cm-delta cm-delta--sm"><em>+{st.adds}</em><i>−{st.dels}</i></span>}
                    </button>
                  );
                })}
              </div>
              <div className="cm-editor">
                {cur && (
                  <div className="cm-editor-head">
                    <FileStatus s={cur.status} />
                    <code className="cm-editor-path">{cur.path}</code>
                    <Copy text={cur.path} title="Copy the path" />
                    <span className="cm-grow" />
                    {oneSided && <span className="cm-muted">{cur.before ? 'deleted file' : 'new file'}</span>}
                    {!oneSided && <SegmentedControlView size="md" variant="rounded" value={layout} onChange={v => setLayout(v as 'side' | 'inline')}
                      options={[{ value: 'side', label: 'Side by side' }, { value: 'inline', label: 'Inline' }]} />}
                  </div>
                )}
                <div className="cm-editor-body">
                  {cur?.binary && <div className="cm-pad cm-muted">Binary file: no text diff.</div>}
                  {/* a new or deleted file has one side: just its text. A diff would draw the empty side as one removed line */}
                  {cur && !cur.binary && oneSided && <EditorView value={cur.before || cur.after} language={lang(cur.path) as 'sql'} readOnly height="100%" fontSize={12} />}
                  {/* one editor for every other file: its text is swapped in place, never remounted */}
                  {cur && !cur.binary && (
                    <div style={{ height: '100%', display: oneSided ? 'none' : undefined }}>
                      <DiffEditorView original={oneSided ? '' : cur.before} modified={oneSided ? '' : cur.after} language={lang(cur.path)}
                        readOnly renderSideBySide={sideBySide} height="100%" fontSize={12} />
                    </div>
                  )}
                  {!cur && !diffLoading && <div className="cm-pad cm-muted">No file changes.</div>}
                  {diffLoading && (
                    <div className="cm-editor-loading">
                      <PageLoader icon={<CommitIcon size={42} />} title={sel?.kind === 'commit' ? `Reading ${selCommit?.short ?? 'the commit'}` : 'Reading the changed files'} />
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      {['branch', 'pull', 'push', 'bringin', 'mergeinto', 'finishmerge', 'abort'].includes(busy) && <div className="cm-busy"><LoaderView variant="spinner" size="sm" /></div>}
    </div>
  );
}
