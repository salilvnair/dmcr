import { useRef } from 'react';

/**
 * A form reports each value to the app, which hands it back as initialState. Typing fast, an older value can come back
 * after a newer one was typed and overwrite it. `sent` notes what the form reported; `isOwn` says a value is only that.
 */
export function useOwnEcho(): { sent: (v: string) => void; isOwn: (v: string) => boolean } {
  const waiting = useRef<string[]>([]);
  const api = useRef({
    sent: (v: string) => { waiting.current.push(v); },
    // values come back in order, some skipped: up to this one is settled. One from outside (a prefill) settles them all.
    isOwn: (v: string) => { const i = waiting.current.indexOf(v); waiting.current.splice(0, i < 0 ? waiting.current.length : i + 1); return i >= 0; },
  });
  return api.current;
}
