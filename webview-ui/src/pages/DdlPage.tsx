import { useState, useCallback, useEffect, useMemo, type ReactNode } from 'react';
import { postMsg } from '../vscode';
import ChangeCard, { type ChangeData } from '../components/ChangeCard';
import ProgressScreen from '../components/ProgressScreen';
import GenErrorBox, { type GenError } from '../components/GenErrorBox';
import MultiSelectDropdown from '../components/MultiSelectDropdown';
import { FieldHint } from '../components/FieldHint';
import { nextColumnName } from '../utils/columnName';
import { CodeIcon, DatabaseTableIcon, EyeIcon, HashIcon, KeyIcon, LayersIcon, RenameIcon, SlidersControlIcon, CheckIcon, TogglePillView, ButtonView, CheckboxView, CloseIcon, DuplicateIcon, IconButtonView, PlusIcon, SelectInputView, TagIcon, TemplateIcon, WandIcon, WarningTriangleIcon, type SelectOption } from '@salilvnair/dui';
import type { FormSnapshot } from '../types';
import { CurrentTables, TablePicker, findTable, useCurrentTables } from '../components/CurrentTables';
import EditExisting, { type UpdateKind } from '../components/EditExisting';
import { SideRail, RailHead, type RailGroup } from '../components/SideRail';
import FormSwitch from '../components/FormSwitch';
import './DdlPage.css';

/* ── Types ─────────────────────────────────────────────────────── */
type Screen = 'form' | 'progress' | 'result';
type TableAction = 'alter' | 'create' | 'sequence' | 'grant-tables' | 'grant-sequences' | 'create-schema' | UpdateAction;
type UpdateAction = 'alter-table' | 'update-routine' | 'update-view' | 'update-sequence';
// k: a stable row key, so a row keeps its own custom-type text when rows above it are added or removed
type ColumnSpec = { name: string; type: string; k?: number };
type TableCard = { id: number; table: string; columns: ColumnSpec[]; removed: boolean };

type Props = { visible: boolean; form: string; availableSchemas?: string[]; existingChanges?: string[]; initialState?: FormSnapshot['ddl']; onStateChange?: (p: FormSnapshot['ddl']) => void };

const ICON = 16;
/** Everything this tab can do, in sight (the list on the left) */
const GROUPS: RailGroup[] = [
  { title: 'Tables', items: [
    { id: 'create', icon: <DatabaseTableIcon size={ICON} />, title: 'Create table', desc: 'New tables with columns, grants and a sequence' },
    { id: 'alter', icon: <PlusIcon size={ICON} />, title: 'Add columns', desc: 'To a table that exists' },
    { id: 'alter-table', icon: <RenameIcon size={ICON} />, title: 'Change or drop', desc: 'Columns, types, constraints' },
    { id: 'create-schema', icon: <LayersIcon size={ICON} />, title: 'Create schema' },
  ] },
  { title: 'Code', items: [
    { id: 'update-routine', icon: <CodeIcon size={ICON} />, title: 'Function or procedure', desc: 'Edit the version that is live now' },
    { id: 'update-view', icon: <EyeIcon size={ICON} />, title: 'View', desc: 'Edit the live view' },
  ] },
  { title: 'Sequences', items: [
    { id: 'sequence', icon: <HashIcon size={ICON} />, title: 'Create sequence' },
    { id: 'update-sequence', icon: <SlidersControlIcon size={ICON} />, title: 'Change sequence', desc: 'Step, limits, cache' },
  ] },
  { title: 'Access', items: [
    { id: 'grant-tables', icon: <KeyIcon size={ICON} />, title: 'Grant on tables', desc: 'Who can read and write' },
    { id: 'grant-sequences', icon: <KeyIcon size={ICON} />, title: 'Grant on sequences' },
  ] },
];
const ALL_ACTIONS = GROUPS.flatMap(g => g.items);

const COMMON_TYPES: SelectOption[] = [
  { value: 'varchar(100)', label: 'varchar(100)' },
  { value: 'varchar(255)', label: 'varchar(255)' },
  { value: 'text',         label: 'text' },
  { value: 'date',         label: 'date' },
  { value: 'timestamp',    label: 'timestamp' },
  { value: 'timestamptz',  label: 'timestamptz' },
  { value: 'boolean',      label: 'boolean' },
  { value: 'int',          label: 'int' },
  { value: 'bigint',       label: 'bigint' },
  { value: 'decimal',      label: 'decimal' },
  { value: 'decimal(12,2)',label: 'decimal(12,2)' },
  { value: 'decimal(5,3)', label: 'decimal(5,3)' },
  { value: 'numeric',      label: 'numeric' },
  { value: 'numeric(12,2)',label: 'numeric(12,2)' },
  { value: 'uuid',         label: 'uuid' },
  { value: 'jsonb',        label: 'jsonb' },
  { value: '__custom__',   label: 'custom\u2026' },
];/** Changing something that exists: picked from the database, then edited in Freeform */
const UPDATE_KIND: Partial<Record<TableAction, UpdateKind>> = { 'alter-table': 'table', 'update-routine': 'routine', 'update-view': 'view', 'update-sequence': 'sequence' };

