import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Board, groupReleases, archiveList, limitLabel, orderEnvs, testEnvOf, type BoardChange, type Catalog } from '../../webview-ui/src/pages/releases/board';

const ORDER = ['dev', 'test', 'uat', 'prod'];
const ch = (id: string, project = 'A', x: Partial<BoardChange> = {}): BoardChange => ({ id, project, status: 'active', danger: false, ...x });
const catalog: Catalog = {
  releases: [{ id: '2026-12-01', date: '2026-12-01' }, { id: 'LOAD', date: '2026-11-01', environments: ['dev', 'test'] }],
  projects: [{ id: 'A', release: '2026-12-01' }, { id: 'T', release: '2026-12-01', environments: ['test'] }, { id: 'L', release: 'LOAD' }, { id: 'GONE', release: '2026-12-01', status: 'dropped' }, { id: 'LOOSE', release: '' }],
};
const board = (changes: BoardChange[], on: Record<string, string[]>, cat = catalog) =>
  new Board(cat, changes, ORDER, Object.fromEntries(ORDER.map(e => [e, on[e] ? new Set(on[e]) : undefined])), { prod: 'uat' }, 'prod');

test('environments: production last, and which one is test', () => {
  assert.deepEqual(orderEnvs(['prod', 'test'], 'prod'), ['test', 'prod']);
  assert.deepEqual(orderEnvs(['a', 'b'], ''), ['a', 'b']);
  assert.equal(testEnvOf(ORDER, 'prod'), 'test');
  assert.equal(testEnvOf(['dev', 'zp_st', 'zp_prod'], 'zp_prod'), 'zp_st');
  assert.equal(testEnvOf(['dev', 'prod'], 'prod'), 'dev');
});

test('what a limit is called', () => {
  assert.equal(limitLabel(undefined, ORDER, 'test'), '');
  assert.equal(limitLabel(ORDER, ORDER, 'test'), '');
  assert.equal(limitLabel(['test'], ORDER, 'test'), 'Test only');
  assert.equal(limitLabel(['dev', 'TEST'], ORDER, 'test'), 'Test only');
  assert.equal(limitLabel(['dev', 'test', 'uat'], ORDER, 'test'), 'Stops at uat');
  assert.equal(limitLabel(['dev', 'prod'], ORDER, 'test'), 'Only dev, prod');
});

test('a change on each environment: on, ready, waiting, by hand, never, not going', () => {
  const b = board([ch('001_a'), ch('002_b'), ch('003_danger_c', 'A', { danger: true }), ch('004_t', 'T'), ch('005_g', 'GONE'), ch('006_l', 'L')],
    { dev: [], test: ['001_a'], uat: ['001_a'], prod: [] });
  const s = (id: string, e: string) => b.state(b.change.get(id)!, e);
  assert.equal(s('001_a', 'test'), 'on');
  assert.equal(s('001_a', 'prod'), 'ready');
  assert.equal(s('002_b', 'prod'), 'waiting', 'prod promotes from uat');
  assert.equal(s('002_b', 'uat'), 'ready', 'no promote_from on uat: the runner takes it');
  assert.equal(s('003_danger_c', 'test'), 'manual');
  assert.equal(s('004_t', 'prod'), 'never', 'test only project');
  assert.equal(s('006_l', 'uat'), 'never', 'test only release');
  assert.equal(s('006_l', 'dev'), 'ready');
  assert.equal(s('005_g', 'dev'), 'off');
  const n = b.count(b.changesIn('2026-12-01'), 'prod');
  assert.deepEqual([n.on, n.total, n.ready, n.waiting, n.never, n.off], [0, 3, ['001_a'], 2, 1, 1]);
});

test('projects and changes with no home are kept apart', () => {
  const b = board([ch('001_a', 'LOOSE'), ch('002_b', ''), ch('003_c', 'NOT_LISTED')], {});
  assert.deepEqual(b.projectsOf('').map(p => p.id), ['LOOSE']);
  assert.deepEqual(b.changesOf('').map(c => c.id), ['002_b', '003_c']);
});

test('a required change that can go comes along, with its own; one already there does not', () => {
  const b = board([ch('001_a'), ch('002_b', 'A', { requires: ['001_a'] }), ch('003_c', 'A', { requires: ['002_b'] }), ch('004_d', 'A', { requires: ['003_c', '999_x'] })],
    { dev: ['001_a'], test: [], uat: [], prod: [] });
  assert.deepEqual(b.withRequired(['004_d'], 'dev'), { ids: ['002_b', '003_c', '004_d'], added: [{ id: '003_c', neededBy: '004_d' }, { id: '002_b', neededBy: '003_c' }] });
  assert.deepEqual(b.withRequired(['004_d'], 'prod').ids, ['004_d'], 'not on uat yet: not added, the runner says why');
});

