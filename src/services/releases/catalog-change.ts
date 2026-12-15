import type { ReleaseCatalog } from '../../panel/main/handlers/release-handlers';

/** What an edit of releases.json did, for its commit message: "add release 2026-11-20 QuickStart", "project B not going" */
export function describeCatalogChange(before: ReleaseCatalog | null, after: ReleaseCatalog): string {
  const out: string[] = [];
  const only = (x: { environments?: string[] }) => (x.environments?.length ? `only for ${x.environments.join(', ')}` : 'for every environment again');
  const moved = (a: { environments?: string[] }, b: { environments?: string[] }) => JSON.stringify(a.environments ?? []) !== JSON.stringify(b.environments ?? []);
  const named = (x: { id: string; name?: string }) => (x.name ? `${x.id} ${x.name}` : x.id);
  const rel = new Map((before?.releases ?? []).map(r => [r.id, r]));
  for (const r of after.releases) {
    const o = rel.get(r.id);
    if (!o) out.push(`add release ${named(r)}${r.environments?.length ? ` (${only(r)})` : ''}`);
    else if (!!o.archived !== !!r.archived) out.push(`${r.archived ? 'archive' : 'unarchive'} release ${r.id}`);
    else if (moved(o, r)) out.push(`release ${r.id} ${only(r)}`);
    else if (JSON.stringify(o) !== JSON.stringify(r)) out.push(`edit release ${r.id}`);
    rel.delete(r.id);
  }
  for (const id of rel.keys()) out.push(`remove release ${id}`);
  const proj = new Map((before?.projects ?? []).map(p => [p.id, p]));
  for (const p of after.projects) {
    const o = proj.get(p.id);
    if (!o) out.push(`add project ${named(p)}${p.release ? ` to ${p.release}` : ''}`);
    else if (o.status !== p.status) out.push(p.status === 'dropped' ? `project ${p.id} not going` : `project ${p.id} going again`);
    else if (o.release !== p.release) out.push(p.release ? `move project ${p.id} to ${p.release}` : `unschedule project ${p.id}`);
    else if (moved(o, p)) out.push(`project ${p.id} ${only(p)}`);
    else if (JSON.stringify(o) !== JSON.stringify(p)) out.push(`edit project ${p.id}`);
    proj.delete(p.id);
  }
  for (const id of proj.keys()) out.push(`remove project ${id}`);
  const aa = after.settings?.auto_archive, ab = before?.settings?.auto_archive;
  if (aa && JSON.stringify(aa) !== JSON.stringify(ab)) out.push(aa.enabled ? `archive finished releases after ${aa.days} day${aa.days === 1 ? '' : 's'}` : 'turn automatic archiving off');
  if (!out.length) return 'update releases and projects';
  return out.length > 3 ? `${out.slice(0, 3).join(', ')} and ${out.length - 3} more` : out.join(', ');
}
