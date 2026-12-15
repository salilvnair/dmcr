import { useState, useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useOwnEcho } from '../services/ownEcho';
import { postMsg } from '../vscode';
import ChangeCard, { type ChangeData } from '../components/ChangeCard';
import ProgressScreen from '../components/ProgressScreen';
import GenErrorBox, { type GenError } from '../components/GenErrorBox';
import MultiSelectDropdown from '../components/MultiSelectDropdown';
import DateTimePicker from '../components/DateTimePicker';
import { FieldHint } from '../components/FieldHint';
import { nextColumnName } from '../utils/columnName';
import { RenameIcon, ButtonView, CheckboxView, CloseIcon, DuplicateIcon, IconButtonView, PlusIcon, SelectInputView, TagIcon, TemplateIcon, TrashIcon, WandIcon, WarningTriangleIcon, type SelectOption } from '@salilvnair/dui';
import type { FormSnapshot } from '../types';
import EditExisting from '../components/EditExisting';
import { CurrentTables, TablePicker, findTable, useCurrentTables, type TableColumn } from '../components/CurrentTables';
import { SideRail, RailHead, type RailGroup } from '../components/SideRail';
import FormSwitch from '../components/FormSwitch';
import { CopyRowsStart } from '../components/CopyRows';
import './InsertPage.css';

/* ── Types ─────────────────────────────────────────────────────── */
type Screen = 'form' | 'progress' | 'result';
type ColType = 'timestamp' | 'timestamptz' | 'date' | 'time' | 'interval' | 'int' | 'bigint' | 'numeric' | 'text' | 'varchar' | 'boolean' | 'custom';
type ColumnSpec = { name: string; type: ColType; customType: string };

function pgTypeToColType(raw: string): ColType {
  const t = raw.toLowerCase().trim();
  if (t.endsWith('[]')) return 'custom';
  if (t.includes('timestamptz') || t === 'timestamp with time zone') return 'timestamptz';
  if (t.startsWith('timestamp')) return 'timestamp';
  if (t.startsWith('date')) return 'date';
  if (t.startsWith('time')) return 'time';
  if (t.startsWith('interval')) return 'interval';
  if (t === 'bigint' || t === 'int8' || t === 'bigserial') return 'bigint';
  if (t === 'integer' || t === 'int' || t === 'int4' || t === 'int2' || t === 'smallint' || t === 'serial') return 'int';
  if (t.startsWith('numeric') || t.startsWith('decimal') || t.startsWith('real') || t.startsWith('float') || t.startsWith('double')) return 'numeric';
  if (t === 'text') return 'text';
  if (t.startsWith('character varying') || t.startsWith('varchar')) return 'varchar';
  if (t === 'boolean' || t === 'bool') return 'boolean';
  return 'custom';
}
/** A column as this form holds it, from its name and PostgreSQL type */
function toSpec(name: string, raw: string): ColumnSpec {
  const type = pgTypeToColType(raw);
  return { name, type, customType: type === 'varchar' ? raw.replace(/^character varying/i, 'varchar') : type === 'custom' ? raw : '' };
}
/** The columns to fill in: the ones the database does not fill itself */
const ownColumns = (cols: TableColumn[]) => cols.filter(c => !c.filled).map(c => toSpec(c.name, c.type));
const sameSpecs = (a: ColumnSpec[], b: ColumnSpec[]) => JSON.stringify(a) === JSON.stringify(b);
type RowData = Record<string, string | number | boolean | null>;

type Props = { visible: boolean; form: string; availableSchemas?: string[]; existingChanges?: string[]; initialState?: FormSnapshot['insert']; onStateChange?: (p: FormSnapshot['insert']) => void };

const TYPE_ITEMS: SelectOption[] = [
  { value: 'timestamp', label: 'timestamp' },
  { value: 'timestamptz', label: 'timestamptz' },
  { value: 'date', label: 'date' },
  { value: 'time', label: 'time' },
  { value: 'interval', label: 'interval (H:MM:SS)' },
  { value: 'int', label: 'int' },
  { value: 'bigint', label: 'bigint' },
  { value: 'numeric', label: 'numeric' },
  { value: 'boolean', label: 'boolean' },
  { value: 'text', label: 'text' },
  { value: 'varchar', label: 'varchar(n)' },
  { value: 'custom', label: 'custom\u2026' },
];

