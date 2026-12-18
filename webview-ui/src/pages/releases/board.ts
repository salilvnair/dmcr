/**
 * What the Releases tab shows: for every release, project and change, where it stands on each environment.
 * Plain functions (no React), covered by test/unit/releases-board.test.ts. The rules are the runner's: a change goes
 * to the environments its meta.json, its project and its release allow, and production (or any environment with a
 * promote_from) takes only what the environment before it has.
 */
export type Release = { id: string; name?: string; date?: string; status?: string; notes?: string; archived?: boolean; archived_at?: string; archived_auto?: boolean; keep_active?: boolean; environments?: string[] };
export type Project = { id: string; name?: string; type?: string; release?: string; status?: string; dropped_reason?: string; owner?: string; environments?: string[] };
export type AutoArchive = { enabled: boolean; days: number; test_only: boolean };
export type Catalog = { releases: Release[]; projects: Project[]; settings?: { auto_archive?: AutoArchive } };
export type BoardChange = { id: string; project: string; status: 'active' | 'dropped'; danger: boolean; environments?: string[]; requires?: string[]; /** a hotfix for this environment: it may go there first */ hotfix?: { env: string; reason?: string } };

export const AUTO_ARCHIVE_DEFAULT: AutoArchive = { enabled: true, days: 30, test_only: true };

const lc = (s: string) => s.toLowerCase();

/** Environments in the order changes move through them: as configured, production last. */
export function orderEnvs(envs: string[], prod: string): string[] {
  return prod && envs.includes(prod) ? [...envs.filter(e => e !== prod), prod] : [...envs];
}

/** The environment "Test only" stops at: the first one named like a test, else the last before production. */
export function testEnvOf(order: string[], prod: string): string {
  const rest = order.filter(e => e !== prod);
  return rest.find(e => /test|(^|[_-])(st|sit|qa)$/i.test(e)) ?? rest[rest.length - 1] ?? '';
}

/** A limit as it reads on a chip; '' = no limit. */
export function limitLabel(envs: string[] | undefined, order: string[], testEnv: string): string {
  if (!envs?.length) return '';
  const has = new Set(envs.map(lc));
  const known = order.filter(e => has.has(lc(e)));
  if (known.length === order.length) return '';
  if (!known.length) return `Only ${envs.join(', ')}`;
  const last = known[known.length - 1];
  // up to an environment, or that environment alone
  const upTo = order.slice(0, order.indexOf(last) + 1).length === known.length;
  if (last === testEnv && (upTo || known.length === 1)) return 'Test only';
  return upTo ? `Stops at ${last}` : `Only ${known.join(', ')}`;
}

/** on: applied there · ready: can be deployed now · manual: a danger_ change the DBA runs by hand · waiting: not on the
 *  environment before it yet · never: not for this environment · off: not going at all */
export type CellState = 'on' | 'ready' | 'manual' | 'waiting' | 'never' | 'off';
export type Counts = { on: number; total: number; ready: string[]; manual: string[]; waiting: number; never: number; off: number };

export class Board {
  readonly project = new Map<string, Project>();
  readonly release = new Map<string, Release>();
  readonly change = new Map<string, BoardChange>();
  private readonly byProject = new Map<string, BoardChange[]>();
  private readonly byRelease = new Map<string, Project[]>();

  constructor(
    readonly catalog: Catalog, readonly changes: BoardChange[], readonly order: string[],
    /** change ids applied on each environment; an environment not read yet is missing */
    readonly applied: Record<string, Set<string> | undefined>,
    readonly promoteFrom: Record<string, string> = {}, readonly prod = '',
  ) {
    for (const r of catalog.releases) { this.release.set(r.id, r); this.byRelease.set(r.id, []); }
    for (const p of catalog.projects) {
      this.project.set(p.id, p); this.byProject.set(p.id, []);
      const key = p.release && this.release.has(p.release) ? p.release : '';
      const list = this.byRelease.get(key);
      if (list) list.push(p); else this.byRelease.set(key, [p]);
    }
    for (const c of changes) {
      this.change.set(c.id, c);
      const key = c.project && this.project.has(c.project) ? c.project : '';
      const list = this.byProject.get(key);
      if (list) list.push(c); else this.byProject.set(key, [c]);
    }
  }

  /** The projects of a release; '' = the ones in no release */
  projectsOf(releaseId: string): Project[] { return this.byRelease.get(releaseId) ?? []; }
  /** The changes of a project; '' = the ones in no project */
  changesOf(projectId: string): BoardChange[] { return this.byProject.get(projectId) ?? []; }
  changesIn(releaseId: string): BoardChange[] { return this.projectsOf(releaseId).flatMap(p => this.changesOf(p.id)); }

