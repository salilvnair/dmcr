import { useEffect, useMemo, useRef, useState } from 'react';
import { ButtonView, ModalView, SelectInputView, TextInputView, LoaderView, DiffEditorView, EditorView, SegmentedControlView, CheckIcon, MergeIcon, CheckCircleIcon, WarningTriangleIcon, ArrowRightIcon, EyeIcon, BranchIcon , GithubMarkIcon } from '@salilvnair/dui';
import { PrismLight as SyntaxHighlighter } from 'react-syntax-highlighter';
import sqlLang from 'react-syntax-highlighter/dist/esm/languages/prism/sql';
import { vscDarkPlus } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { postMsg } from '../../vscode';
import { ChangeIdLabel, WarnText } from '../runner/views/ChangeIdLabel';
import { shown, type Conflict, type MergeChunk, type MergeSql } from './conflictTypes';
import './Conflicts.css';

SyntaxHighlighter.registerLanguage('sql', sqlLang);

type Pick = 'ours' | 'theirs' | 'both';
type SelfCheck = { status: 'passed' | 'failed' | 'skipped'; message: string; error?: string; env?: string; ms: number };

/** `marks`: the lines (by index) to highlight, e.g. the lines of a conflict side the other side does not have. */
function Code({ lines, tone, empty, marks }: { lines: string[]; tone?: 'ours' | 'theirs' | 'result' | 'muted'; empty?: string; marks?: Set<number> }) {
  if (!lines.length) return <div className={`mg-code mg-code--empty mg-code--${tone ?? 'muted'}`}>{empty ?? 'no lines'}</div>;
  return (
    <div className={`mg-code mg-code--${tone ?? 'muted'}`}>
      <SyntaxHighlighter language="sql" style={vscDarkPlus} wrapLongLines wrapLines={!!marks}
        lineProps={marks ? (n: number) => ({ className: marks.has(n - 1) ? 'mg-line mg-line--diff' : 'mg-line' }) : undefined}
        customStyle={{ margin: 0, padding: '6px 10px', background: 'transparent', fontSize: 12, lineHeight: 1.55, overflow: 'hidden', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
        codeTagProps={{ style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }}>
        {lines.join('\n')}
      </SyntaxHighlighter>
    </div>
  );
}

/** The lines of `a` (by index) the other side does not have, ignoring indentation: what to highlight in a hunk. */
function onlyIn(a: string[], b: string[]): Set<number> {
  const key = (l: string) => l.trim().replace(/\s+/g, ' ');
  const other = new Set(b.map(key));
  return new Set(a.flatMap((l, i) => (other.has(key(l)) ? [] : [i])));
}

/** `lines` without the indentation every line of both sides has (display only, so narrow columns do not wrap). */
function dedent(lines: string[], other: string[]): string[] {
  const ind = [...lines, ...other].filter(l => l.trim()).map(l => l.length - l.trimStart().length);
  const cut = ind.length ? Math.min(...ind) : 0;
  return lines.map(l => l.slice(Math.min(cut, l.length - l.trimStart().length)));
}

/** Unchanged lines; a long stretch shows its first and last lines and folds the middle. */
function Stable({ lines }: { lines: string[] }) {
  const [openAll, setOpenAll] = useState(false);
  if (lines.length <= 8 || openAll) return <div className="mg-stable"><Code lines={lines} /></div>;
  return (
    <div className="mg-stable">
      <Code lines={lines.slice(0, 3)} />
      <ButtonView variant="ghost" width="fullWidth" color="var(--dm-c-94a3b8)" label={`${lines.length - 5} unchanged lines`} onClick={() => setOpenAll(true)} />
      <Code lines={lines.slice(-2)} />
    </div>
  );
}

/**
 * One conflict, the same for a function hunk and a data row: open, both sides side by side with
 * Accept buttons (like VS Code's merge editor); resolved, one line saying what was taken, the chosen
 * lines, and Change to reopen it. `byHand`: no pick, but the result was edited so it has no markers.
 */
function ConflictBox({ title, n, total, pick, byHand, allowBoth, ours, theirs, oursLabel, theirsLabel, oursName, theirsName, base, onPick }: {
  title: string; n: number; total: number; pick?: Pick; byHand?: boolean; allowBoth: boolean;
  ours: string[]; theirs: string[]; oursLabel: string; theirsLabel: string; oursName: string; theirsName: string; base?: string[];
  onPick: (p: Pick | undefined) => void;
}) {
  if (pick || byHand) {
    const chosen = pick === 'ours' ? ours : pick === 'theirs' ? theirs : pick === 'both' ? [...ours, ...theirs] : [];
    const what = pick === 'ours' ? `Accepted ${oursName}` : pick === 'theirs' ? `Accepted ${theirsName}` : pick === 'both' ? 'Accepted both' : 'Resolved by hand in the Result';
    return (
      <div className="mg-hunk is-picked">
        <div className="mg-hunk-head"><CheckCircleIcon size={13} /><b>{title}</b><span>{n} of {total}</span><span className={`mg-picked mg-picked--${pick ?? 'hand'}`}>{what}</span>
          <span className="mg-hunk-actions"><ButtonView variant="ghost" label="Change" onClick={() => onPick(undefined)} /></span>
        </div>
        {chosen.length > 0 && <Code lines={dedent(chosen, [])} tone={pick === 'both' ? 'result' : pick} />}
      </div>
    );
  }
  return (
    <div className="mg-hunk">
      <div className="mg-hunk-head"><WarningTriangleIcon size={13} /><b>{title}</b><span>{n} of {total}</span>
        <span className="mg-hunk-actions">
          {(allowBoth ? ['ours', 'theirs', 'both'] as Pick[] : ['ours', 'theirs'] as Pick[]).map(p => (
            <ButtonView key={p} variant="primary" accentColor={SOLID[p]} label={p === 'ours' ? `Accept ${oursName}` : p === 'theirs' ? `Accept ${theirsName}` : 'Accept both'} onClick={() => onPick(p)} />
          ))}
        </span>
      </div>
      <div className="mg-sidebyside">
        <div className="mg-sidebox">
          <span className="mg-sidebox-label mg-sidebox-label--ours">{oursLabel}</span>
          <Code lines={dedent(ours, theirs)} tone="ours" empty="(removed)" marks={onlyIn(ours, theirs)} />
        </div>
        <div className="mg-sidebox">
          <span className="mg-sidebox-label mg-sidebox-label--theirs">{theirsLabel}</span>
          <Code lines={dedent(theirs, ours)} tone="theirs" empty="(removed)" marks={onlyIn(theirs, ours)} />
        </div>
      </div>
      {base && base.length > 0 && <details className="mg-basebox"><summary>merge base</summary><Code lines={base} /></details>}
    </div>
  );
}

/** Builds the result from the chunks and the picks; an unpicked conflict keeps git's markers. */
function buildResult(chunks: MergeChunk[], picks: Record<number, Pick>, oursLabel: string, theirsLabel: string): string {
  return chunks.flatMap((c, i) => {
    if (c.kind !== 'conflict') return c.lines;
    const p = picks[i];
    if (p === 'ours') return c.ours;
    if (p === 'theirs') return c.theirs;
    if (p === 'both') return [...c.ours, ...c.theirs];
    return [`<<<<<<< ${oursLabel}`, ...c.ours, '=======', ...c.theirs, `>>>>>>> ${theirsLabel}`];
  }).join('\n');
}

// the two sides in VS Code's merge colors: current (B, deploys first) teal, incoming (A) blue
const TINT = { ours: 'var(--dm-c-4fd1b8)', theirs: 'var(--dm-c-5cb2ff)', both: 'var(--dm-c-c4a5f7)' } as const;
// solid, muted fills like the Deploy button (white text): one shade per side
const SOLID = { ours: 'var(--dm-c-2e8b7a)', theirs: 'var(--dm-c-2f72b5)', both: 'var(--dm-c-7c4dce)' } as const;
const SQL_TABS = [{ value: 'deploy', label: 'deploy.sql' }, { value: 'verify', label: 'verify.sql' }, { value: 'revert', label: 'revert.sql' }];
const hasMarkers = (t: string) => /^(<{7}|={7}|>{7})( |$)/m.test(t);
// no visible scrollbars: the wheel / trackpad scrolls, lines wrap
const MONACO_OPTS = { scrollbar: { vertical: 'hidden' as const, horizontal: 'hidden' as const, verticalScrollbarSize: 0, horizontalScrollbarSize: 0 }, wordWrap: 'on' as const, minimap: false, scrollBeyondLastLine: false };
// result editors keep CodeLens on (the Accept links): dui re-applies its options when the value changes
const MERGE_OPTS = { ...MONACO_OPTS, codeLens: true };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tidyDiff = (ed: any) => ed?.updateOptions?.({ scrollbar: { vertical: 'hidden', horizontal: 'hidden', verticalScrollbarSize: 0, horizontalScrollbarSize: 0 }, wordWrap: 'on', diffWordWrap: 'on', minimap: { enabled: false }, renderOverviewRuler: false, scrollBeyondLastLine: false });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MonacoEditor = any;
type Side = 'ours' | 'theirs' | 'both';
/**
 * Conflict markers in the result, the way VS Code shows them: the current (B, deploys first) block in teal,
 * the incoming (A) block in blue, a label after each marker line, and CodeLens actions above each conflict
 * (Accept B | Accept A | Accept both) that pick the side for that hunk.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function markerDecorations(editor: MonacoEditor, monaco: any, ids: { current: string[] }, labels: { ours: string; theirs: string; short?: boolean }, onAccept: { current: (k: number, side: Side) => void }, allowBoth = true) {
  const paint = () => {
    const lines = (editor.getModel()?.getValue() ?? '').split('\n');
    const decos: unknown[] = [];
    let zone: 'ours' | 'theirs' | null = null;
    lines.forEach((l: string, i: number) => {
      const n = i + 1;
      const line = (cls: string, after?: string) => decos.push({ range: new monaco.Range(n, 1, n, l.length + 1), options: { isWholeLine: true, className: cls, ...(after ? { after: { content: after, inlineClassName: 'mg-dec-label' } } : {}) } });
      if (/^<{7}( |$)/.test(l)) { zone = 'ours'; line("mg-dec-head--ours", "  (Current Change)"); }
      else if (/^={7}$/.test(l) && zone) { zone = 'theirs'; line('mg-dec-sep'); }
      else if (/^>{7}( |$)/.test(l)) { zone = null; line("mg-dec-head--theirs", "  (Incoming Change)"); }
      else if (zone) line(zone === 'ours' ? 'mg-dec-ours' : 'mg-dec-theirs');
    });
    ids.current = editor.deltaDecorations(ids.current, decos);
  };
  paint();
  editor.onDidChangeModelContent(paint);

  // CodeLens above each <<<<<<< line, scoped to this editor's model
  editor.updateOptions({ codeLens: true }); // dui turns CodeLens off by default
  const cmd = editor.addCommand(0, (_: unknown, k: number, side: Side) => onAccept.current(k, side));
  // the lenses follow the text: after a pick the remaining blocks get their Accept links again
  const changed = new monaco.Emitter();
  editor.onDidChangeModelContent(() => changed.fire(undefined));
  const provider = monaco.languages.registerCodeLensProvider('sql', {
    onDidChange: changed.event,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    provideCodeLenses: (model: any) => {
      if (model !== editor.getModel()) return { lenses: [], dispose: () => {} };
      const lenses: unknown[] = [];
      let k = 0;
      model.getLinesContent().forEach((l: string, i: number) => {
        if (!/^<{7}( |$)/.test(l)) return;
        const range = new monaco.Range(i + 1, 1, i + 1, 1);
        lenses.push({ range, command: { id: cmd, title: `Accept ${labels.short ? labels.ours : labels.ours.split(' ')[0]}`, arguments: [k, 'ours'] } });
        lenses.push({ range, command: { id: cmd, title: `Accept ${labels.short ? labels.theirs : labels.theirs.split(' ')[0]}`, arguments: [k, 'theirs'] } });
        if (allowBoth) lenses.push({ range, command: { id: cmd, title: 'Accept both', arguments: [k, 'both'] } });
        k++;
      });
      return { lenses, dispose: () => {} };
    },
    resolveCodeLens: (_m: unknown, lens: unknown) => lens,
  });
  editor.onDidDispose(() => { provider.dispose(); changed.dispose(); });
}

export function MergeEditor({ conflict: c, dbaName, onClose, onDone }: { conflict: Conflict; dbaName: string; onClose: () => void; onDone: (changeId: string) => void }) {
  // the sides by project; both in one project (two DBAs): by project and change number, so the buttons differ
  const sameProject = c.ours.project === c.theirs.project;
  const oursName = sameProject ? `${c.ours.project} · ${c.ours.changeId.slice(0, 3)}` : c.ours.project;
  const theirsName = sameProject ? `${c.theirs.project} · ${c.theirs.changeId.slice(0, 3)}` : c.theirs.project;
  const oursLabel = `${c.ours.changeId} (${c.ours.project})`;
  const theirsLabel = `${c.theirs.changeId} (${c.theirs.project})`;
  const chunks = c.merge?.chunks ?? [];
  const [picks, setPicks] = useState<Record<number, Pick>>({});
  const [rowPicks, setRowPicks] = useState<Record<string, 'ours' | 'theirs' | undefined>>({});
  const auto = useMemo(() => buildResult(chunks, picks, oursLabel, theirsLabel), [chunks, picks, oursLabel, theirsLabel]);
  const [result, setResult] = useState(auto);
  const [edited, setEdited] = useState(false);
  useEffect(() => { if (!edited) setResult(auto); }, [auto, edited]);
  const [project, setProject] = useState(c.theirs.project);
  const [preview, setPreview] = useState<{ sql?: MergeSql; error?: string; loading?: boolean } | null>(null);
  const [tab, setTab] = useState<'deploy' | 'verify' | 'revert'>('deploy');
  const [creating, setCreating] = useState(false);
  type MergeCommit = { ok: boolean; committed?: boolean; hash?: string; error?: string; message?: string; folderRel: string };
  const [created, setCreated] = useState<{ changeId?: string; error?: string; selfCheck?: SelfCheck; commit?: MergeCommit } | null>(null);
  const [committing, setCommitting] = useState(false);
  const [keepOrder, setKeepOrder] = useState<{ note: string } | null>(null);
  const decoIds = useRef<string[]>([]);
  // CodeLens 'Accept ...' in the result editor: k-th conflict block -> that hunk's pick
  const onAccept = useRef<(k: number, side: Side) => void>(() => {});

  const mergeable = c.kind === 'definition' && /^(function|view):/.test(c.key) || c.kind === 'data';
  const conflictIdx = chunks.map((ch, i) => (ch.kind === 'conflict' ? i : -1)).filter(i => i >= 0);
  const open = c.kind === 'definition' ? (hasMarkers(result) ? conflictIdx.filter(i => !picks[i]).length || 1 : 0)
    : c.kind === 'data' ? (c.rows?.length ? c.rows.filter(r => !rowPicks[r.key] && !rowPicks['*']).length : rowPicks['*'] ? 0 : 1) : 0;
  const input = c.kind === 'definition' ? { result } : { picks: rowPicks };

  useEffect(() => {
    const h = (e: MessageEvent) => {
      const m = e.data as { type?: string; payload?: { conflictId?: string; sql?: MergeSql; error?: string; changeId?: string; selfCheck?: SelfCheck; commit?: MergeCommit; requestId?: string; ok?: boolean; committed?: boolean; commitHash?: string } };
      if (m?.type !== 'commitResult' && m?.payload?.conflictId !== c.id) return;
      if (!m?.payload) return;
      if (m.type === 'mergeChangePreview') setPreview({ sql: m.payload.sql, error: m.payload.error });
      if (m.type === 'commitResult' && m.payload?.requestId === 'merge-commit') {
        setCommitting(false);
        const pl = m.payload;
        setCreated(prev => (prev ? { ...prev, commit: { ok: !!pl.ok, committed: pl.committed, hash: pl.commitHash, error: pl.error, folderRel: prev.commit?.folderRel ?? '' } } : prev));
        return;
      }
      if (m.type === 'mergeChangeCreated') {
        setCreating(false);
        setCreated({ changeId: m.payload.changeId, error: m.payload.error, selfCheck: m.payload.selfCheck, commit: m.payload.commit });
        if (m.payload.changeId) onDone(m.payload.changeId);
      }
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, [c.id, onDone]);

  const runPreview = () => { setPreview({ loading: true }); postMsg({ type: 'previewMergeChange', payload: { conflictId: c.id, input } }); };
  const create = () => { setCreating(true); setCreated(null); postMsg({ type: 'createMergeChange', payload: { conflictId: c.id, input, project, requestedBy: dbaName } }); };

  onAccept.current = (k, side) => { const i = conflictIdx.filter(x => !picks[x])[k]; if (i !== undefined) { setEdited(false); setPicks(prev => ({ ...prev, [i]: side })); } };
  const statusTone = c.status === 'auto' ? 'auto' : 'conflict';
  // the hunks / rows when there is something to merge, else the two sides' diff
  const leftTab: 'work' | 'diff' = mergeable ? 'work' : 'diff';
  const [rightTab, setRightTab] = useState<'result' | 'change'>('result');
  useEffect(() => { if (preview?.sql || preview?.error) setRightTab('change'); }, [preview]);
  const changeSql = preview?.sql ? (tab === 'deploy' ? preview.sql.deploySql : tab === 'verify' ? preview.sql.verifySql : preview.sql.revertSql) : '';

  const hunks = (
    <div className="mg-chunks">
      {chunks.map((ch, i) => ch.kind === 'stable' ? (
        <Stable key={i} lines={ch.lines} />
      ) : ch.kind === 'conflict' ? (
        <ConflictBox key={i} title="Conflict" n={conflictIdx.indexOf(i) + 1} total={conflictIdx.length} pick={picks[i]} byHand={!picks[i] && edited && !hasMarkers(result)} allowBoth
          ours={ch.ours} theirs={ch.theirs} base={ch.base} oursName={oursName} theirsName={theirsName}
          oursLabel={`${c.ours.project} · ${c.ours.changeId.slice(0, 3)}`} theirsLabel={`${c.theirs.project} · ${c.theirs.changeId.slice(0, 3)}`}
          onPick={p => { setEdited(false); setPicks(prev => { const n = { ...prev }; if (p) n[i] = p; else delete n[i]; return n; }); }} />
      ) : (
        <div key={i} className={`mg-auto mg-auto--${ch.kind}`}>
          <span className="mg-auto-tag">{ch.kind === 'both' ? 'same change on both sides' : `only ${ch.kind === 'ours' ? oursName : theirsName} changed this: taken`}</span>
          <Code lines={ch.lines} tone={ch.kind === 'theirs' ? 'theirs' : 'ours'} empty="(lines removed)" />
        </div>
      ))}
    </div>
  );

  const rowLabel = (side: 'ours' | 'theirs') => `${side === 'ours' ? c.ours.project : c.theirs.project} · ${(side === 'ours' ? c.ours : c.theirs).changeId.slice(0, 3)}`;
  const rows = c.kind === 'data' && (c.rows?.length ? (
    <div className="mg-chunks">
      <div className="mg-data-bulk">
        <span><b>{c.table}.{c.column}</b> · key <code>{c.keyColumn}</code> · {c.rows.length} conflicting row{c.rows.length === 1 ? '' : 's'}</span>
        <ButtonView variant="primary" accentColor={SOLID.ours} label={`All ${oursName}`} onClick={() => setRowPicks(Object.fromEntries(c.rows!.map(r => [r.key, 'ours'])))} />
        <ButtonView variant="primary" accentColor={SOLID.theirs} label={`All ${theirsName}`} onClick={() => setRowPicks(Object.fromEntries(c.rows!.map(r => [r.key, 'theirs'])))} />
      </div>
      {c.rows.map((r, k) => (
        <ConflictBox key={r.key} title={`Row ${c.keyColumn} = ${r.key}`} n={k + 1} total={c.rows!.length} pick={rowPicks[r.key]} allowBoth={false}
          ours={[`${c.column} = ${r.ours ?? 'NULL'}`]} theirs={[`${c.column} = ${r.theirs ?? 'NULL'}`]} oursName={oursName} theirsName={theirsName}
          oursLabel={rowLabel('ours')} theirsLabel={rowLabel('theirs')}
          onPick={p => setRowPicks(prev => ({ ...prev, [r.key]: p === 'ours' || p === 'theirs' ? p : undefined }))} />
      ))}
    </div>
  ) : (
    <div className="mg-chunks">
      <div className="mg-data-bulk"><span><b>{c.table}.{c.column}</b> on {c.rowsText}: the rows cannot be listed from the SQL; pick whose values win where both write</span></div>
      <ConflictBox title="Where both write" n={1} total={1} pick={rowPicks['*']} allowBoth={false}
        ours={[`${c.column} = ${c.oursExpr ?? ''}`]} theirs={[`${c.column} = ${c.theirsExpr ?? ''}`]} oursName={oursName} theirsName={theirsName}
        oursLabel={rowLabel('ours')} theirsLabel={rowLabel('theirs')}
        onPick={p => setRowPicks(p === 'ours' || p === 'theirs' ? { '*': p } : {})} />
    </div>
  ));

  /**
   * data: the merged values, one line per row; a row not picked yet is a git conflict block (B over A),
   * with Accept B | Accept A above it, in Monaco like a function's result
   */
  const rowLine = (key: string, v: string | undefined) => `${c.keyColumn} = '${key}'  ->  ${c.column} = ${v ?? 'NULL'}`;
  const oursTag = `${c.ours.project} · ${c.ours.changeId.slice(0, 3)}`, theirsTag = `${c.theirs.project} · ${c.theirs.changeId.slice(0, 3)}`;
  const dataResultText = c.kind !== 'data' ? '' : c.rows?.length
    ? [`-- ${c.table}.${c.column} after the merge (rows by ${c.keyColumn})`, ...c.rows.flatMap(r => {
        const p = rowPicks[r.key];
        return p ? [`${rowLine(r.key, p === 'ours' ? r.ours : r.theirs)}   -- from ${rowLabel(p)}`]
          : [`<<<<<<< ${oursTag}`, rowLine(r.key, r.ours), '=======', rowLine(r.key, r.theirs), `>>>>>>> ${theirsTag}`];
      })].join('\n')
    : rowPicks['*'] ? `-- where both write ${c.table}.${c.column}:\n${c.column} = ${rowPicks['*'] === 'ours' ? c.oursExpr : c.theirsExpr}   -- from ${rowLabel(rowPicks['*'])}`
      : [`-- where both write ${c.table}.${c.column}`, `<<<<<<< ${oursTag}`, `${c.column} = ${c.oursExpr ?? ''}`, '=======', `${c.column} = ${c.theirsExpr ?? ''}`, `>>>>>>> ${theirsTag}`].join('\n');
  // CodeLens in the rows result: k-th open block -> that row's pick
  const onAcceptRow = useRef<(k: number, side: Side) => void>(() => {});
  onAcceptRow.current = (k, side) => {
    if (side === 'both') return;
    if (!c.rows?.length) { setRowPicks({ '*': side }); return; }
    const r = c.rows.filter(x => !rowPicks[x.key])[k];
    if (r) setRowPicks(prev => ({ ...prev, [r.key]: side }));
  };
  const rowDecoIds = useRef<string[]>([]);

  return (
    <ModalView open size="xxl" className="mg-modal" height="95vh" maxHeight="95vh" onClose={onClose} headerColor={c.status === 'auto' ? 'var(--dm-c-22c55e)' : 'var(--dm-c-f59e0b)'}
      headerIcon={<MergeIcon size={18} />}
      title={<span className="mg-title">Merge <code>{c.object}</code><span className={`mg-label mg-label--${statusTone}`}>{c.label}</span></span>}
      subtitle={c.summary}
      bodyStyle={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, overflow: 'hidden' }}
      footerLeft={!created?.changeId && (keepOrder ? (
        <span className="mg-keep">
          <TextInputView value={keepOrder.note} placeholder="Why the deploy order is right (recorded)" onChange={e => setKeepOrder({ note: e.target.value })} />
          <ButtonView variant="secondary" label={`Keep: ${theirsName} wins`} disabled={!keepOrder.note.trim()}
            onClick={() => { postMsg({ type: 'keepConflictOrder', payload: { conflictId: c.id, note: keepOrder.note } }); onClose(); }} />
          <ButtonView variant="ghost" label="Cancel" onClick={() => setKeepOrder(null)} />
        </span>
      ) : (
        <span className="mg-foot-left">
          {!(c.hotfix && (c.kind === 'definition' || c.kind === 'data')) && <ButtonView variant="ghost" iconLeft={<BranchIcon size={13} />} label="Keep the deploy order instead"
            title={`No merge change: ${c.theirs.project} deploys later and its version stays. The decision is recorded in conflicts.json.`} onClick={() => setKeepOrder({ note: '' })} />}
          {mergeable && (
            <span className="mg-project">
              <span>Merge change goes to</span>
              <span style={{ width: 210 }}>
                <SelectInputView size="md" width="100%" value={project} onChange={setProject}
                  options={[...new Set([c.theirs.project, c.ours.project])].map(p => ({ value: p, label: p === c.theirs.project ? `${p} · later release` : p }))} />
              </span>
            </span>
          )}
        </span>
      ))}
      footerRight={<>
        <ButtonView variant="ghost" label={created?.changeId ? 'Close' : 'Cancel'} onClick={onClose} />
        {mergeable && !created?.changeId && <>
          <ButtonView variant="secondary" iconLeft={<EyeIcon size={13} />} label="Preview merge change" disabled={open > 0} title={open ? 'Resolve every conflict first' : undefined} onClick={runPreview} />
          <ButtonView variant="primary" iconLeft={<MergeIcon size={13} />} label={creating ? 'Round-trip test…' : 'Create merge change'} loading={creating} disabled={open > 0 || creating}
            title={open ? 'Resolve every conflict first' : 'Writes a new change after both sides; it is test-run (deploy, verify, revert, rolled back) before it is saved'} onClick={create} />
        </>}
      </>}>

      {/* who is who */}
      <div className="mg-sides">
        <div className="mg-side mg-side--ours"><span className="mg-side-tag">1</span><ChangeIdLabel id={c.ours.changeId} /><span className="mg-side-rel">{c.ours.release} · deploys first</span></div>
        <ArrowRightIcon size={14} />
        <div className="mg-side mg-side--theirs"><span className="mg-side-tag">2</span><ChangeIdLabel id={c.theirs.changeId} /><span className="mg-side-rel">{c.theirs.release} · deploys later, wins today</span></div>
        {c.kind === 'definition' && <span className="mg-base">{c.base ? <>merge base <ChangeIdLabel id={c.base.changeId} /></> : 'no common base: both added it'}</span>}
      </div>

      {created?.changeId && (
        <div className="mg-banner mg-banner--ok"><CheckCircleIcon size={16} /><span>Merge change <ChangeIdLabel id={created.changeId} /> saved{created.selfCheck ? ` · round trip ${created.selfCheck.status}${created.selfCheck.env ? ` on ${created.selfCheck.env}` : ''}${created.selfCheck.status === 'skipped' ? ` (${created.selfCheck.message.replace(/\.$/, '')})` : ''}` : ''}{created.commit?.ok ? ` · ${created.commit.message ?? `committed${created.commit.hash ? ` ${created.commit.hash.slice(0, 7)}` : ''}`}` : ''}. It requires both sides, so it always deploys after them.</span>
          {created.commit && !created.commit.ok && (
            <span className="mg-commit-retry">
              <span className="mg-commit-err">Not committed: {created.commit.error}</span>
              <ButtonView variant="secondary" iconLeft={<GithubMarkIcon size={13} />} label={committing ? 'Committing…' : 'Commit'} loading={committing} disabled={committing}
                onClick={() => { setCommitting(true); postMsg({ type: 'manualCommitAndPush', payload: { folderRel: created.commit!.folderRel, requestId: 'merge-commit', message: `feat(dmcr): add merge change ${created.changeId}` } }); }} />
            </span>
          )}
        </div>
      )}
      {created?.error && <div className="mg-banner mg-banner--bad"><WarningTriangleIcon size={16} /><span><WarnText text={created.error} />{created.selfCheck?.error && <pre className="mg-err">{created.selfCheck.error}</pre>}</span></div>}
      {!mergeable && (
        <div className="mg-banner mg-banner--warn"><WarningTriangleIcon size={16} /><span>A merge change cannot fix this one: the second change fails or undoes the first when it deploys. Edit one side (it must not be applied anywhere yet), or keep the deploy order and record why.</span></div>
      )}

      <div className={`mg-main${mergeable ? '' : ' mg-main--one'}`}>
        {/* left: what each side did */}
        <div className="mg-pane">
          <div className="mg-pane-tabs">
            {mergeable
              ? <span className="mg-pane-title"><MergeIcon size={12} />{c.kind === 'data' ? 'Rows' : 'Hunks'}</span>
              : <span className="mg-pane-title">{oursName} vs {theirsName}</span>}
            {mergeable && <span className={`mg-count${open ? ' is-open' : ''}`}>{open ? `${open} to ${c.kind === 'data' ? 'pick' : 'decide'}` : c.kind === 'data' ? 'all picked' : 'all decided'}</span>}
          </div>
          <div className={`mg-pane-body${leftTab === 'diff' ? ' mg-pane-body--fill' : ''}`}>
            {leftTab === 'diff'
              ? <DiffEditorView original={c.ours.text} modified={c.theirs.text} language="sql" readOnly renderSideBySide={!mergeable} wordWrap height="100%" fontSize={12} onMount={ed => tidyDiff(ed)} />
              : c.kind === 'definition' ? hunks : rows}
          </div>
        </div>

        {/* right: the result */}
        {mergeable && (
          <div className="mg-pane mg-pane--result">
            <div className="mg-pane-tabs">
              <SegmentedControlView size="md" variant="rounded" accentColor="var(--dm-c-22c55e)" value={rightTab} onChange={v => setRightTab(v as 'result' | 'change')}
                options={[{ value: 'result', label: 'Result' }, ...(preview ? [{ value: 'change', label: preview.sql?.changeName ?? 'Merge change', icon: <MergeIcon size={12} /> }] : [])]} />
              {rightTab === 'result' && <span className={`mg-count${open ? ' is-open' : ' is-ok'}`}>{c.kind === 'data' ? (open ? `${open} unpicked` : 'merged') : hasMarkers(result) ? 'has conflict markers' : edited ? 'edited by hand' : 'merged'}</span>}
              {rightTab === 'result' && edited && <span className="mg-subtabs"><ButtonView variant="ghost" color="var(--dm-c-818cf8)" label="Rebuild from the picks" onClick={() => setEdited(false)} /></span>}
              {rightTab === 'change' && preview?.sql && <span className="mg-subtabs"><SegmentedControlView size="md" variant="rounded" accentColor="var(--dm-c-6366f1)" value={tab} onChange={v => setTab(v as 'deploy' | 'verify' | 'revert')} options={SQL_TABS} /></span>}
            </div>
            <div className="mg-pane-body mg-pane-body--fill">
              {rightTab === 'change' ? (
                preview?.loading ? <LoaderView variant="dots" label="Building" center />
                  : preview?.error ? <div className="mg-banner mg-banner--bad"><WarningTriangleIcon size={16} /><span>{preview.error}</span></div>
                  : <EditorView key={tab} value={changeSql} language="sql" readOnly height="100%" fontSize={12} editorOptions={MONACO_OPTS} />
              ) : c.kind === 'definition' ? (
                <EditorView value={result} language="sql" height="100%" fontSize={12} editorOptions={MERGE_OPTS}
                  onChange={v => { if (v !== result) { setEdited(true); setResult(v); } }}
                  onEditorMount={(ed, mon) => markerDecorations(ed, mon, decoIds, { ours: `${c.ours.project} · ${c.ours.changeId.slice(0, 3)}`, theirs: `${c.theirs.project} · ${c.theirs.changeId.slice(0, 3)}`, short: sameProject }, onAccept)} />
              ) : (
                <EditorView value={dataResultText} language="sql" readOnly height="100%" fontSize={12} editorOptions={MERGE_OPTS}
                  onEditorMount={(ed, mon) => markerDecorations(ed, mon, rowDecoIds, { ours: oursTag, theirs: theirsTag, short: sameProject }, onAcceptRow, false)} />
              )}
            </div>
          </div>
        )}
      </div>
    </ModalView>
  );
}
