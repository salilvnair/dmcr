import { BlockedIcon, CheckCircleIcon, DatabaseTableIcon, HistoryClockIcon, InfoCircleIcon, WarningTriangleIcon, WrenchToolIcon } from '@salilvnair/dui';
import './SelfCheckBanner.css';
import { LockLintList, type LintFinding } from './LockLint';

export type SelfCheck = {
  status: 'passed' | 'failed' | 'skipped';
  message: string;
  error?: string;
  env?: string;
  ms: number;
  rounds: number;
  fixed?: string[];
  repairNote?: string;
  lint?: LintFinding[];
  /** what this change adds that a saved change already adds (column, table, type, sequence) */
  duplicates?: { changeId: string; project: string; object: string }[];
  /** how the revert of each replaced function / procedure / view was made */
  previous?: { object: string; from: string; how: 'exact' | 'pinned' | 'new' | 'unknown'; why?: string }[];
  /** definitions too big to send to the AI (the limit is in Settings > LLM Provider) */
  notSent?: { objects: string[]; limit: number; byModel?: boolean };
};

/** What happened when DMCR ran the generated change for real (rolled back) before showing it. */
export default function SelfCheckBanner({ check }: { check?: SelfCheck }) {
  if (!check) return null;
  const Icon = check.status === 'passed' ? CheckCircleIcon : check.status === 'failed' ? WarningTriangleIcon : InfoCircleIcon;
  const secs = (check.ms / 1000).toFixed(1);
  return (
    <div className={`scb scb--${check.status}`}>
      <div className="scb-head">
        <Icon size={14} />
        <span className="scb-title">
          {check.status === 'passed' ? 'Self-check passed' : check.status === 'failed' ? 'Self-check failed' : 'Not test-run'}
        </span>
        <span className="scb-msg">{check.message}</span>
        <span className="scb-time">{secs}s</span>
      </div>
      {!!check.fixed?.length && (
        <div className="scb-fixed">
          {check.fixed.map((f, i) => (
            <div key={i}><WrenchToolIcon size={12} /><span>Fixed before you saw it: <code>{f}</code></span></div>
          ))}
        </div>
      )}
      {!!check.previous?.length && (
        <div className="scb-prev">
          {check.previous.map((p, i) => (
            <div key={i}>
              {p.how === 'unknown' ? <WarningTriangleIcon size={12} /> : p.how === 'new' ? <InfoCircleIcon size={12} /> : /^live /.test(p.from) ? <DatabaseTableIcon size={12} /> : <HistoryClockIcon size={12} />}
              <span>{p.how === 'unknown'
                ? <>DMCR could not read the database ({p.why}), so it does not know if <code>{p.object}</code> existed before. Check revert.sql: it must put the old definition back, not drop it</>
                : p.how === 'new'
                ? <>New: <code>{p.object}</code> was not defined before, so revert drops it</>
                : p.how === 'exact'
                  ? <>Revert restores <code>{p.object}</code> word for word, from <b>{p.from}</b></>
                  : <>Revert puts back <code>{p.object}</code> word for word, from <b>{p.from}</b></>}</span>
            </div>
          ))}
        </div>
      )}
      {!!check.notSent?.objects.length && (
        <div className="scb-prev">
          <div>
            <WarningTriangleIcon size={12} />
            <span>Too big to send to the AI: <code>{check.notSent.objects.join(', ')}</code>. Check the parts that use {check.notSent.objects.length === 1 ? 'it' : 'them'}, or {check.notSent.byModel ? 'pick an AI model that takes more text' : `raise the limit (${check.notSent.limit.toLocaleString('en-US')} characters)`} in Settings, LLM Provider</span>
          </div>
        </div>
      )}
      {check.error && check.status !== 'passed' && <pre className="scb-error">{check.error}</pre>}
      {check.repairNote && <div className="scb-note">{check.repairNote}</div>}
      {!!check.duplicates?.length && (
        <div className="scb-dup">
          <div className="scb-dup-head"><BlockedIcon size={13} /><b>Already added by another change</b><span>one owner per object</span></div>
          {check.duplicates.map((d, i) => (
            <div key={i} className="scb-dup-item">
              <code>{d.changeId}</code>{d.project && <> (project <b>{d.project}</b>)</>} adds <b>{d.object}</b> too.
            </div>
          ))}
          <div className="scb-dup-why">
            Two changes that add the same object: the one that deploys second fails (already exists), or, written to skip when it exists,
            rolling back either one takes it away from the other.
          </div>
          <div className="scb-dup-fix">
            <b>Instead:</b> don't save this one. Changes that need it require <code>{check.duplicates[0].changeId}</code>.
          </div>
        </div>
      )}
      <LockLintList findings={check.lint} />
    </div>
  );
}