/* helper: qualify name with default schema if needed */
function qualify(name: string, schema: string): string {
  const n = name.trim();
  if (!n) return n;
  if (n.includes('.') || !schema) return n;
  return schema + '.' + n;
}

let nextCardId = 1;
let nextColKey = 1;
const keyed = (c: ColumnSpec): ColumnSpec => ({ ...c, k: nextColKey++ });
function freshCard(table = '', cols?: ColumnSpec[]): TableCard {
  return { id: nextCardId++, table, columns: (cols ?? [{ name: '', type: '' }]).map(keyed), removed: false };
}

/* ═══════════════════════════════════════════════════════════════ */
export default function DdlPage({ visible, form, availableSchemas = [], existingChanges = [], initialState, onStateChange }: Props) {
  const [screen, setScreen] = useState<Screen>('form');

  // Mode
  const [action, setAction] = useState<TableAction>((initialState?.action as TableAction) || 'create');

  // Tables
  const [tables, setTables] = useState<TableCard[]>(() => {
    const cols = initialState?.columns?.length
      ? initialState.columns.map(c => ({ name: c.name, type: c.type }))
      : undefined;
    return [freshCard(initialState?.tableName || '', cols)];
  });
  const [sameColumns, setSameColumns] = useState(false);
  // Generate ALTER TABLE in the Schema Explorer, with this form open on another action
  useEffect(() => { if (initialState?.action) setAction(initialState.action as TableAction); }, [initialState?.action]);
  // No schema: names are written without one; each environment's schema (DMCR Config) is the session search_path
  const defaultSchema = '';
  useEffect(() => {
    if (initialState?.tableName) setTables(prev => prev.map((t, i) => i === 0 ? { ...t, table: initialState.tableName! } : t));
  }, [initialState?.tableName]);
  useEffect(() => {
    if (!initialState?.columns?.length) return;
    setTables(prev => prev.map((t, i) => i === 0 ? { ...t, columns: initialState.columns!.map(c => keyed({ name: c.name, type: c.type })) } : t));
  }, [initialState?.columns]);
  const [changeNameHint, setChangeNameHint] = useState(initialState?.changeNameHint || '');
  const [metaTags, setMetaTags] = useState('');
  const [metaRequires, setMetaRequires] = useState<string[]>([]);
  const [metaAuthor, setMetaAuthor] = useState(initialState?.metaAuthor || '');
  const [metaTicket, setMetaTicket] = useState('');

  // Table GRANTs
  const [tableGrantEnabled, setTableGrantEnabled] = useState(false);
  const [tableGrantRole, setTableGrantRole] = useState('');
  const [tableGrantPrivs, setTableGrantPrivs] = useState<string[]>([]);
  // For grant-tables mode (textarea)
  const [grantTableNames, setGrantTableNames] = useState('');

  // Schema
  const [schemaEnabled, setSchemaEnabled] = useState(false);
  const [schemaName, setSchemaName] = useState('');
  const [schemaNameManual, setSchemaNameManual] = useState(false);
  const [schemaGrantEnabled, setSchemaGrantEnabled] = useState(false);
  const [schemaGrantRole, setSchemaGrantRole] = useState('');
  const [schemaGrantPrivs, setSchemaGrantPrivs] = useState<string[]>([]);

  // Sequence
  const [sequenceEnabled, setSequenceEnabled] = useState(false);
  const [sequenceName, setSequenceName] = useState('');
  const [seqStart, setSeqStart] = useState('');
  const [seqIncrement, setSeqIncrement] = useState('');
  const [seqMin, setSeqMin] = useState('');
  const [seqMax, setSeqMax] = useState('');
  const [seqCache, setSeqCache] = useState('');
  const [seqGrantEnabled, setSeqGrantEnabled] = useState(false);
  const [seqGrantRole, setSeqGrantRole] = useState('');
  const [seqGrantPrivs, setSeqGrantPrivs] = useState<string[]>([]);
  // For grant-sequences mode
  const [grantSeqName, setGrantSeqName] = useState('');

  // Progress / result
  const [status, setStatus] = useState<{ msg: string; kind: 'ok' | 'error' } | null>(null);
  const [progressMsg, setProgressMsg] = useState('Agent is thinking\u2026');
  const [streamChunk, setStreamChunk] = useState('');
  const [changeData, setChangeData] = useState<ChangeData | null>(null);
  const [genError, setGenError] = useState<GenError | null>(null);

  /* Report key field changes to parent for snapshot persistence */
  useEffect(() => {
    onStateChange?.({ action, defaultSchema, changeNameHint, metaAuthor });
  }, [action, defaultSchema, changeNameHint, metaAuthor]);


  const activeTables = useMemo(() => tables.filter(t => !t.removed), [tables]);
  // what the named tables look like now
  const currentTables = useCurrentTables(action === 'alter' || action === 'create' ? activeTables.map(t => t.table) : []);

  // ── Message listener ────────────────────────────────────────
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

  // ── Table CRUD ──────────────────────────────────────────────
  const addTable = useCallback(() => setTables(prev => [...prev, freshCard()]), []);
  const duplicateTable = useCallback(() => {
    const last = activeTables[activeTables.length - 1];
    if (last) setTables(prev => [...prev, freshCard(last.table, [...last.columns.map(c => ({ ...c }))])]);
    else addTable();
  }, [activeTables, addTable]);
  const removeTable = useCallback((id: number) => {
    setTables(prev => prev.map(t => t.id === id ? { ...t, removed: true } : t));
  }, []);
  const updateTableName = useCallback((id: number, name: string) => {
    setTables(prev => prev.map(t => t.id === id ? { ...t, table: name } : t));
  }, []);

  // ── Column CRUD ─────────────────────────────────────────────
  const addColumn = useCallback((tableId: number) => {
    setTables(prev => prev.map(t => t.id === tableId ? { ...t, columns: [...t.columns, keyed({ name: '', type: '' })] } : t));
  }, []);
  // A copy right under the row, named custom1 → custom2 (code → code_2)
  const duplicateColumn = useCallback((tableId: number, colIdx: number) => {
    setTables(prev => prev.map(t => {
      if (t.id !== tableId) return t;
      const src = t.columns[colIdx];
      const copy = keyed({ name: nextColumnName(src.name, t.columns.map(c => c.name)), type: src.type });
      return { ...t, columns: [...t.columns.slice(0, colIdx + 1), copy, ...t.columns.slice(colIdx + 1)] };
    }));
  }, []);
  const removeColumn = useCallback((tableId: number, colIdx: number) => {
    setTables(prev => prev.map(t => t.id === tableId ? { ...t, columns: t.columns.filter((_, i) => i !== colIdx) } : t));
  }, []);
  const updateColumn = useCallback((tableId: number, colIdx: number, patch: Partial<ColumnSpec>) => {
    setTables(prev => prev.map(t => {
      if (t.id !== tableId) return t;
      const cols = [...t.columns];
      cols[colIdx] = { ...cols[colIdx], ...patch };
      return { ...t, columns: cols };
    }));
  }, []);

  // ── Privilege toggle helpers ────────────────────────────────
  const togglePriv = useCallback((list: string[], setList: (l: string[]) => void, priv: string) => {
    setList(list.includes(priv) ? list.filter(p => p !== priv) : [...list, priv]);
  }, []);

  // ── Load sequence example ───────────────────────────────────
  const loadSeqExample = useCallback(() => {
    setSequenceName('seq_wfm_ahod_threshold_level');
    setSeqStart('1'); setSeqIncrement('1'); setSeqCache('1');
    setSeqMin(''); setSeqMax('');
    setSeqGrantEnabled(true);
    setSeqGrantRole('app_rw');
    setSeqGrantPrivs(['USAGE', 'SELECT']);
  }, []);

  // ── Validate & submit ──────────────────────────────────────
  const submit = useCallback((tblSpecs: { table: string; columns: ColumnSpec[] }[]) => {
    const schema = defaultSchema.trim().replace(/\.$/, '');
    setStatus({ msg: 'Submitting request\u2026', kind: 'ok' });
    setStreamChunk('');
    setProgressMsg('Agent is thinking\u2026');
    postMsg({
      type: 'submit',
      payload: {
        form,
        tableAction: action,
        defaultSchema: schema,
        changeNameHint: changeNameHint.trim(),
        tables: tblSpecs.map(t => ({ table: t.table, columns: t.columns.map(c => ({ name: c.name, type: c.type })) })),
        sameColumnsForAllTables: sameColumns,
        tableGrantEnabled,
        tableGrantRole: tableGrantRole.trim(),
        tableGrantPrivs,
        schemaEnabled,
        schemaName: schemaName.trim(),
        schemaGrantEnabled,
        schemaGrantRole: schemaGrantRole.trim(),
        schemaGrantPrivs,
        sequenceEnabled: action === 'sequence' || action === 'grant-sequences' || sequenceEnabled,
        sequenceName: (action === 'grant-sequences' ? qualify(grantSeqName.trim(), schema) : sequenceName.trim()),
        sequenceStartWith: seqStart.trim(),
        sequenceIncrementBy: seqIncrement.trim(),
        sequenceMinValue: seqMin.trim(),
        sequenceMaxValue: seqMax.trim(),
        sequenceCache: seqCache.trim(),
        sequenceGrantEnabled: seqGrantEnabled,
        sequenceGrantRole: seqGrantRole.trim(),
        sequenceGrantPrivs: seqGrantPrivs,
        metaTags: metaTags.trim(),
        metaRequires: metaRequires.join(', '),
        metaAuthor: metaAuthor.trim(),
        metaTicket: metaTicket.trim(),
      },
    });
  }, [action, defaultSchema, changeNameHint, sameColumns, tableGrantEnabled, tableGrantRole, tableGrantPrivs,
      schemaEnabled, schemaName, schemaGrantEnabled, schemaGrantRole, schemaGrantPrivs,
      sequenceEnabled, sequenceName, grantSeqName, seqStart, seqIncrement, seqMin, seqMax, seqCache,
      seqGrantEnabled, seqGrantRole, seqGrantPrivs, metaTags, metaRequires, metaAuthor, metaTicket]);

  const handleGenerate = useCallback(() => {
    setStatus(null);
    const schema = defaultSchema.trim().replace(/\.$/, '');

    // Grant-tables mode
    if (action === 'grant-tables') {
      const rawNames = grantTableNames.trim();
      if (!rawNames) { setStatus({ msg: 'Enter at least one table name to grant on.', kind: 'error' }); return; }
      if (!tableGrantRole.trim()) { setStatus({ msg: 'Enter a role name for table GRANTs.', kind: 'error' }); return; }
      if (!tableGrantPrivs.length) { setStatus({ msg: 'Select at least one privilege for table GRANTs.', kind: 'error' }); return; }
      const tblNames = rawNames.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
      const tblSpecs = tblNames.map(n => ({ table: qualify(n, schema), columns: [] as ColumnSpec[] }));
      return submit(tblSpecs);
    }

    // Grant-sequences mode
    if (action === 'grant-sequences') {
      if (!grantSeqName.trim()) { setStatus({ msg: 'Enter the sequence name to grant on.', kind: 'error' }); return; }
      if (!seqGrantRole.trim()) { setStatus({ msg: 'Enter a role name for sequence GRANTs.', kind: 'error' }); return; }
      if (!seqGrantPrivs.length) { setStatus({ msg: 'Select at least one privilege for sequence GRANTs.', kind: 'error' }); return; }
      return submit([]);
    }

    // Sequence-only mode
    if (action === 'sequence') {
      if (!sequenceName.trim()) { setStatus({ msg: 'Enter sequence name.', kind: 'error' }); return; }
      if (seqGrantEnabled && (!seqGrantRole.trim() || !seqGrantPrivs.length)) {
        setStatus({ msg: 'Sequence GRANTs enabled: choose privileges and enter role.', kind: 'error' }); return;
      }
      return submit([]);
    }

    // Create-schema mode
    if (action === 'create-schema') {
      if (!schemaName.trim()) { setStatus({ msg: 'Enter schema name.', kind: 'error' }); return; }
      if (schemaGrantEnabled && (!schemaGrantRole.trim() || !schemaGrantPrivs.length)) {
        setStatus({ msg: 'Schema GRANTs enabled: choose privileges and enter role.', kind: 'error' }); return;
      }
      return submit([]);
    }

    // Create / Alter table
    if (!activeTables.length) { setStatus({ msg: 'Add at least one table.', kind: 'error' }); return; }
    for (const t of activeTables) {
      if (t.columns.some(c => c.name.trim() && c.type === '__custom__')) {
        setStatus({ msg: "A column is set to 'custom…' but its custom type is empty. Enter the full type, e.g. numeric(12,2) NOT NULL.", kind: 'error' }); return;
      }
      if (t.columns.some(c => c.name.trim() && !c.type.trim())) {
        setStatus({ msg: "Every column must have a type. Pick 'custom' and enter the full type + constraints.", kind: 'error' }); return;
      }
    }
    let tblSpecs: { table: string; columns: ColumnSpec[] }[];
    if (sameColumns) {
      const sharedCols = activeTables[0].columns.filter(c => c.name.trim() && c.type.trim());
      if (!sharedCols.length) { setStatus({ msg: 'Add at least one column to the first table.', kind: 'error' }); return; }
      tblSpecs = activeTables.map(t => ({ table: t.table.trim(), columns: sharedCols }));
    } else {
      tblSpecs = activeTables.map(t => ({ table: t.table.trim(), columns: t.columns.filter(c => c.name.trim() && c.type.trim()) })).filter(t => t.columns.length > 0);
      if (!tblSpecs.length) { setStatus({ msg: 'Add at least one column.', kind: 'error' }); return; }
    }
    if (schemaEnabled && !schemaName.trim()) { setStatus({ msg: 'Schema enabled: enter schema name.', kind: 'error' }); return; }
    if (schemaEnabled && schemaGrantEnabled && (!schemaGrantRole.trim() || !schemaGrantPrivs.length)) {
      setStatus({ msg: 'Schema GRANTs enabled: choose privileges and enter role.', kind: 'error' }); return;
    }
    if (tableGrantEnabled && (!tableGrantRole.trim() || !tableGrantPrivs.length)) {
      setStatus({ msg: 'Table GRANTs enabled: choose privileges and enter role.', kind: 'error' }); return;
    }
    if (sequenceEnabled && !sequenceName.trim()) { setStatus({ msg: 'Sequence enabled: enter sequence name.', kind: 'error' }); return; }
    if (sequenceEnabled && seqGrantEnabled && (!seqGrantRole.trim() || !seqGrantPrivs.length)) {
      setStatus({ msg: 'Sequence GRANTs enabled: choose privileges and enter role.', kind: 'error' }); return;
    }
    submit(tblSpecs);
  }, [action, defaultSchema, grantTableNames, tableGrantRole, tableGrantPrivs,
      grantSeqName, seqGrantRole, seqGrantPrivs, sequenceName, seqGrantEnabled,
      schemaName, schemaGrantEnabled, schemaGrantRole, schemaGrantPrivs,
      activeTables, sameColumns, schemaEnabled, tableGrantEnabled, sequenceEnabled,
      seqStart, seqIncrement, seqMin, seqMax, seqCache, changeNameHint,
      // submit carries Tags / Requires / Author: without it here, a metadata edit made last
      // was sent with the previous values (stale closure)
      submit]);


  const handleCancel = useCallback(() => { setStatus(null); setScreen('form'); postMsg({ type: 'cancel', payload: { form, goHome: true } }); }, [form]);

  // ── Visibility flags ────────────────────────────────────────
  const showTables = action === 'create' || action === 'alter';
  const showGrantTableNames = action === 'grant-tables';
  const showSchema = action === 'create' || action === 'alter' || action === 'create-schema';
  const showSequence = action === 'create' || action === 'alter' || action === 'sequence';
  const showTableGrants = action === 'create' || action === 'alter' || action === 'grant-tables';
  const showSequenceGrants = action === 'create' || action === 'alter' || action === 'sequence' || action === 'grant-sequences';
  const showGrantSeqName = action === 'grant-sequences';

  // the parts a table or sequence can bring along: shown once picked, not greyed out before
  const withTable = action === 'create' || action === 'alter';
  const extras = [
    ...(withTable ? [
      { label: 'Grants on the table', on: tableGrantEnabled, flip: () => setTableGrantEnabled(v => !v) },
      { label: 'Schema', on: schemaEnabled, flip: () => setSchemaEnabled(v => !v) },
      { label: 'Sequence', on: sequenceEnabled, flip: () => setSequenceEnabled(v => !v) },
    ] : []),
    ...(action === 'sequence' || (withTable && sequenceEnabled) ? [{ label: 'Grants on the sequence', on: seqGrantEnabled, flip: () => setSeqGrantEnabled(v => !v) }] : []),
  ];

  // ── Render ──────────────────────────────────────────────────
  if (!visible) return null;
  if (screen === 'progress') return <ProgressScreen message={progressMsg} streamChunk={streamChunk} form="ddl" />;
  if (screen === 'result' && changeData) return <ChangeCard change={changeData} form={form} />;

  const picked = ALL_ACTIONS.find(a => a.id === action);
  const shell = (body: ReactNode) => (
    <SideRail label="What to do" groups={GROUPS} value={action} onPick={v => { setAction(v as TableAction); setStatus(null); }} top={<FormSwitch value="ddl" />}>
      <RailHead title={picked?.title} desc={picked?.desc ?? 'Fill in the form, DMCR writes the SQL'} />
      {body}
    </SideRail>
  );
  const updateKind = UPDATE_KIND[action];
  if (updateKind) return shell(
    <div className="ddl-page">
      <div className="ddl-card"><EditExisting kind={updateKind} op={action === 'alter-table' ? 'alter' : 'update'} /></div>
    </div>
  );

  return shell(
    <div className="ddl-page">
      {genError && <GenErrorBox error={genError} />}

      {/* ── Grant table names (grant-tables mode) ────────────── */}
      {showGrantTableNames && (
        <div className="ddl-card">
          <div className="ddl-section-title">Tables to grant on</div>
          <textarea className="ddl-textarea" rows={4} value={grantTableNames} onChange={e => setGrantTableNames(e.target.value)}
            placeholder="table, one per line or comma-separated" />
        </div>
      )}

      {/* ── Grant sequence name (grant-sequences mode) ────── */}
      {showGrantSeqName && (
        <div className="ddl-card">
          <div className="ddl-section-title">Sequence to grant on</div>
          <input className="ddl-input" value={grantSeqName} onChange={e => setGrantSeqName(e.target.value)}
            placeholder="sequence_name" />
        </div>
      )}

      {/* ── Table definitions ───────────────────────────────── */}
      {showTables && (
        <div className="ddl-card">
          <div className="ddl-section-title">Tables</div>
          <label className="ddl-check-label">
            <CheckboxView checked={sameColumns} onChange={setSameColumns} size="sm" accentColor="var(--dm-c-4f46e5)" />
            Use same columns for all tables
          </label>
          {activeTables.map((tc, tIdx) => {
            const disabled = sameColumns && tIdx > 0;
            const now = findTable(currentTables, tc.table);
            const there = action === 'alter' ? tc.columns.map(c => now?.columns.find(n => n.name.toLowerCase() === c.name.trim().toLowerCase())).filter(c => !!c) : [];
            return (
              <div key={tc.id} className={`ddl-table-card${disabled ? ' disabled' : ''}`}>
                <div className="ddl-table-hdr">
                  {action === 'alter'
                    ? <TablePicker value={tc.table} onChange={v => updateTableName(tc.id, v)} />
                    : <input className="ddl-input" value={tc.table} onChange={e => updateTableName(tc.id, e.target.value)} placeholder="table" />}
                  {activeTables.length > 1 && (
                    <IconButtonView size="md" icon={<CloseIcon size={14} />} color="var(--dm-c-f87171)" className="ddl-remove" onClick={() => removeTable(tc.id)} title="Remove table" />
                  )}
                </div>
                {tc.columns.map((col, cIdx) => (
                  <ColumnRow key={col.k ?? `i${cIdx}`} col={col} disabled={disabled}
                    onChange={p => updateColumn(tc.id, cIdx, p)}
                    onDuplicate={() => duplicateColumn(tc.id, cIdx)}
                    onRemove={() => removeColumn(tc.id, cIdx)} />
                ))}
                {!disabled && (
                  <ButtonView variant="secondary" className="ddl-add-col" iconLeft={<PlusIcon size={13} />} label="Add column" onClick={() => addColumn(tc.id)} />
                )}
                {there.length > 0 && <div className="ddl-field-warn"><WarningTriangleIcon size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />{there.map(c => `${c!.name} (${c!.type})`).join(', ')} is in the table already. To change it, pick Change or drop on the left.</div>}
                {action === 'create' && now && <div className="ddl-field-warn"><WarningTriangleIcon size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />{now.name} exists already on {currentTables.env}. To add columns to it, pick Add columns on the left.</div>}
                {now && <CurrentTables state={{ ...currentTables, error: '', tables: [now] }} />}
              </div>
            );
          })}
          {!!currentTables.error && <CurrentTables state={currentTables} />}
          <div className="ddl-top-actions">
            <ButtonView variant="secondary" iconLeft={<PlusIcon size={13} />} label="Add table" onClick={addTable} />
            <ButtonView variant="secondary" iconLeft={<DuplicateIcon size={13} />} label="Duplicate last table" onClick={duplicateTable} />
          </div>
        </div>
      )}

      {extras.length > 0 && <div className="ddl-also"><span>Also add</span>{extras.map(x => <TogglePillView key={x.label} active={x.on} accentColor="var(--dm-c-6366f1)" icon={x.on ? <CheckIcon size={12} /> : <PlusIcon size={12} />} style={{ fontSize: 12.5, height: 28, padding: '0 12px' }} onClick={x.flip}>{x.label}</TogglePillView>)}</div>}

      {/* ── Table GRANTs ───────────────────────────────────── */}
      {showTableGrants && (action === 'grant-tables' || tableGrantEnabled) && (
        <GrantSection
          title="Table GRANTs"
          enabled={action === 'grant-tables' || tableGrantEnabled}
          role={tableGrantRole} onRoleChange={setTableGrantRole}
          privs={tableGrantPrivs} onTogglePriv={p => togglePriv(tableGrantPrivs, setTableGrantPrivs, p)}
          privOptions={['SELECT', 'INSERT', 'UPDATE', 'DELETE']}
        />
      )}

      {/* ── Schema ─────────────────────────────────────────── */}
      {showSchema && (action === 'create-schema' || schemaEnabled) && (
        <div className="ddl-card">
          <div className="ddl-section-title">Schema</div>
          <input className="ddl-input" value={schemaName}
            onChange={e => { setSchemaName(e.target.value); if (e.target.value) setSchemaNameManual(true); else setSchemaNameManual(false); }}
            placeholder="Schema name"
            disabled={action !== 'create-schema' && !schemaEnabled} />
          <GrantSection
            title="Schema GRANTs"
            enabled={schemaGrantEnabled} onToggle={() => setSchemaGrantEnabled(v => !v)}
            role={schemaGrantRole} onRoleChange={setSchemaGrantRole}
            privs={schemaGrantPrivs} onTogglePriv={p => togglePriv(schemaGrantPrivs, setSchemaGrantPrivs, p)}
            privOptions={['USAGE', 'CREATE']}
            disabled={action !== 'create-schema' && !schemaEnabled}
          />
        </div>
      )}

      {/* ── Sequence ───────────────────────────────────────── */}
      {showSequence && (action === 'sequence' || sequenceEnabled) && (
        <div className="ddl-card">
          <div className="ddl-section-title">Sequence</div>
          <div className="ddl-seq-row">
            <input className="ddl-input" value={sequenceName} onChange={e => setSequenceName(e.target.value)}
              placeholder="Sequence name (seq_name)" disabled={action !== 'sequence' && !sequenceEnabled} />
            <ButtonView variant="secondary" iconLeft={<TemplateIcon size={13} />} label="Load example" onClick={loadSeqExample} />
          </div>
          <div className="ddl-seq-grid">
            <LabelledInput label="START WITH" value={seqStart} onChange={setSeqStart} disabled={action !== 'sequence' && !sequenceEnabled} />
            <LabelledInput label="INCREMENT BY" value={seqIncrement} onChange={setSeqIncrement} disabled={action !== 'sequence' && !sequenceEnabled} />
            <LabelledInput label="MINVALUE" value={seqMin} onChange={setSeqMin} disabled={action !== 'sequence' && !sequenceEnabled} />
            <LabelledInput label="MAXVALUE" value={seqMax} onChange={setSeqMax} disabled={action !== 'sequence' && !sequenceEnabled} />
            <LabelledInput label="CACHE" value={seqCache} onChange={setSeqCache} disabled={action !== 'sequence' && !sequenceEnabled} />
          </div>
        </div>
      )}

      {/* ── Sequence GRANTs ────────────────────────────────── */}
      {showSequenceGrants && (action === 'grant-sequences' || (seqGrantEnabled && (action === 'sequence' || sequenceEnabled))) && (
        <GrantSection
          title="Sequence GRANTs"
          enabled={action === 'grant-sequences' || seqGrantEnabled}
          role={seqGrantRole} onRoleChange={setSeqGrantRole}
          privs={seqGrantPrivs} onTogglePriv={p => togglePriv(seqGrantPrivs, setSeqGrantPrivs, p)}
          privOptions={['USAGE', 'SELECT', 'UPDATE']}
          disabled={action !== 'grant-sequences' && action !== 'sequence' && !sequenceEnabled}
        />
      )}

      {/* Change name hint */}
      <div className="ddl-hint-card">
        <label className="ddl-col-label">Change name hint (optional) <FieldHint text="A short slug used as part of the generated change folder name. Lowercase letters, digits, and underscores only." example="add_email_column, create_audit_table" /></label>
        <input className="ddl-input" value={changeNameHint} onChange={e => setChangeNameHint(e.target.value)}
          placeholder="snake_case name (optional)" />
        {changeNameHint && !/^[a-z][a-z0-9_]*$/.test(changeNameHint) && (
          <div className="ddl-field-warn"><WarningTriangleIcon size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />Use lowercase letters, digits and underscores only — must start with a letter</div>
        )}
      </div>

      {/* Metadata */}
      <details className="ddl-card ddl-more">
        <summary><TagIcon size={13} />Tags, ticket, dependencies, author <span>optional, the AI fills what is empty</span></summary>
        <div className="ddl-col-field" style={{ marginBottom: 8 }}>
          <label className="ddl-col-label">Tags <span style={{ fontWeight: 400, opacity: 0.6, fontSize: 11 }}>(comma-separated)</span></label>
          <input className="ddl-input" value={metaTags} onChange={e => setMetaTags(e.target.value)}
            placeholder="Comma-separated tags" />
        </div>
        <div className="ddl-col-field" style={{ marginBottom: 8 }}>
          <label className="ddl-col-label">Ticket <span style={{ fontWeight: 400, opacity: 0.6, fontSize: 11 }}>(change request)</span></label>
          <input className="ddl-input" value={metaTicket} onChange={e => setMetaTicket(e.target.value)}
            placeholder="Ticket or change request id" />
        </div>
        <div className="ddl-col-field" style={{ marginBottom: 8 }}>
          <label className="ddl-col-label">Requires <span style={{ fontWeight: 400, opacity: 0.6, fontSize: 11 }}>(depends on these change IDs)</span></label>
          <MultiSelectDropdown
            items={existingChanges.map(c => ({ value: c, label: c }))}
            selected={metaRequires}
            onChange={setMetaRequires}
            placeholder="Select dependencies…"
            allowCustom
          />
        </div>
        <div className="ddl-col-field">
          <label className="ddl-col-label">Author <FieldHint text="Who is making this change. Stored in change metadata. Auto-filled from git config if left blank." example="jdoe, alice.smith" /></label>
          <input className="ddl-input" value={metaAuthor} onChange={e => setMetaAuthor(e.target.value)}
            placeholder="Author" />
        </div>
      </details>

      {/* Actions */}
      <div className="ddl-actions">
        <ButtonView variant="primary" iconLeft={<WandIcon size={13} />} label="Generate DMCR request" onClick={handleGenerate} />
        <ButtonView variant="danger" iconLeft={<CloseIcon size={12} />} label="Cancel" onClick={handleCancel} />
      </div>
      {status && <div className={`ddl-status ${status.kind}`}>{status.msg}</div>}
    </div>
  );
}

