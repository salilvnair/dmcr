import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { CodeBlockView, ComboBoxView } from '@salilvnair/dui';
import { postMsg } from '../vscode';
import './CurrentTables.css';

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

/** A table name: pick one that exists, or type any. */
export function TableNameInput({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const [tables, setTables] = useState<string[]>([]);
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const { type, payload } = e.data ?? {};
      if (type === 'updatable' && payload?.kind === 'table') setTables((payload.items ?? []).map((i: { name: string }) => i.name));
    };
    window.addEventListener('message', h);
    postMsg({ type: 'listUpdatable', payload: { kind: 'table' } });
    return () => window.removeEventListener('message', h);
  }, []);
  // the list closes on a click elsewhere; Tab and Escape close it too, and a complete name needs no list
  const close = (e: KeyboardEvent) => { if (e.key === 'Tab' || e.key === 'Escape') document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); };
  const options = tables.includes(value) ? [] : tables.map(t => ({ value: t, label: t }));
  return <div style={{ flex: 1, minWidth: 0 }} onKeyDown={close}><ComboBoxView options={options} value={value} onChange={onChange} disabled={disabled} placeholder="table" style={{ width: '100%' }} /></div>;
}
