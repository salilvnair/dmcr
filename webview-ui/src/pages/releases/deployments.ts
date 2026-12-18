/** What ran on each environment, from the runner's `events` (dmcr.event_log): one entry per deployment. No React. */
export type RunEvent = { id: number; event_at: string; action: string; change_id: string; status: string; message?: string | null; actor?: string | null; duration_ms?: number | null; deploy_id?: string | null };
export type Deployment = {
  key: string; env: string; /** deployment id; '' = one thing done by hand */ id: string; action: string; at: Date; actor: string; ms: number; ok: number; failed: number;
  changes: { id: string; ok: boolean; ms: number; message: string }[];
};

/** Sign-offs and tags change nothing in the database: not here */
const RUNS = new Set(['deploy', 'revert', 'manual', 'repair', 'baseline']);

export function groupRuns(byEnv: Record<string, RunEvent[]>): Deployment[] {
  const out = new Map<string, Deployment>();
  for (const [env, events] of Object.entries(byEnv)) {
    for (const e of events) {
      if (!RUNS.has(e.action) || e.change_id === '*') continue;
      const key = `${env}|${e.deploy_id || `#${e.id}`}`, ok = e.status === 'success';
      // event_at is UTC
      let d = out.get(key);
      if (!d) out.set(key, d = { key, env, id: e.deploy_id ?? '', action: e.action, at: new Date(`${e.event_at.replace(' ', 'T')}Z`), actor: e.actor ?? '', ms: 0, ok: 0, failed: 0, changes: [] });
      d.changes.push({ id: e.change_id, ok, ms: e.duration_ms ?? 0, message: (!ok || !e.deploy_id) && e.message ? e.message : '' });
      d.ms += e.duration_ms ?? 0;
      if (ok) d.ok++; else d.failed++;
    }
  }
  return [...out.values()].sort((a, b) => b.at.getTime() - a.at.getTime());
}
