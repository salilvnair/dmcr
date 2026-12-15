import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRightIcon, CodeIcon, DatabaseTableIcon, EyeIcon, HashIcon, IconButtonView, RefreshIcon, SearchIcon } from '@salilvnair/dui';
import { postMsg } from '../vscode';
import { MOST_RESULTS, searchNames } from '../services/searchNames';
import './EditExisting.css';
import './SideRail.css';

export type UpdateKind = 'routine' | 'view' | 'sequence' | 'table';
type Item = { name: string; detail: string; columns?: string };

const WHAT: Record<UpdateKind, { one: string; many: string; next: string }> = {
  routine: { one: 'function or procedure', many: 'functions or procedures', next: 'Freeform opens with its current definition. Change it there and generate: deploy replaces it, revert puts this version back.' },
  view: { one: 'view', many: 'views', next: 'Freeform opens with its current definition. Change it there and generate: deploy replaces it, revert puts this version back.' },
  sequence: { one: 'sequence', many: 'sequences', next: 'Freeform opens with an ALTER SEQUENCE holding its current settings. Change what you need there and generate.' },
  table: { one: 'table', many: 'tables', next: 'Freeform opens with the statement started for you and the table as it is now. Fill it in and generate: DMCR keeps the old rows so revert can put them back.' },
};
const ICON: Record<UpdateKind, ReactNode> = { routine: <CodeIcon size={14} />, view: <EyeIcon size={14} />, sequence: <HashIcon size={14} />, table: <DatabaseTableIcon size={14} /> };
const ALTER = { ...WHAT.table, next: 'Freeform opens with ALTER TABLE started and the table as it is now. Write what should change (ALTER COLUMN, DROP COLUMN, ADD CONSTRAINT) and generate.' };

/** Something that exists already, picked from the test database and opened in Freeform to be changed. */
export default function EditExisting({ kind, op = 'update' }: { kind: UpdateKind; op?: 'update' | 'delete' | 'alter' }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [env, setEnv] = useState('');
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [opening, setOpening] = useState('');
  const what = op === 'alter' ? ALTER : WHAT[kind];

  const load = () => { setItems(null); setError(''); postMsg({ type: 'listUpdatable', payload: { kind } }); };
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const { type, payload } = e.data ?? {};
      if (payload?.kind !== kind) return;
      if (type === 'updatable') { setItems(payload.items ?? []); setEnv(payload.env ?? ''); setError(payload.error ?? ''); }
      if (type === 'updatableOpened') { setOpening(''); if (payload.error) setError(payload.error); }
    };
    window.addEventListener('message', h);
    setFilter(''); load();
    return () => window.removeEventListener('message', h);
  }, [kind]);

  useEffect(() => { setFilter(''); }, [op]);
  const typed = filter.trim(), hits = searchNames(items ?? [], filter), shown = hits.slice(0, MOST_RESULTS);
  const open = (i: Item) => { setOpening(`${i.name}(${i.detail})`); setError(''); postMsg({ type: 'openUpdatable', payload: { kind, name: i.name, detail: i.detail, op } }); };

  return (
    <>
      <div className="eex-hint">Pick a {what.one}{env ? <> from <b>{env}</b></> : null}. {what.next}</div>
      <div className="tbp">
        <label className="tbp-search"><SearchIcon size={14} /><input value={filter} onChange={e => setFilter(e.target.value)} placeholder={items?.length ? `Type to search ${items.length} ${items.length === 1 ? what.one : what.many}` : `Find a ${what.one}`} aria-label={`Find a ${what.one}`} />
          {env && <span className="tbp-env">{env}</span>}<IconButtonView size="sm" variant="ghost" icon={<RefreshIcon size={13} />} tooltip="Read the list again" onClick={load} /></label>
        {(error || !items?.length || typed) && <div className="tbp-list">
          {error && <div className="tbp-note tbp-note--error">Could not read the database: {error}</div>}
          {!error && items === null && <div className="tbp-note">Reading the database…</div>}
          {!error && items !== null && !shown.length && <div className="tbp-note">{items.length ? 'Nothing matches.' : `There are no ${what.many} yet.`}</div>}
          {shown.map(i => {
            const busy = opening === `${i.name}(${i.detail})`;
            return (
              <button key={`${i.name}(${i.detail})`} type="button" className="tbp-row" disabled={!!opening} onClick={() => open(i)}>
                {ICON[kind]}<span className="tbp-name"><b>{i.name}</b>{kind === 'routine' ? <small>({i.detail})</small> : i.columns && <small>{i.columns}</small>}</span>
                <small style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{kind === 'table' && i.detail ? `${i.detail} · ` : ''}{busy ? 'Opening…' : op === 'delete' ? 'Delete rows' : op === 'alter' ? 'Change' : kind === 'table' ? 'Update rows' : 'Edit'}<ChevronRightIcon size={13} /></small>
              </button>
            );
          })}
          {hits.length > MOST_RESULTS && <div className="tbp-note">{hits.length - MOST_RESULTS} more. Keep typing to narrow it down.</div>}
        </div>}
      </div>
    </>
  );
}