  releaseOf(p: Project | undefined): Release | undefined { return p?.release ? this.release.get(p.release) : undefined; }
  notGoing(c: BoardChange): boolean { return c.status === 'dropped' || this.project.get(c.project)?.status === 'dropped'; }
  goesTo(c: BoardChange, env: string): boolean {
    const p = this.project.get(c.project);
    return [c.environments, p?.environments, this.releaseOf(p)?.environments].every(l => !l?.length || l.some(e => lc(e) === lc(env)));
  }
  projectGoesTo(p: Project, env: string): boolean {
    return [p.environments, this.releaseOf(p)?.environments].every(l => !l?.length || l.some(e => lc(e) === lc(env)));
  }

  isHotfixFor(c: BoardChange | undefined, env: string): boolean { return !!c?.hotfix && lc(c.hotfix.env) === lc(env); }
  /** Goes to `env` now although the environment before it does not have it */
  jumps(id: string, env: string): boolean { const from = this.promoteFrom[env]; return !!from && this.isHotfixFor(this.change.get(id), env) && !this.applied[from]?.has(id); }
  /** Hotfixes on their environment that the ones before it do not have yet */
  hotfixesToSync(): { change: BoardChange; on: string; missing: string[] }[] {
    if (!this.loaded) return [];
    return this.changes.filter(c => c.hotfix && !this.notGoing(c)).flatMap(c => {
      const at = this.order.findIndex(e => this.isHotfixFor(c, e));
      if (at < 0 || !this.applied[this.order[at]]?.has(c.id)) return [];
      const missing = this.order.slice(0, at).filter(e => this.goesTo(c, e) && !this.applied[e]?.has(c.id));
      return missing.length ? [{ change: c, on: this.order[at], missing }] : [];
    });
  }

  state(c: BoardChange, env: string): CellState {
    if (this.applied[env]?.has(c.id)) return 'on';
    if (this.notGoing(c)) return 'off';
    if (!this.goesTo(c, env)) return 'never';
    const from = this.promoteFrom[env];
    if (from && !this.applied[from]?.has(c.id) && !this.isHotfixFor(c, env)) return 'waiting';
    return c.danger ? 'manual' : 'ready';
  }

  count(changes: BoardChange[], env: string): Counts {
    const n: Counts = { on: 0, total: 0, ready: [], manual: [], waiting: 0, never: 0, off: 0 };
    for (const c of changes) {
      const s = this.state(c, env);
      if (s === 'never') { n.never++; continue; }
      if (s === 'off') { n.off++; continue; }
      n.total++;
      if (s === 'on') n.on++; else if (s === 'waiting') n.waiting++; else n[s].push(c.id);
    }
    return n;
  }

  /** Every environment has been read */
  get loaded(): boolean { return this.order.length > 0 && this.order.every(e => !!this.applied[e]); }
  /** Something of these still has an environment to reach */
  unfinished(changes: BoardChange[]): boolean {
    return changes.some(c => !this.notGoing(c) && this.order.some(e => this.goesTo(c, e) && !this.applied[e]?.has(c.id)));
  }
  /** Going somewhere, and on every environment it goes to */
  finished(changes: BoardChange[]): boolean {
    return this.loaded && changes.some(c => !this.notGoing(c) && this.order.some(e => this.goesTo(c, e))) && !this.unfinished(changes);
  }
  /** Why these cannot be deleted: something of them is deployed; '' = they can be */
  noDelete(changes: BoardChange[]): string {
    if (!changes.length) return '';
    if (!this.loaded) return 'Known once every environment is read';
    const on = this.order.filter(e => changes.some(c => this.applied[e]?.has(c.id)));
    return on.length ? `Deployed on ${on.join(' and ')}: roll it back first` : '';
  }
  /** Why these cannot be changed any more: all of it is live everywhere it goes; '' = they can be */
  noEdit(changes: BoardChange[]): string { return this.finished(changes) ? 'All of it is deployed, so it cannot be changed' : ''; }
  /** A release whose day has come, with everything in it everywhere: before that day more can still go in */
  releaseFinished(r: Release, today: string): boolean { return dayOf(r) <= today && this.finished(this.changesIn(r.id)); }
  /** The last environment (its place in `order`) one of these is applied on; -1 = none */
  furthest(changes: { id: string }[]): number {
    for (let i = this.order.length - 1; i >= 0; i--) if (changes.some(c => this.applied[this.order[i]]?.has(c.id))) return i;
    return -1;
  }

  /** `ids` plus the changes they require that can go to `env` now and are not there yet (theirs too); added: why each was. */
  withRequired(ids: string[], env: string): { ids: string[]; added: { id: string; neededBy: string }[] } {
    const out = new Set(ids);
    const added: { id: string; neededBy: string }[] = [];
    const walk = [...ids];
    while (walk.length) {
      const id = walk.pop()!;
      for (const req of this.change.get(id)?.requires ?? []) {
        const r = this.change.get(req);
        if (!r || out.has(req) || this.state(r, env) !== 'ready') continue;
        out.add(req); added.push({ id: req, neededBy: id }); walk.push(req);
      }
    }
    return { ids: this.changes.map(c => c.id).filter(id => out.has(id)), added };
  }

