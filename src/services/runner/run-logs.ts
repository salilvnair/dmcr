/**
 * The full log of each deploy and rollback DMCR ran on this PC, kept next to dmcr.cfg and named after its deployment
 * id, for the Deployments tab. What ran it, when and on what is in the database (dmcr.event_log); this is only what
 * the runner printed, connection passwords left out by the runner. The newest KEEP are kept.
 */
import * as fs from 'fs';
import * as path from 'path';
import { getUserCfgPath } from '../../storage/runner-paths';

const KEEP = 300;
const MOST = 2_000_000;   // characters of one log

function logsDir(): string | null {
  const cfg = getUserCfgPath();
  return cfg ? path.join(path.dirname(cfg), 'run-logs') : null;
}

/** "Deployment f7a9cb5 on prod: …" -> f7a9cb5 and prod */
export function deploymentOf(log: string): { id: string; env: string } | null {
  const m = [...log.replace(/\x1b\[[0-9;]*[mA-Za-z]/g, '').matchAll(/\bDeployment ([0-9a-f]{7,40}) on ([A-Za-z][\w-]*):/g)].pop();
  return m ? { id: m[1].slice(0, 7), env: m[2] } : null;
}

export function saveRunLog(args: string[], log: string): void {
  try {
    const dir = logsDir(), d = deploymentOf(log);
    if (!dir || !d) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${d.env}-${d.id}.log`), `dmcr ${args.join(' ')}\n${log.length > MOST ? log.slice(-MOST) : log}`, { encoding: 'utf8', mode: 0o600 });
    const all = fs.readdirSync(dir).filter(f => f.endsWith('.log')).map(f => ({ f, at: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const x of all.slice(KEEP)) fs.unlinkSync(path.join(dir, x.f));
  } catch { /* the log is a convenience: the deploy stands */ }
}

/** The saved log of a deployment; null when it ran somewhere else (or before DMCR kept logs) */
export function readRunLog(env: string, id: string): { command: string; log: string } | null {
  const dir = logsDir();
  if (!dir || !/^[0-9a-f]{7,40}$/.test(id) || !/^[A-Za-z][\w-]*$/.test(env)) return null;
  try {
    const text = fs.readFileSync(path.join(dir, `${env}-${id.slice(0, 7)}.log`), 'utf8'), at = text.indexOf('\n');
    return { command: text.slice(0, at).replace(/^dmcr /, ''), log: text.slice(at + 1) };
  } catch { return null; }
}
