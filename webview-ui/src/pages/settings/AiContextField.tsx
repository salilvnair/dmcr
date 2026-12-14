import { useEffect, useState } from 'react';
import { ButtonView, CheckCircleIcon, DatabaseTableIcon, TextInputView } from '@salilvnair/dui';
import { postMsg } from '../../vscode';

type Limit = { limit: number; default: number; min: number; max: number };
const shown = (n: number) => n.toLocaleString('en-US');

/** How much of the database's definitions (CREATE TABLE, functions, types…) the AI gets with one request. */
export function AiContextField() {
  const [saved, setSaved] = useState<Limit | null>(null);
  const [text, setText] = useState('');
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.data?.type === 'aiContextLimit') { const p = e.data.payload as Limit; setSaved(p); setText(shown(p.limit)); }
    };
    window.addEventListener('message', handler);
    postMsg({ type: 'getAiContextLimit' });
    return () => window.removeEventListener('message', handler);
  }, []);
  if (!saved) return null;

  const n = Number(text.replace(/[\s,._]/g, ''));
  const ok = Number.isInteger(n) && n >= saved.min && n <= saved.max;
  const dirty = n !== saved.limit;
  const save = (limit: number) => postMsg({ type: 'saveAiContextLimit', payload: { limit } });
  return (
    <div className="bs-llm-config" style={{ marginTop: 20 }}>
      <div className="bs-settings-section-head">
        <DatabaseTableIcon size={16} />
        <h3 className="bs-settings-h3">Database definitions sent to the AI</h3>
      </div>
      <p className="bs-hint" style={{ marginBottom: 8 }}>
        Before the AI answers, DMCR reads the tables, functions, types and other objects you named and sends their current definitions along.
        This is the most it sends with one request. Objects are never cut in half: what your SQL changes goes first, and you are told what did not fit.
      </p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <TextInputView
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && dirty && ok) save(n); }}
          inputMode="numeric"
          aria-label="Most characters of definitions in one request"
          error={!ok}
          spellCheck={false}
          autoComplete="off"
          style={{ width: 130 }}
        />
        <span className="bs-hint" style={{ margin: 0 }}>characters</span>
        <ButtonView
          label={dirty ? 'Save' : 'Saved'}
          variant={dirty ? 'primary' : 'ghost'}
          accentColor="var(--dm-c-6366f1)"
          disabled={!dirty || !ok}
          iconLeft={dirty ? undefined : <CheckCircleIcon size={13} />}
          onClick={() => save(n)}
        />
        {saved.limit !== saved.default && <ButtonView variant="ghost" label={`Back to ${shown(saved.default)}`} onClick={() => save(saved.default)} />}
      </div>
      <p className="bs-hint" style={{ marginTop: 8 }}>
        {ok
          ? <>About {shown(Math.round(n / 3000) * 1000 || 1000)} tokens at most. More fits bigger functions, and costs more per request. Use less for a local model with a small context.</>
          : <>Enter a number from {shown(saved.min)} to {shown(saved.max)}.</>}
      </p>
    </div>
  );
}