/* ── Column row sub-component ──────────────────────────────────── */
function ColumnRow({ col, disabled, onChange, onDuplicate, onRemove }: {
  col: ColumnSpec; disabled: boolean;
  onChange: (p: Partial<ColumnSpec>) => void; onDuplicate: () => void; onRemove: () => void;
}) {
  // A type that is not one of the listed ones is a custom type: keep showing (and editing) it
  const listed = COMMON_TYPES.some(t => t.value !== '__custom__' && t.value === col.type);
  const isCustom = col.type === '__custom__' || (col.type.trim() !== '' && !listed);
  const [customType, setCustomType] = useState(isCustom && col.type !== '__custom__' ? col.type : '');

  const handleTypeChange = useCallback((val: string) => {
    if (val === '__custom__') {
      onChange({ type: customType.trim() || '__custom__' });
    } else {
      onChange({ type: val });
    }
  }, [onChange, customType]);

  // Committed as you type — not only on blur — so Generate always sees it
  const handleCustomChange = useCallback((v: string) => {
    setCustomType(v);
    onChange({ type: v.trim() || '__custom__' });
  }, [onChange]);

  return (
    <div className={`ddl-col-row${isCustom ? ' has-custom' : ''}`}>
      {disabled ? <span /> : <IconButtonView size="md" icon={<DuplicateIcon size={14} />} className="ddl-dup" onClick={onDuplicate} title="Duplicate column" />}
      <div className="ddl-col-field">
        <label className="ddl-col-label">Column name</label>
        <input className="ddl-input" value={col.name} disabled={disabled}
          onChange={e => onChange({ name: e.target.value })} placeholder="column_name" />
      </div>
      <div className="ddl-col-field">
        <label className="ddl-col-label">Data type</label>
        <SelectInputView size="md" options={COMMON_TYPES} value={isCustom ? '__custom__' : col.type} onChange={handleTypeChange} />
      </div>
      {isCustom && (
        <div className="ddl-col-field">
          <label className="ddl-col-label">Custom type</label>
          <input className="ddl-input" value={customType} disabled={disabled}
            onChange={e => handleCustomChange(e.target.value)}
            placeholder="Data type and constraints" />
        </div>
      )}
      {!disabled && <IconButtonView size="md" icon={<CloseIcon size={14} />} color="var(--dm-c-f87171)" className="ddl-remove" onClick={onRemove} title="Remove column" />}
    </div>
  );
}

