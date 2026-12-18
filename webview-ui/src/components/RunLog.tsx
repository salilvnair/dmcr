import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckIcon, ChevronRightIcon, CloseIcon, IconButtonView, LoaderView, TogglePillView } from '@salilvnair/dui';
import { CopyIconSwap } from './CopyButton';
import { VirtualTerm, type OutputLine, type RunBlock } from '../pages/runner/VirtualTerm';
import '../pages/runner/RunnerPage.css';
import './RunLog.css';

type Line = OutputLine & { text: string; debug: boolean };
export type LoggedRun = { block: RunBlock; lines: Line[] };

const plain = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&');
// dmcr.ps1 writes INFO / APPLY / DEBUG…, dmcr.sh a sign; a line with neither goes on from the one before it
const HEAD = /^\s*(?:(INFO|INIT|APPLY|VERIFY|REVERT|SKIP|DONE|WARN|ERROR|DEBUG)\s|([›◆●◌↺○✓▲✗✕·])\s)/;

function readRuns(t: VirtualTerm): LoggedRun[] {
  return t.getBlocks().map(b => {
    let debug = false;
    return { block: { ...b }, lines: t.getLines().filter(l => l.runId === b.id).map(l => {
      const text = plain(l.html), m = HEAD.exec(text);
      if (m) debug = m[1] === 'DEBUG' || m[2] === '·';
      return { ...l, text, debug };
    }) };
  });
}

/** What runner commands print while they work, the debug log included. `start(args, true)` forgets the runs before it. */
export function useRunLog() {
  const term = useRef(new VirtualTerm());
  const timer = useRef(0);
  const [runs, setRuns] = useState<LoggedRun[]>([]);
  const act = useMemo(() => {
    const show = () => { window.clearTimeout(timer.current); timer.current = 0; setRuns(readRuns(term.current)); };
    return {
      reset: () => { term.current = new VirtualTerm(); setRuns([]); },
      start: (args: string[], fresh = false) => { if (fresh) term.current = new VirtualTerm(); term.current.startBlock(args.join(' ')); show(); },
      // hundreds of lines can come at once: drawn a few times a second
      add: (text: string, ansi?: string) => { term.current.write(ansi ?? text); if (!timer.current) timer.current = window.setTimeout(show, 150); },
      end: (ok: boolean) => { term.current.endBlock(ok ? 'done' : 'error'); show(); },
    };
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return { ...act, runs };
}

/** A log kept from an earlier run, as the same card */
export function pastRun(command: string, log: string, ok: boolean, ms?: number): LoggedRun {
  const t = new VirtualTerm();
  t.startBlock(command); t.write(log.endsWith('\n') ? log : `${log}\n`); t.endBlock(ok ? 'done' : 'error');
  const [run] = readRuns(t);
  return { ...run, block: { ...run.block, startedAt: 0, endedAt: ms ?? 0 } };
}

/** The log of each run, as a card like in the Runner tab: open while it works, folded once it is done unless you were reading it or it failed. */
export function RunLog({ runs }: { runs: LoggedRun[] }) {
  return runs.length ? <div className="rlog" data-testid="run-log">{runs.map(r => <RunLogCard key={`${r.block.id}-${r.block.startedAt}`} run={r} />)}</div> : null;
}

const MOST = 3000;

function RunLogCard({ run: { block, lines } }: { run: LoggedRun }) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const [debug, setDebug] = useState(true);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  const body = useRef<HTMLDivElement>(null);
  // follows the last line until you scroll up
  const follow = useRef(true);
  const running = block.status === 'running', failed = block.status === 'error';
  const open = toggled ?? (running || failed);
  const shown = debug ? lines : lines.filter(l => !l.debug);
  const [verb, ...rest] = block.label.split(' ');
  useEffect(() => { if (!running) return; const t = setInterval(() => setNow(Date.now()), 200); return () => clearInterval(t); }, [running]);
  useEffect(() => { const b = body.current; if (b && open && follow.current) b.scrollTop = b.scrollHeight; }, [lines.length, open, debug]);
  const copy = () => { void navigator.clipboard?.writeText(`dmcr ${block.label}\n${shown.map(l => l.text).join('\n')}`).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => undefined); };
  return (
    <div className={`rp-run-card rp-run-card--${block.status}`}>
      <div className="rp-run-card-header rlog-head" role="button" tabIndex={0} aria-expanded={open} title={open ? 'Hide the log' : 'Show the full log'}
        onClick={() => setToggled(!open)} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setToggled(!open); } }}>
        <div className="rp-run-card-cmd">
          <span className={`rp-run-card-chevron${open ? ' rp-run-card-chevron--open' : ''}`}><ChevronRightIcon size={12} /></span>
          <span className="rp-run-card-prefix">dmcr</span><span className="rp-run-card-verb">{verb}</span><span className="rp-run-card-args">{rest.join(' ')}</span>
        </div>
        <div className="rp-run-card-meta" onClick={e => e.stopPropagation()}>
          <span className="rp-run-card-elapsed">{block.endedAt === 0 ? '' : <>{(((block.endedAt ?? now) - block.startedAt) / 1000).toFixed(1)}s</>}</span>
          <span className={`rp-run-badge rp-run-badge--${block.status}`}>{running ? <><span className="rp-run-badge-spin" />Running</> : failed ? <><CloseIcon size={11} />Failed</> : <><CheckIcon size={11} />Done</>}</span>
          {open && <TogglePillView active={debug} onClick={() => setDebug(d => !d)} title={debug ? 'Show only the steps' : 'Show every query and the SQL sent too'}>Debug</TogglePillView>}
          <IconButtonView size="md" variant="ghost" icon={<CopyIconSwap copied={copied} size={12} />} title={copied ? 'Copied' : 'Copy the log'} aria-label="Copy the log" disabled={!lines.length} onClick={copy} />
        </div>
      </div>
      {open && <div ref={body} className="rp-run-card-body rlog-body" onWheel={() => { if (running) setToggled(true); }} onMouseDown={() => { if (running) setToggled(true); }} onScroll={e => { const b = e.currentTarget; follow.current = b.scrollHeight - b.scrollTop - b.clientHeight < 30; }}>
        {!shown.length && (running ? <LoaderView variant="dots" size="sm" label="Waiting for output…" /> : <div className="rp-output-line">Nothing was printed.</div>)}
        {shown.length > MOST && <div className="rp-output-line">{shown.length - MOST} earlier lines: copy the log to get them all.</div>}
        {shown.slice(-MOST).map(l => <div key={l.id} className={`rp-output-line${l.debug ? ' rlog-debug' : ''}`} dangerouslySetInnerHTML={{ __html: l.html || '&nbsp;' }} />)}
      </div>}
    </div>
  );
}
