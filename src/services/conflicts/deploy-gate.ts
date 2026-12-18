/**
 * The deploy gate: conflicts between changes (Releases › Conflicts) that no merge change or "keep order" resolves,
 * where a deploy would apply one side. Deploying then would let the later change silently replace the earlier
 * one, so DMCR Web and both runners (through dmcr_conflicts.cjs) refuse the deploy. No vscode.
 */
import * as fs from 'fs';
import * as path from 'path';
import { analyzeConflicts, type Side } from './analyze';
import { loadChangeInputs, readResolutions } from './inputs';

export type GateSide = { change_id: string; project: string; created_by?: string };
export type UnresolvedConflict = { object: string; label: string; ours: GateSide; theirs: GateSide };

/**
 * Unresolved conflicts with a side the deploy applies (`deploys` says which sides it applies). `env`: where it deploys
 * to. A hotfix goes to its own environment before any merge: the other side is not there. The other side goes there
 * only together with the merge change, else it would put the old lines back over the hotfix.
 */
export function unresolvedConflicts(dir: string, deploys: (side: Pick<Side, 'changeId' | 'project' | 'release'>) => boolean, env = ''): UnresolvedConflict[] {
  const changes = loadChangeInputs(dir);
  const goes = (id: string) => { const c = changes.find(x => x.id === id); return !!c && deploys({ changeId: c.id, project: c.project || '(no project)', release: c.release }); };
  const report = analyzeConflicts(changes, readResolutions(dir), '');
  const side = (x: Side): GateSide => {
    let by = '';
    try { by = String(JSON.parse(fs.readFileSync(path.join(dir, x.changeId, 'meta.json'), 'utf8').replace(/^﻿/, '')).created_by ?? '').trim(); } catch { /* no meta.json */ }
    return { change_id: x.changeId, project: x.project, ...(by ? { created_by: by } : {}) };
  };
  return report.conflicts
    .filter(c => {
      const ours = deploys(c.ours), theirs = deploys(c.theirs);
      if (!ours && !theirs) return false;
      if (c.hotfix && env && c.hotfix.env.toLowerCase() === env.toLowerCase() && !theirs) return false;
      if (!c.resolved) return true;
      return !!c.hotfix && c.resolved.resolution === 'merge' && !!c.resolved.changeId && !goes(c.resolved.changeId);
    })
    .map(c => ({ object: c.object, label: c.resolved ? `deploy it together with its merge ${c.resolved.changeId}` : c.label, ours: side(c.ours), theirs: side(c.theirs) }));
}
