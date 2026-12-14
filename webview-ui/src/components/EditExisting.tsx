import { useEffect, useState } from 'react';
import { BulkEditIcon, ButtonView, IconButtonView, RefreshIcon } from '@salilvnair/dui';
import { postMsg } from '../vscode';
import './EditExisting.css';

export type UpdateKind = 'routine' | 'view' | 'sequence' | 'table';
type Item = { name: string; detail: string };

const WHAT: Record<UpdateKind, { one: string; many: string; next: string }> = {
  routine: { one: 'function or procedure', many: 'functions or procedures', next: 'Freeform opens with its current definition. Change it there and generate: deploy replaces it, revert puts this version back.' },
  view: { one: 'view', many: 'views', next: 'Freeform opens with its current definition. Change it there and generate: deploy replaces it, revert puts this version back.' },
  sequence: { one: 'sequence', many: 'sequences', next: 'Freeform opens with an ALTER SEQUENCE holding its current settings. Change what you need there and generate.' },
  table: { one: 'table', many: 'tables', next: 'Freeform opens with the statement started for you and the table as it is now. Fill it in and generate: DMCR keeps the old rows so revert can put them back.' },
};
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

  const shown = (items ?? []).filter(i => `${i.name} ${i.detail}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const open = (i: Item) => { setOpening(`${i.name}(${i.detail})`); setError(''); postMsg({ type: 'openUpdatable', payload: { kind, name: i.name, detail: i.detail, op } }); };

  return (
    <>
      <div className="eex-hint">Pick a {what.one}{env ? <> from <b>{env}</b></> : null}. {what.next}</div>
      <div className="eex-head">
        <input className="eex-filter" value={filter} onChange={e => setFilter(e.target.value)} placeholder={`Find a ${what.one}`} />
        <IconButtonView size="md" variant="ghost" icon={<RefreshIcon size={14} />} tooltip="Read the list again" onClick={load} />
      </div>
      {error && <div className="eex-note eex-note--error">Could not read the database: {error}</div>}
      {!error && items === null && <div className="eex-note">Reading the database…</div>}
      {!error && items !== null && !shown.length && <div className="eex-note">{items.length ? 'Nothing matches.' : `There are no ${what.many} yet.`}</div>}
      <div className="eex-list">
        {shown.map(i => (
          <div key={`${i.name}(${i.detail})`} className="eex-row">
            <div className="eex-name">{i.name}{kind === 'routine' && <span>({i.detail})</span>}</div>
            <ButtonView variant="ghost" iconLeft={<BulkEditIcon size={12} />} label={op === 'delete' ? 'Delete rows' : op === 'alter' ? 'Alter' : kind === 'table' ? 'Update rows' : 'Edit'}
              loading={opening === `${i.name}(${i.detail})`} onClick={() => open(i)} />
          </div>
        ))}
      </div>
    </>
  );
}
