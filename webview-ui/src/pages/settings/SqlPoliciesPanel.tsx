import React, { useState, useEffect, useCallback } from 'react';
import { ButtonView, IconButtonView, LoaderView, PlusIcon, RenameIcon, ShieldCheckIcon, TextInputView, TrashIcon } from '@salilvnair/dui';
import { postMsg } from '../../vscode';
import type { ToastData } from '../../App';
import './SqlPoliciesPanel.css';

interface Props {
  addToast: (msg: string, type?: ToastData['type']) => void;
}

const EXAMPLE_POLICIES = [
  'All tables must have a created_at column',
  "Never DROP without a -- reason: comment",
  'ALTER TABLE ADD COLUMN must be nullable or have a DEFAULT',
  'No TRUNCATE in deploy.sql',
  'All foreign key columns must have an index',
];

export function SqlPoliciesPanel({ addToast }: Props) {
  const [policies, setPolicies] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [newPolicy, setNewPolicy] = useState('');
  const [editIdx, setEditIdx] = useState<number | null>(null);
  const [editVal, setEditVal] = useState('');

  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const msg = event.data;
      if (msg?.type === 'sqlPoliciesResult') {
        setPolicies(msg.payload?.policies ?? []);
        setLoading(false);
      }
      if (msg?.type === 'sqlPoliciesSaved') {
        setSaving(false);
        addToast('SQL policies saved', 'ok');
      }
    };
    window.addEventListener('message', handler);
    postMsg({ type: 'getSqlPolicies' });
    return () => window.removeEventListener('message', handler);
  }, [addToast]);

  const handleSave = useCallback((updated: string[]) => {
    setSaving(true);
    postMsg({ type: 'saveSqlPolicies', payload: { policies: updated } });
    setPolicies(updated);
  }, []);

  const handleAdd = () => {
    const trimmed = newPolicy.trim();
    if (!trimmed) return;
    const updated = [...policies, trimmed];
    handleSave(updated);
    setNewPolicy('');
  };

  const handleDelete = (idx: number) => {
    const updated = policies.filter((_, i) => i !== idx);
    handleSave(updated);
  };

  const handleEditCommit = (idx: number) => {
    const trimmed = editVal.trim();
    if (!trimmed) return;
    const updated = policies.map((p, i) => (i === idx ? trimmed : p));
    handleSave(updated);
    setEditIdx(null);
    setEditVal('');
  };

  const handleAddExample = (ex: string) => {
    if (policies.includes(ex)) return;
    const updated = [...policies, ex];
    handleSave(updated);
  };

  const left = EXAMPLE_POLICIES.filter(x => !policies.includes(x));
  return (
    <div className="sp">
      <header className="sp-head">
        <span className="sp-icon"><ShieldCheckIcon size={18} /></span>
        <div><h2>SQL Policies</h2><p>Rules the AI checks every generated change against. A broken one shows as a banner on the change card.</p></div>
      </header>

      <section className="sp-card">
        <div className="sp-add">
          <TextInputView size="md" width="fullWidth" value={newPolicy} placeholder="A rule every change must follow" aria-label="New policy"
            onChange={e => setNewPolicy(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') handleAdd(); }} />
          <ButtonView size="md" variant="primary" accentColor="var(--dm-c-6366f1)" iconLeft={<PlusIcon size={13} />} label="Add policy" onClick={handleAdd} disabled={!newPolicy.trim() || saving} />
        </div>
        {loading ? <div className="sp-empty"><LoaderView variant="dots" size="sm" label="Loading policies…" /></div>
          : !policies.length ? <div className="sp-empty"><ShieldCheckIcon size={20} /><b>No policies yet</b><span>Write one above, or add one of the examples.</span></div>
          : policies.map((p, i) => (
            <div key={i} className="sp-row">
              <span className="sp-num">{i + 1}</span>
              {editIdx === i ? <>
                <TextInputView size="md" width="fullWidth" autoFocus value={editVal} aria-label={`Policy ${i + 1}`} onChange={e => setEditVal(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleEditCommit(i); if (e.key === 'Escape') { e.stopPropagation(); setEditIdx(null); setEditVal(''); } }} />
                <ButtonView size="md" variant="primary" accentColor="var(--dm-c-6366f1)" label="Save" disabled={!editVal.trim() || saving} onClick={() => handleEditCommit(i)} />
                <ButtonView size="md" variant="ghost" label="Cancel" onClick={() => { setEditIdx(null); setEditVal(''); }} />
              </> : <>
                <span className="sp-text">{p}</span>
                <IconButtonView size="md" variant="ghost" icon={<RenameIcon size={13} />} title="Edit policy" aria-label={`Edit policy ${i + 1}`} disabled={saving} onClick={() => { setEditIdx(i); setEditVal(p); }} />
                <IconButtonView size="md" variant="ghost" icon={<TrashIcon size={13} />} title="Delete policy" aria-label={`Delete policy ${i + 1}`} disabled={saving} onClick={() => { setEditIdx(null); handleDelete(i); }} />
              </>}
            </div>
          ))}
      </section>

      {left.length > 0 && (
        <section className="sp-card">
          <div className="sp-title">Examples</div>
          {left.map(ex => (
            <div key={ex} className="sp-row">
              <span className="sp-text">{ex}</span>
              <ButtonView size="md" variant="secondary" iconLeft={<PlusIcon size={12} />} label="Add" aria-label={`Add: ${ex}`} disabled={saving || loading} onClick={() => handleAddExample(ex)} />
            </div>
          ))}
        </section>
      )}
      <p className="sp-foot">Policies are kept on this computer. They are checked each time a change card opens.</p>
    </div>
  );
}