type DmlAction = 'insert' | 'update' | 'delete' | 'copy';
const GROUPS: RailGroup[] = [{ title: 'Rows', items: [
  { id: 'insert', icon: <PlusIcon size={16} />, title: 'Insert rows', desc: 'Add new rows to a table' },
  { id: 'update', icon: <RenameIcon size={16} />, title: 'Update rows', desc: 'Change values in existing rows' },
  { id: 'delete', icon: <TrashIcon size={16} />, title: 'Delete rows', desc: 'Remove the rows you pick' },
] }, { title: 'Between databases', items: [
  { id: 'copy', icon: <DuplicateIcon size={16} />, title: 'Copy rows', desc: 'Rows one database has and the other does not' },
] }];

const CONFLICT_ITEMS: SelectOption[] = [
  { value: 'do_nothing', label: 'ON CONFLICT DO NOTHING' },
  { value: 'update', label: 'ON CONFLICT DO UPDATE' },
];

function formatTimestampForSql(value: string): string {
  return value.replace('T', ' ') + (value.length === 16 ? ':00' : '');
}

/* ═══════════════════════════════════════════════════════════════ */
export default function InsertPage({ visible, form, availableSchemas = [], existingChanges = [], initialState, onStateChange }: Props) {
  const [screen, setScreen] = useState<Screen>('form');
  const [action, setAction] = useState<DmlAction>('insert');

  // Form state
  const [tableName, setTableName] = useState(initialState?.tableName || '');
  const [columns, setColumns] = useState<ColumnSpec[]>(() => {
    if (initialState?.columns?.length) {
      return initialState.columns.map(c => toSpec(c.name, c.type));
    }
    // an empty form starts with one blank column (Load example fills in a sample)
    return [{ name: '', type: 'text', customType: '' }];
  });
  const [rows, setRows] = useState<RowData[]>([{}]);
  const [idempotent, setIdempotent] = useState(true);
  const [conflictTarget, setConflictTarget] = useState('');
  const [conflictAction, setConflictAction] = useState('do_nothing');
  const [conflictUpdateCols, setConflictUpdateCols] = useState('');
  const [changeNameHint, setChangeNameHint] = useState(initialState?.changeNameHint || '');
  const [metaTags, setMetaTags] = useState('');
  const [metaRequires, setMetaRequires] = useState<string[]>([]);
  const [metaAuthor, setMetaAuthor] = useState(initialState?.metaAuthor || '');
  const [metaTicket, setMetaTicket] = useState('');
  const [status, setStatus] = useState<{ msg: string; kind: 'ok' | 'error' } | null>(null);
  const [progressMsg, setProgressMsg] = useState('Generating your DMCR change…');
  const [streamChunk, setStreamChunk] = useState('');
  const [changeData, setChangeData] = useState<ChangeData | null>(null);
  const [genError, setGenError] = useState<GenError | null>(null);

  /* Apply prefill when parent updates initialState from Schema Explorer shortcut */
  const echo = useOwnEcho();
  useEffect(() => {
    if (initialState?.tableName && !echo.isOwn(initialState.tableName)) { setTableName(initialState.tableName); setAction('insert'); }
  }, [initialState?.tableName]);

  useEffect(() => {
    if (!initialState?.columns?.length) return;
    setColumns(initialState.columns.map(c => toSpec(c.name, c.type)));
  }, [initialState?.columns]);

  /* Report key field changes to parent for snapshot persistence */
  useEffect(() => {
    echo.sent(tableName);
    onStateChange?.({ tableName, changeNameHint, metaAuthor });
  }, [tableName, changeNameHint, metaAuthor]);

  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // ── The table as it is now: its columns fill the form, unless you already filled it yourself ──
  const currentTables = useCurrentTables(action === 'insert' ? [tableName] : []);
  const now = findTable(currentTables, tableName);
  const loadedRef = useRef<ColumnSpec[]>([]);   // the columns last loaded from a table
  const useColumnsOf = useCallback((cols: TableColumn[]) => {
    const own = ownColumns(cols);
    const next = own.length ? own : cols.map(c => toSpec(c.name, c.type));
    loadedRef.current = next;
    setColumns(next); setRows([{}]); setStatus(null);
  }, []);
  useEffect(() => {
    if (!now) return;
    const untouched = columns.every(c => !c.name.trim()) || sameSpecs(columns, loadedRef.current);
    const noData = rows.every(r => Object.values(r).every(v => v === null || v === undefined || v === ''));
    if (untouched && noData) useColumnsOf(now.columns);
  }, [now]);
  const bare = (n: string) => n.trim().replace(/"/g, '').toLowerCase();
  const leftOut = now ? now.columns.filter(c => !columns.some(x => bare(x.name) === bare(c.name))) : [];
  // a table that exists: its columns as a list to tick; typed by hand when asked, or when some are not in the table
  const [byHand, setByHand] = useState(false);
  const unknown = now ? columns.filter(x => x.name.trim() && !now.columns.some(c => bare(c.name) === bare(x.name))) : [];

  const ticks = !!now && !byHand && unknown.length === 0;
  const toggleColumn = (c: TableColumn) => {
    const at = columns.findIndex(x => bare(x.name) === bare(c.name));
    if (at >= 0) { const name = columns[at].name.trim(); setRows(rr => rr.map(r => { const n = { ...r }; delete n[name]; return n; })); }
    setColumns(prev => {
      const named = prev.filter(x => x.name.trim() && bare(x.name) !== bare(c.name));
      const order = new Map((now?.columns ?? []).map((x, i) => [bare(x.name), i]));
      return at >= 0 ? (named.length ? named : [{ name: '', type: 'text', customType: '' }]) : [...named, toSpec(c.name, c.type)].sort((a, b) => (order.get(bare(a.name)) ?? 999) - (order.get(bare(b.name)) ?? 999));
    });
  };

  // ── Message listener ─────────────────────────────────────────
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.payload?.form && msg.payload.form !== form) return;
      switch (msg.type) {
        case 'showProgress':
          if (msg.payload?.message) setProgressMsg(msg.payload.message);
          setStatus(null);
          setScreen('progress');
          break;
        case 'progressUpdate':
          if (msg.payload?.text) setProgressMsg(msg.payload.text);
          break;
        case 'streamChunk':
          if (msg.payload?.text) setStreamChunk(msg.payload.text);
          break;
        case 'generationDone':
          if (msg.payload.deploySql != null) {
            setChangeData({
              changeName: msg.payload.changeName || 'change',
              deploySql: msg.payload.deploySql || '',
              verifySql: msg.payload.verifySql || '',
              revertSql: msg.payload.revertSql || '',
              metaJson: msg.payload.metaJson || undefined,  // requires, tags and author from the form
              suggestedLocation: msg.payload.suggestedLocation || '',
              selfCheck: msg.payload.selfCheck,
            });
            setGenError(null);
            setScreen('result');
          }
          break;
        case 'generationError':
          setGenError({
            message: msg.payload?.message || 'Generation failed.',
            stack: msg.payload?.stack,
            code: msg.payload?.code,
            timestamp: msg.payload?.timestamp,
            source: msg.payload?.source,
          });
          setScreen('form');
          break;
        case 'formActivated':
          setGenError(null);
          setScreen('form');
          break;
        case 'formCancelled':
          setGenError(null);
          setStatus(null);
          setScreen('form');
          break;
        case 'gitUser':
          if (!metaAuthor && (msg.payload?.name || msg.payload?.email)) {
            setMetaAuthor(msg.payload.name || msg.payload.email);
          }
          break;
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [form, metaAuthor]);

  // Request git user on mount for author auto-fill
  useEffect(() => {
    if (!metaAuthor) postMsg({ type: 'getGitUser' });
  }, []);

  // ── Column CRUD ──────────────────────────────────────────────
  const addColumn = useCallback((init?: Partial<ColumnSpec>) => {
    setColumns(prev => [...prev, { name: init?.name || '', type: init?.type || 'int', customType: init?.customType || '' }]);
  }, []);

  // A copy right under the column, named custom1 → custom2 (code → code_2); its row values start empty
  const duplicateColumn = useCallback((idx: number) => {
    setColumns(prev => {
      const src = prev[idx];
      const copy = { ...src, name: nextColumnName(src.name, prev.map(c => c.name)) };
      return [...prev.slice(0, idx + 1), copy, ...prev.slice(idx + 1)];
    });
  }, []);

  const removeColumn = useCallback((idx: number) => {
    setColumns(prev => {
      const next = [...prev];
      const removed = next.splice(idx, 1)[0];
      // Clean row data for removed column
      if (removed?.name) {
        setRows(rr => rr.map(r => { const c = { ...r }; delete c[removed.name]; return c; }));
      }
      return next;
    });
  }, []);

  const updateColumn = useCallback((idx: number, patch: Partial<ColumnSpec>) => {
    setColumns(prev => {
      const next = [...prev];
      next[idx] = { ...next[idx], ...patch };
      return next;
    });
  }, []);

  // ── Row CRUD ─────────────────────────────────────────────────
  const addRow = useCallback((init?: RowData) => {
    setRows(prev => [...prev, { ...init }]);
  }, []);

  const removeRow = useCallback((idx: number) => {
    setRows(prev => prev.filter((_, i) => i !== idx));
  }, []);

  const updateCell = useCallback((rowIdx: number, colName: string, value: string | number | boolean | null) => {
    setRows(prev => {
      const next = [...prev];
      next[rowIdx] = { ...next[rowIdx], [colName]: value };
      return next;
    });
  }, []);

  const clearRows = useCallback(() => setRows([]), []);

  // ── Example data ─────────────────────────────────────────────
  const loadExample = useCallback(() => {
    setTableName('wfm_chat_metrics');
    setColumns([
      { name: 'timestamp', type: 'timestamp', customType: '' },
      { name: 'chats_in_queue', type: 'int', customType: '' },
      { name: 'trending_percent_of_abandons', type: 'int', customType: '' },
      { name: 'longest_wait_time', type: 'interval', customType: '' },
      { name: 'average_time_in_queue', type: 'interval', customType: '' },
      { name: 'trending_avg', type: 'interval', customType: '' },
      { name: 'active_chats', type: 'int', customType: '' },
    ]);
    setRows([{
      timestamp: '2025-11-07T10:00:00',
      chats_in_queue: 41,
      trending_percent_of_abandons: 8,
      longest_wait_time: '0:29:13',
      average_time_in_queue: '0:09:31',
      trending_avg: '0:04:20',
      active_chats: 91,
    }]);
  }, []);

  // ── Submit ───────────────────────────────────────────────────
  const handleGenerate = useCallback(() => {
    setStatus(null);
    // the table without a schema: each environment's schema (DMCR Config) is the session search_path
    const table = tableName.trim().replace(/^(?:\$\{schema\}|"?[A-Za-z_][\w$]*"?)\./, '');
    const cols = columns.filter(c => c.name.trim());
    if (!table) { setStatus({ msg: 'Enter a target table.', kind: 'error' }); return; }
    if (!cols.length) { setStatus({ msg: 'Add at least one column.', kind: 'error' }); return; }
    for (const c of cols) {
      const t = (c.type === 'custom' || c.type === 'varchar') ? c.customType.trim() : c.type;
      if (!t) { setStatus({ msg: 'Every column must have a type (or custom type).', kind: 'error' }); return; }
    }
    if (!rows.length) { setStatus({ msg: 'Add at least one data row.', kind: 'error' }); return; }

    // Build payload matching extension's expected shape
    const payloadRows = rows.map(r => {
      const out: RowData = {};
      for (const c of cols) {
        const v = r[c.name.trim()];
        if (v === undefined || v === null) out[c.name.trim()] = null;
        else if (c.type === 'timestamp' || c.type === 'timestamptz') out[c.name.trim()] = formatTimestampForSql(String(v));
        else out[c.name.trim()] = v;
      }
      return out;
    });

    setStatus({ msg: 'Submitting request\u2026', kind: 'ok' });
    setStreamChunk('');
    setProgressMsg('Generating your DMCR change\u2026');
    postMsg({
      type: 'submit',
      payload: {
        form,
        table, columns: cols, rows: payloadRows,
        idempotent, conflictTarget: conflictTarget.trim(),
        conflictAction, conflictUpdateCols: conflictUpdateCols.trim(),
        changeNameHint: changeNameHint.trim(),
        metaTags: metaTags.trim(),
        metaRequires: metaRequires.join(', '),
        metaAuthor: metaAuthor.trim(),
        metaTicket: metaTicket.trim(),
      },
    });
  }, [tableName, columns, rows, idempotent, conflictTarget, conflictAction, conflictUpdateCols, changeNameHint, metaTags, metaRequires, metaAuthor, metaTicket, availableSchemas]);

  const handleCancel = useCallback(() => { setStatus(null); setScreen('form'); postMsg({ type: 'cancel', payload: { form, goHome: true } }); }, [form]);

  // ── Render ───────────────────────────────────────────────────
  if (!visible) return null;
  if (screen === 'progress') return <ProgressScreen message={progressMsg} streamChunk={streamChunk} form="insert" />;
  if (screen === 'result' && changeData) return <ChangeCard change={changeData} form={form} />;

  const activeCols = columns.filter(c => c.name.trim());

  const picked = GROUPS.flatMap(g => g.items).find(i => i.id === action);
  const shell = (body: ReactNode) => (
    <SideRail label="What to do" groups={GROUPS} value={action} onPick={v => { setAction(v as DmlAction); setStatus(null); }} top={<FormSwitch value="insert" />}>
      <RailHead title={picked?.title} desc={picked?.desc} />
      {body}
    </SideRail>
  );
  if (action === 'copy') return shell(<div className="ins-page"><CopyRowsStart /></div>);
  if (action !== 'insert') return shell(
    <div className="ins-page">
      <div className="ins-card"><EditExisting kind="table" op={action} /></div>
    </div>
  );

  return shell(
    <div className="ins-page">
      {genError && <GenErrorBox error={genError} />}

      <div className="ins-banner">
        <div className="ins-banner-title">Tip</div>
        <div className="ins-banner-text">
          Keep <b>Idempotent</b> enabled to generate safer &ldquo;re-runnable&rdquo; deploy SQL using <b>ON CONFLICT</b>.
        </div>
      </div>

      {/* Target table */}
      <div className="ins-card">
        <div className="ins-section-title">Target Table <FieldHint text="The table to seed, without a schema: DMCR runs it in each environment's schema (DMCR Config)." example="users, disconnect_requests" /></div>
        <div className="ins-target-row">
          <TablePicker value={tableName} onChange={setTableName} />
          <ButtonView variant="secondary" iconLeft={<TemplateIcon />} label="Load example" onClick={loadExample} />
        </div>
        <CurrentTables state={now ? { ...currentTables, tables: [now] } : currentTables} />
      </div>

      {/* Columns */}
      <div className="ins-card">
        <div className="ins-section-title">Columns</div>
        {ticks && now ? <>
          <div className="ct">{now.columns.map(c => {
            const on = columns.some(x => bare(x.name) === bare(c.name));
            return (
              <div key={c.name} className="ct-row" onClick={() => toggleColumn(c)}>
                <span onClick={e => e.stopPropagation()}><CheckboxView size="sm" checked={on} onChange={() => toggleColumn(c)} accentColor="var(--dm-c-4f46e5)" /></span>
                <b>{c.name}</b><span className="ct-type">{c.type}</span>
                <span className={`ct-note${!on && c.notNull && !c.filled ? ' ct-note--must' : ''}`}>{on ? '' : c.filled ? 'the database fills it' : c.notNull ? 'needs a value' : 'stays empty'}</span>
              </div>
            );
          })}</div>
          <div className="ct-foot"><span>Ticked columns get a field in the rows below.</span><ButtonView size="sm" variant="ghost" label="Type the columns myself" onClick={() => setByHand(true)} /></div>
        </> : <>
        {columns.map((col, idx) => {
          const hasCustom = col.type === 'varchar' || col.type === 'custom';
          return (
            <div key={idx} className={`ins-col-row${hasCustom ? ' has-custom' : ''}`}>
              <IconButtonView size="md" icon={<DuplicateIcon size={14} />} className="ins-dup" onClick={() => duplicateColumn(idx)} title="Duplicate column" />
              <div className="ins-col-field">
                <label className="ins-col-label">Column name</label>
                <input className="ins-input" value={col.name}
                  onChange={e => updateColumn(idx, { name: e.target.value })}
                  placeholder="column_name" />
              </div>
              <div className="ins-col-field">
                <label className="ins-col-label">Data type</label>
                <SelectInputView size="md"
                  options={TYPE_ITEMS}
                  value={col.type}
                  onChange={v => updateColumn(idx, { type: v as ColType })}
                />
              </div>
              {hasCustom && (
                <div className="ins-col-field">
                  <label className="ins-col-label">Type detail</label>
                  <input className="ins-input" value={col.customType}
                    onChange={e => updateColumn(idx, { customType: e.target.value })}
                    placeholder={col.type === 'varchar' ? 'varchar(n) e.g. varchar(100)' : 'custom type e.g. numeric(12,2)'} />
                </div>
              )}
              <IconButtonView size="md" icon={<CloseIcon size={14} />} color="var(--dm-c-f87171)" className="ins-remove" onClick={() => removeColumn(idx)} title="Remove column" />
            </div>
          );
        })}
        <div className="ins-top-actions">
          <ButtonView variant="secondary" iconLeft={<PlusIcon />} label="Add column" onClick={() => addColumn()} />
        </div>
        {unknown.length > 0 && <div className="ins-field-warn"><WarningTriangleIcon style={{ verticalAlign: '-2px', marginRight: 4 }} />Not in {now!.name}: {unknown.map(c => c.name.trim()).join(', ')} <ButtonView size="sm" variant="ghost" label={`Use the columns of ${now!.name}`} onClick={() => useColumnsOf(now!.columns)} /></div>}
        {leftOut.length > 0 && (
          <div className="ctb-left">
            <span>Not filled in here (the database uses its default, or NULL). Add one:</span>
            {leftOut.map(c => <ButtonView key={c.name} size="sm" variant="secondary" iconLeft={<PlusIcon size={11} />} label={c.name} title={`${c.type}${c.def ? `, default ${c.def}` : ''}`} onClick={() => addColumn(toSpec(c.name, c.type))} />)}
          </div>
        )}
        {now && byHand && unknown.length === 0 && <div className="ct-foot"><ButtonView size="sm" variant="ghost" label={`Pick from the columns of ${now.name}`} onClick={() => setByHand(false)} /></div>}
        </>}
      </div>

      {/* Rows */}
      <div className="ins-card">
        <div className="ins-section-title">Rows</div>
        {/* nothing to fill in until a column has a name */}
        {activeCols.length === 0 ? (
          <div className="ins-rows-empty">Name a column above, then add the rows here.</div>
        ) : <>
        <div className="ins-grid">
          <table>
            <thead>
              <tr>
                <th>#</th>
                {activeCols.map(c => <th key={c.name}>{c.name}</th>)}
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  <td className="ins-row-num">{rIdx + 1}</td>
                  {activeCols.map(col => (
                    <td key={col.name}>
                      <CellEditor col={col} value={row[col.name.trim()] ?? null} onChange={v => updateCell(rIdx, col.name.trim(), v)} />
                    </td>
                  ))}
                  <td>
                    <IconButtonView size="md" icon={<CloseIcon size={14} />} color="var(--dm-c-f87171)" onClick={() => removeRow(rIdx)} title="Remove row" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="ins-top-actions">
          <ButtonView variant="secondary" iconLeft={<PlusIcon />} label="Add row" onClick={() => addRow()} />
          <ButtonView variant="danger" iconLeft={<TrashIcon />} label="Clear rows" onClick={clearRows} />
        </div>
        </>}
      </div>

      {/* Idempotency */}
      <div className="ins-card">
        <div className="ins-section-title">Idempotency (recommended)</div>
        <div className={`ins-setting-card${idempotent ? ' checked' : ''}`} onClick={() => setIdempotent(v => !v)}>
          <span style={{ display: 'flex', flexShrink: 0 }} onClick={e => e.stopPropagation()}><CheckboxView checked={idempotent} onChange={setIdempotent} size="md" accentColor="var(--dm-c-4f46e5)" /></span>
          <div>
            <div className="ins-setting-title">Idempotent (use ON CONFLICT)</div>
            <div className="ins-setting-desc">If enabled, add conflict target + action so deploy can be re-run safely.</div>
          </div>
        </div>
        <div className="ins-conflict-row">
          <input className="ins-input" value={conflictTarget} onChange={e => setConflictTarget(e.target.value)}
            placeholder="Conflict target columns (comma-separated)" />
          <SelectInputView size="md" options={CONFLICT_ITEMS} value={conflictAction} onChange={setConflictAction} />
        </div>
        <input className="ins-input" value={conflictUpdateCols} onChange={e => setConflictUpdateCols(e.target.value)}
          placeholder="If UPDATE: columns to update (comma-separated), blank = all non-key" style={{ marginTop: 10 }} />
      </div>

      {/* Change name hint */}
      <div className="ins-hint-card">
        <label className="ins-col-label">Change name hint (optional) <FieldHint text="Short slug for the generated change folder name. Lowercase, digits, underscores only." example="seed_initial_users, add_config_rows" /></label>
        <input className="ins-input" value={changeNameHint} onChange={e => setChangeNameHint(e.target.value)}
          placeholder="snake_case name (optional)" />
        {changeNameHint && !/^[a-z][a-z0-9_]*$/.test(changeNameHint) && (
          <div className="ins-field-warn"><WarningTriangleIcon style={{ verticalAlign: '-2px', marginRight: 4 }} />Use lowercase letters, digits and underscores only — must start with a letter</div>
        )}
      </div>

      {/* Metadata */}
      <details className="ins-card ins-more">
        <summary><TagIcon size={13} />Tags, ticket, dependencies, author <span>optional, the AI fills what is empty</span></summary>
        <div className="ins-col-field" style={{ marginBottom: 8 }}>
          <label className="ins-col-label">Tags <span style={{ fontWeight: 400, opacity: 0.6, fontSize: 11 }}>(comma-separated)</span></label>
          <input className="ins-input" value={metaTags} onChange={e => setMetaTags(e.target.value)}
            placeholder="Comma-separated tags" />
        </div>
        <div className="ins-col-field" style={{ marginBottom: 8 }}>
          <label className="ins-col-label">Ticket <span style={{ fontWeight: 400, opacity: 0.6, fontSize: 11 }}>(change request)</span></label>
          <input className="ins-input" value={metaTicket} onChange={e => setMetaTicket(e.target.value)}
            placeholder="Ticket or change request id" />
        </div>
        <div className="ins-col-field" style={{ marginBottom: 8 }}>
          <label className="ins-col-label">Requires <span style={{ fontWeight: 400, opacity: 0.6, fontSize: 11 }}>(depends on these change IDs)</span></label>
          <MultiSelectDropdown
            items={existingChanges.map(c => ({ value: c, label: c }))}
            selected={metaRequires}
            onChange={setMetaRequires}
            placeholder="Select dependencies…"
            allowCustom
          />
        </div>
        <div className="ins-col-field">
          <label className="ins-col-label">Author</label>
          <input className="ins-input" value={metaAuthor} onChange={e => setMetaAuthor(e.target.value)}
            placeholder="Author" />
        </div>
      </details>

      {/* Actions */}
      <div className="ins-actions">
        <ButtonView variant="primary" iconLeft={<WandIcon />} label="Generate DMCR request" onClick={handleGenerate} />
        <ButtonView variant="danger" iconLeft={<CloseIcon />} label="Cancel" onClick={handleCancel} />
      </div>

      {status && <div className={`ins-status ${status.kind}`}>{status.msg}</div>}
    </div>
  );
}

