import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { MOST_RESULTS, searchNames } from '../services/searchNames';
import { CodeBlockView, DatabaseTableIcon, SearchIcon } from '@salilvnair/dui';
import { postMsg } from '../vscode';
import './CurrentTables.css';
import './SideRail.css';

export type TableColumn = { name: string; type: string; notNull: boolean; def: string | null; filled: boolean };
export type TableInfo = { name: string; ddl: string; columns: TableColumn[] };
export type CurrentTablesState = { env: string; tables: TableInfo[]; error: string; loading: boolean };

const NONE: CurrentTablesState = { env: '', tables: [], error: '', loading: false };
/** a typed table name as the database knows it: no ${schema}. or quotes */
const clean = (n: string) => n.trim().replace(/^\$\{schema\}\./, '').replace(/"/g, '');
let nextRequest = 1;

/** What the named tables look like now on the test database; read again only when the names change. */
export function useCurrentTables(names: string[]): CurrentTablesState {
  const [state, setState] = useState<CurrentTablesState>(NONE);
  const request = useRef('');
  const key = [...new Set(names.map(clean).filter(Boolean))].join('\n');
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const { type, payload } = e.data ?? {};
      if (type !== 'currentTables' || !request.current || payload?.requestId !== request.current) return;
      setState({ env: payload.env ?? '', tables: payload.tables ?? [], error: payload.error ?? '', loading: false });
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);
  useEffect(() => {
    request.current = '';
    if (!key) { setState(NONE); return; }
    setState(s => ({ ...s, loading: true }));
    const t = setTimeout(() => {
      request.current = `tables-${nextRequest++}`;
      postMsg({ type: 'currentTables', payload: { requestId: request.current, names: key.split('\n') } });
    }, 500);
    return () => clearTimeout(t);
  }, [key]);
  return state;
}

export const findTable = (s: CurrentTablesState, name: string) =>
  s.tables.find(t => t.name.toLowerCase() === clean(name).split('.').pop()!.toLowerCase());

/** The current definition of each table. Says so when the database could not be read; nothing for names that are not tables there. */
export function CurrentTables({ state }: { state: CurrentTablesState }) {
  const [closed, setClosed] = useState<Set<string>>(new Set());
  if (state.error) return <div className="ctb-note ctb-note--error">Could not read the table from {state.env || 'the database'}: {state.error}</div>;
  if (!state.tables.length) return state.loading ? <div className="ctb-note">Looking up the table…</div> : null;
  const toggle = (n: string) => setClosed(p => { const s = new Set(p); if (!s.delete(n)) s.add(n); return s; });
  return (
    <div className="ctb">
      {state.tables.map(t => (
        <div key={t.name}>
          <button type="button" className="ctb-head" aria-expanded={!closed.has(t.name)} onClick={() => toggle(t.name)}>
            <svg className={closed.has(t.name) ? '' : 'is-open'} width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 6 15 12 9 18" /></svg>
            <span><b>{t.name}</b> as it is now on {state.env}</span>
          </button>
          {!closed.has(t.name) && <CodeBlockView code={t.ddl.trim()} language="sql" maxHeight="260px" style={{ minWidth: 0 }} />}
        </div>
      ))}
    </div>
  );
}

/** The environment's tables (the test database), read once while it is shown */
export function useTables(): { env: string; tables: { name: string; detail: string; columns?: string }[] | null; error: string } {
  const [state, setState] = useState<{ env: string; tables: { name: string; detail: string; columns?: string }[] | null; error: string }>({ env: '', tables: null, error: '' });
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const { type, payload } = e.data ?? {};
      if (type === 'updatable' && payload?.kind === 'table') setState({ env: payload.env ?? '', tables: payload.items ?? [], error: payload.error ?? '' });
    };
    window.addEventListener('message', h);
    postMsg({ type: 'listUpdatable', payload: { kind: 'table' } });
    return () => window.removeEventListener('message', h);
  }, []);
  return state;
}

const TableIcon = () => <DatabaseTableIcon size={14} />;
/** A table: search and pick one that exists, or type any name. The list folds away once it is picked. */
export function TablePicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { env, tables, error } = useTables();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const q = value.trim().toLowerCase();
  const picked = tables?.find(t => t.name.toLowerCase() === clean(value).split('.').pop()!.toLowerCase());
  // only what was searched for: a real database has hundreds. Names that start with it come first.
  const hits = open ? searchNames(tables ?? [], clean(value).split('.').pop()!) : [], shown = hits.slice(0, MOST_RESULTS);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node) ) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);
  const move = (e: KeyboardEvent, d: number) => {
    const rows = [...(box.current?.querySelectorAll<HTMLElement>('.tbp-row') ?? [])], i = rows.indexOf(document.activeElement as HTMLElement);
    e.preventDefault(); (rows[i + d] ?? (d < 0 ? box.current?.querySelector('input') : undefined))?.focus();
  };
  return (
    <div ref={box} className="tbp" style={{ flex: 1, minWidth: 0 }} onKeyDown={e => { if (e.key === 'ArrowDown') { setOpen(true); move(e, 1); } else if (e.key === 'ArrowUp') move(e, -1); else if (e.key === 'Escape' || (e.key === 'Tab' && !shown.length)) setOpen(false); }}>
      <label className="tbp-search"><SearchIcon size={14} />
        <input value={value} placeholder={tables?.length ? `Type to search ${tables.length} ${tables.length === 1 ? 'table' : 'tables'}` : 'Type a table name'} spellCheck={false} aria-label="Table" onFocus={e => e.target.select()} onChange={e => { onChange(e.target.value); setOpen(true); }} />
        {picked && !shown.length && picked.detail && <span className="tbp-env">{picked.detail}</span>}
        {env && <span className="tbp-env">{env}</span>}</label>
      {(error || (open && q)) && <div className="tbp-list">
        {error ? <div className="tbp-note tbp-note--error">Could not read the tables: {error}</div> : tables === null ? <div className="tbp-note">Reading the tables…</div>
          : !tables.length ? <div className="tbp-note">There are no tables yet.</div> : !shown.length ? <div className="tbp-note">No table has that name{env ? ` on ${env}` : ''}. You can still use it.</div>
          : shown.map(t => <button key={t.name} type="button" className={`tbp-row${picked?.name === t.name ? ' is-on' : ''}`} onClick={() => { onChange(t.name); setOpen(false); }}><TableIcon /><span className="tbp-name"><b>{t.name}</b>{t.columns && <small>{t.columns}</small>}</span><small>{t.detail}</small></button>)}
        {hits.length > MOST_RESULTS && <div className="tbp-note">{hits.length - MOST_RESULTS} more. Keep typing to narrow it down.</div>}
      </div>}
    </div>
  );
}