  /** Releases to archive by themselves today: finished, and their date `days` ago or more. Taken out of the archive by hand: never. */
  dueForArchive(today: string, rule: AutoArchive = this.catalog.settings?.auto_archive ?? AUTO_ARCHIVE_DEFAULT): Release[] {
    return this.loaded ? archiveList(this.waitingForArchive(today), rule).filter(x => x.on <= today).map(x => x.release) : [];
  }
  /** Finished, active and not kept by hand: what the archive rule is about */
  waitingForArchive(today: string): Finished[] {
    return this.catalog.releases.filter(r => !r.archived && !r.keep_active && this.releaseFinished(r, today))
      .map(release => ({ release, short: !!this.prod && !!release.environments?.length && !release.environments.some(e => lc(e) === lc(this.prod)) }));
  }
}

export function addDays(day: string, n: number): string {
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(t) ? '' : new Date(t + n * 86_400_000).toISOString().slice(0, 10);
}
const dayOf = (r: Release) => (/^\d{4}-\d{2}-\d{2}$/.test(r.date ?? '') ? r.date! : /^\d{4}-\d{2}-\d{2}$/.test(r.id) ? r.id : '');
/** The day a finished release archives by itself; '' = it has no date */
export function archiveDay(r: Release, rule: AutoArchive): string { const d = dayOf(r); return d ? addDays(d, rule.days) : ''; }

/** `short`: it never goes to production */
export type Finished = { release: Release; short: boolean };
/** When this rule archives each finished release, the next one first */
export function archiveList(list: Finished[], rule: AutoArchive): { release: Release; on: string }[] {
  return !rule.enabled ? [] : list.filter(f => rule.test_only || !f.short).map(f => ({ release: f.release, on: archiveDay(f.release, rule) })).filter(x => x.on !== '').sort((a, b) => a.on.localeCompare(b.on));
}
/** The finished releases the Releases tab last worked out, for Settings. Null until it has read every environment. */
let known: Finished[] | null = null;
const listeners = new Set<() => void>();
export const finishedStore = {
  get: () => known,
  set(list: Finished[] | null) { known = list; listeners.forEach(f => f()); },
  subscribe(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; },
};

export type Group = { key: string; title: string; late?: boolean; shut?: boolean; releases: Release[] };
/** Active releases by when they ship, the ones that stop early after them; the archive by year, newest first. */
export function groupReleases(releases: Release[], today: string, order: string[], testEnv: string): Group[] {
  const month = today.slice(0, 7), soon = addDays(today, 92);
  const groups = new Map<string, Group>();
  const put = (key: string, title: string, r: Release, extra: Partial<Group> = {}) => {
    const g = groups.get(key) ?? { key, title, releases: [], ...extra };
    g.releases.push(r); groups.set(key, g);
  };
  const byDay = [...releases].sort((a, b) => (dayOf(a) || '9999').localeCompare(dayOf(b) || '9999') || a.id.localeCompare(b.id));
  for (const r of byDay.filter(x => !x.archived)) {
    const d = dayOf(r), limit = limitLabel(r.environments, order, testEnv);
    if (limit === 'Test only') put('6test', 'Test only', r);
    else if (limit) put('5early', 'Stops early', r);
    else if (!d) put('4nodate', 'No date', r);
    else if (d < today) put('0late', 'Date has passed', r, { late: true });
    else if (d.slice(0, 7) === month) put('1month', 'This month', r);
    else if (d < soon) put('2soon', 'Next 3 months', r);
    else put('3later', 'Later', r, { shut: true });
  }
  const years = byDay.filter(x => x.archived).reverse();
  for (const r of years) { const y = dayOf(r).slice(0, 4) || 'No date'; put(`9${y === 'No date' ? '0000' : 9999 - Number(y)}`, y, r, { shut: true }); }
  const out = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
  // the newest archived year starts open when nothing else is shown
  if (out.length && out[0].key.startsWith('9')) out[0] = { ...out[0], shut: false };
  // one group alone never starts shut
  if (out.length === 1) out[0] = { ...out[0], shut: false };
  return out;
}

/** "20 December", with the year when it is not this one */
export function dayTitle(day: string, today: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const month = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleString('en', { month: 'long', timeZone: 'UTC' });
  return `${Number(m[3])} ${month}${m[1] === today.slice(0, 4) ? '' : ` ${m[1]}`}`;
}
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** Today on this computer, as YYYY-MM-DD */
export const localDay = (d = new Date()) => { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