test('archiving by itself: finished, its date far enough back, and not taken out by hand', () => {
  const all = ['001_a', '002_l'];
  const changes = [ch('001_a'), ch('002_l', 'L'), ch('003_g', 'GONE')];
  const on = { dev: all, test: all, uat: ['001_a'], prod: ['001_a'] };
  const due = (day: string, rule: object = {}, o: Record<string, string[]> = on, cat = catalog) =>
    board(changes, o, cat).dueForArchive(day, { enabled: true, days: 30, test_only: true, ...rule }).map(r => r.id);
  assert.deepEqual(due('2026-12-15'), ['LOAD'], 'the test only release is finished on test');
  assert.deepEqual(due('2026-12-31'), ['LOAD', '2026-12-01'], 'the earliest first');
  assert.deepEqual(due('2026-12-30'), ['LOAD'], '29 days: not yet');
  assert.deepEqual(due('2026-12-31', { test_only: false }), ['2026-12-01']);
  assert.deepEqual(due('2026-12-31', { enabled: false }), []);
  assert.deepEqual(due('2026-12-02', { days: 0, test_only: false }), ['2026-12-01']);
  assert.deepEqual(due('2026-12-31', {}, { ...on, prod: [] }), ['LOAD'], 'not on prod');
  assert.deepEqual(due('2026-12-31', {}, { dev: all, test: all, uat: all }), [], 'prod not read yet: nothing');
  assert.deepEqual(due('2026-12-31', {}, on, { ...catalog, releases: catalog.releases.map(r => ({ ...r, keep_active: true })) }), []);
  assert.deepEqual(board([], on).dueForArchive('2027-12-31').map(r => r.id), [], 'an empty release is not finished');
});

test('archive list: the next one first, test only left out when the rule says so', () => {
  const r = (id: string) => ({ id, date: id });
  const list = [{ release: r('2026-12-20'), short: false }, { release: r('2026-12-01'), short: true }];
  const on = (rule: object) => archiveList(list, { enabled: true, days: 7, test_only: true, ...rule }).map(x => x.on);
  assert.deepEqual(on({}), ['2026-12-08', '2026-12-27']);
  assert.deepEqual(on({ test_only: false }), ['2026-12-27']);
  assert.deepEqual(on({ enabled: false }), []);
});

test('groups: by when it ships, test only after, the archive by year', () => {
  const r = (id: string, x = {}) => ({ id, date: id, ...x });
  const act = groupReleases([r('2027-06-08'), r('2026-12-20'), r('2026-12-08'), r('2027-01-12'), r('2027-01-18', { environments: ['test'] }), { id: 'SOMEDAY' }], '2026-12-15', ORDER, 'test');
  assert.deepEqual(act.map(g => `${g.title}:${g.releases.map(x => x.id)}${g.shut ? ':shut' : ''}`),
    ['Date has passed:2026-12-08', 'This month:2026-12-20', 'Next 3 months:2027-01-12', 'Later:2027-06-08:shut', 'No date:SOMEDAY', 'Test only:2027-01-18']);
  const arch = groupReleases([r('2024-07-02', { archived: true }), r('2026-11-03', { archived: true }), r('2026-01-03', { archived: true })], '2026-12-15', ORDER, 'test');
  assert.deepEqual(arch.map(g => `${g.title}:${g.releases.map(x => x.id)}:${!!g.shut}`), ['2026:2026-11-03,2026-01-03:false', '2024:2024-07-02:true']);
});

test('a release with everything deployed is finished only from its date on', () => {
  const r = { id: '2026-12-25', name: 'December', date: '2026-12-25' };
  const b = new Board({ releases: [r], projects: [{ id: 'CORE', release: r.id }] }, [{ id: '001_a', project: 'CORE', status: 'active', danger: false }], ['test', 'prod'], { test: new Set(['001_a']), prod: new Set(['001_a']) }, {}, 'prod');
  assert.equal(b.releaseFinished(r, '2026-12-16'), false, 'more can still go in before it ships');
  assert.equal(b.releaseFinished(r, '2026-12-25'), true);
  assert.equal(b.waitingForArchive('2026-12-16').length, 0);
});

test('deployed: not deleted; live everywhere: not changed either', () => {
  const mk = (applied: Record<string, string[]>) => new Board({ releases: [], projects: [] }, [], ['test', 'prod'], Object.fromEntries(Object.entries(applied).map(([e, l]) => [e, new Set(l)])), {}, 'prod');
  const cs = [{ id: '001_a', project: '', status: 'active' as const, danger: false }];
  assert.deepEqual([mk({ test: [], prod: [] }).noDelete(cs), mk({ test: [], prod: [] }).noEdit(cs)], ['', '']);
  const onTest = mk({ test: ['001_a'], prod: [] });
  assert.match(onTest.noDelete(cs), /Deployed on test/); assert.equal(onTest.noEdit(cs), '');
  const live = mk({ test: ['001_a'], prod: ['001_a'] });
  assert.match(live.noDelete(cs), /test and prod/); assert.ok(live.noEdit(cs));
  assert.equal(live.noDelete([]), '', 'an empty release can go');
});