/* ── Grant section sub-component ───────────────────────────────── */
function GrantSection({ title, enabled, onToggle, role, onRoleChange, privs, onTogglePriv, privOptions, disabled }: {
  title: string; enabled: boolean; onToggle?: () => void;
  role: string; onRoleChange: (v: string) => void;
  privs: string[]; onTogglePriv: (p: string) => void;
  privOptions: string[]; disabled?: boolean;
}) {
  return (
    <div className={`ddl-grant-section${disabled ? ' disabled' : ''}`}>
      {onToggle && (
        <label className="ddl-check-label">
          <CheckboxView checked={enabled} onChange={() => onToggle()} disabled={disabled} size="sm" accentColor="var(--dm-c-4f46e5)" />
          {title}
        </label>
      )}
      {!onToggle && <div className="ddl-grant-title">{title}</div>}
      <input className="ddl-input" value={role} onChange={e => onRoleChange(e.target.value)}
        placeholder="Role name" disabled={!enabled || disabled} />
      <div className="ddl-priv-row">
        {privOptions.map(p => (
          <label key={p} className="ddl-check-label small">
            <CheckboxView checked={privs.includes(p)}
              onChange={() => onTogglePriv(p)} disabled={!enabled || disabled} size="sm" accentColor="var(--dm-c-4f46e5)" />
            {p}
          </label>
        ))}
      </div>
    </div>
  );
}

/* ── Labelled input ────────────────────────────────────────────── */
function LabelledInput({ label, value, onChange, disabled }: {
  label: string; value: string; onChange: (v: string) => void; disabled?: boolean;
}) {
  return (
    <div className="ddl-col-field">
      <label className="ddl-col-label">{label}</label>
      <input className="ddl-input" value={value} onChange={e => onChange(e.target.value)} disabled={disabled} />
    </div>
  );
}