/* ── Cell editor per column type ──────────────────────────────── */
function CellEditor({ col, value, onChange }: { col: ColumnSpec; value: unknown; onChange: (v: string | number | boolean | null) => void }) {
  if (col.type === 'boolean') {
    const v = value === true ? 'true' : value === false ? 'false' : 'null';
    return (
      <SelectInputView size="md"
        options={[{ value: 'null', label: 'NULL' }, { value: 'true', label: 'true' }, { value: 'false', label: 'false' }]}
        value={v}
        onChange={nv => onChange(nv === 'null' ? null : nv === 'true')}
      />
    );
  }
  if (col.type === 'date') {
    return <DateTimePicker mode="date" value={value as string | null} onChange={onChange as (v: string | null) => void} />;
  }
  if (col.type === 'time') {
    return <DateTimePicker mode="time" value={value as string | null} onChange={onChange as (v: string | null) => void} />;
  }
  if (col.type === 'timestamp' || col.type === 'timestamptz') {
    return <DateTimePicker mode="datetime" value={value as string | null} onChange={onChange as (v: string | null) => void} />;
  }
  if (col.type === 'int' || col.type === 'bigint' || col.type === 'numeric') {
    return (
      <input
        type="number"
        className="ins-input"
        step={col.type === 'numeric' ? 'any' : '1'}
        value={value != null ? String(value) : ''}
        onChange={e => onChange(e.target.value === '' ? null : e.target.value)}
      />
    );
  }
  if (col.type === 'interval') {
    return (
      <input
        type="text"
        className="ins-input"
        value={value != null ? String(value) : ''}
        onChange={e => onChange(e.target.value || null)}
        placeholder="H:MM:SS"
      />
    );
  }
  // text, varchar, custom, etc.
  return (
    <input
      type="text"
      className="ins-input"
      value={value != null ? String(value) : ''}
      onChange={e => onChange(e.target.value === '' ? null : e.target.value)}
    />
  );
}
