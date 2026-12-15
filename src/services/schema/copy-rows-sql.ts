/**
 * The change that copies rows from one environment to another (DML > Copy rows, and the Assistant's card): the picked
 * rows the target does not have, and, when asked, the values that differ. Never deletes anything on the target.
 */
import { lit, qi, syncChangeSql, type ChangedRow, type DataDiffResult, type DataRow } from './data-diff';

export type CopySpec = {
  table: string; source: string; target: string;
  /** what rows are matched by; empty = the whole row */
  keyColumns: string[]; columns: string[];
  added: DataRow[]; changed: ChangedRow[];
  /** a key column the database counts itself (serial, identity) and whose values are copied: its counter must move past them */
  countedKey?: string;
};

/** 'out-and-back': the same change the other way round, for a test run where the rows already are */
export function copyRowsSql(s: CopySpec, mode: 'copy' | 'out-and-back' = 'copy'): { deploySql: string; verifySql: string; revertSql: string } {
  const back = mode === 'out-and-back';
  const d: DataDiffResult = {
    table: s.table, sourceSchema: '', targetSchema: '', keyColumns: s.keyColumns, keyKind: s.keyColumns.length ? 'chosen' : 'none', tableKey: s.keyColumns, columns: s.columns,
    onlyInSourceColumns: [], onlyInTargetColumns: [], ignored: [], sourceRows: 0, targetRows: 0, same: 0, complete: true, truncated: false, ms: 0,
    counts: { added: back ? 0 : s.added.length, removed: back ? s.added.length : 0, changed: s.changed.length },
    added: back ? [] : s.added, removed: back ? s.added : [],
    changed: back ? s.changed.map(c => ({ ...c, source: c.target, target: c.source })) : s.changed,
  };
  const q = syncChangeSql(d, { deletes: back, sourceName: s.source });
  const head = `-- ${s.table}: ${[s.added.length ? `${s.added.length} row${s.added.length === 1 ? '' : 's'} ${s.source} has and ${s.target} did not` : '', s.changed.length ? `${s.changed.length} row${s.changed.length === 1 ? '' : 's'} with ${s.source}'s values` : ''].filter(Boolean).join(', ')}`;
  let deploySql = back ? q.deploy : q.deploy.replace(/^--.*$/m, () => head);
  if (!back && s.countedKey && s.added.length) {
    const seq = `pg_get_serial_sequence(${lit(qi(s.table))}, ${lit(s.countedKey)})`;
    deploySql += `-- the next new ${s.table} row gets a number after the copied ones\nSELECT setval(${seq}, GREATEST((SELECT max(${qi(s.countedKey)}) FROM ${qi(s.table)}), nextval(${seq})));\n`;
  }
  return { deploySql, verifySql: q.verify, revertSql: q.revert };
}

/** The environments to deploy to, in order: the target, and the ones it only takes changes from, back to the source. */
export function deployPath(source: string, target: string, promoteFrom: Record<string, string>): string[] {
  const path: string[] = [];
  for (let e = target; e && e !== source && !path.includes(e); e = promoteFrom[e] ?? '') path.unshift(e);
  return path;
}
