import { useEffect, useRef, useState } from 'react';
import { CodeBlockView, LoaderView, ModalView } from '@salilvnair/dui';
import { getVsCodeApi } from '../vscode';

export type DdlTarget = { serverId?: string; schema: string; name: string; nodeType: string };
let nextRequest = 1;

/** The current definition of an object picked in the Schema Explorer (sidebar or Assistant). */
export default function DdlModal({ target, onClose }: { target: DdlTarget | null; onClose: () => void }) {
  const [ddl, setDdl] = useState('');
  const [error, setError] = useState('');
  const request = useRef(0);
  useEffect(() => {
    const h = (e: MessageEvent) => {
      const { type, payload } = e.data ?? {};
      if (type !== 'objectDdl' || payload?.requestId !== request.current) return;
      setDdl(payload.ddl ?? ''); setError(payload.error ?? '');
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);
  useEffect(() => {
    setDdl(''); setError('');
    if (!target) return;
    request.current = nextRequest++;
    getVsCodeApi().postMessage({ type: 'objectDdl', payload: { requestId: request.current, ...target } });
  }, [target]);
  return (
    <ModalView open={!!target} onClose={onClose} title={target?.name ?? ''} size="lg">
      {error ? <div style={{ color: 'var(--dm-c-f87171)', fontSize: 12.5 }}>Could not read it: {error}</div>
        : ddl ? <CodeBlockView code={ddl.trim()} language="sql" maxHeight="60vh" style={{ minWidth: 0 }} />
        : <LoaderView variant="spinner" size="md" />}
    </ModalView>
  );
}
