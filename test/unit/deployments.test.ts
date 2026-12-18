import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { groupRuns } from '../../webview-ui/src/pages/releases/deployments';
import { deploymentOf } from '../../src/services/runner/run-logs';

const ev = (id: number, at: string, change_id: string, o: object = {}) => ({ id, event_at: at, action: 'deploy', change_id, status: 'success', actor: 'dba', duration_ms: 100, deploy_id: 'aaaaaaa1', ...o });

test('one entry per deployment and environment, newest first', () => {
  const runs = groupRuns({
    test: [ev(1, '2026-12-16 10:00:00', '001_a'), ev(2, '2026-12-16 10:00:01', '002_b', { status: 'failure', message: 'ERROR: boom' }), ev(3, '2026-12-16 12:00:00', '001_a', { action: 'repair', deploy_id: null, message: 'Manually marked as applied' })],
    prod: [ev(1, '2026-12-16 11:00:00', '001_a'), ev(2, '2026-12-16 11:30:00', '001_a', { action: 'approve', deploy_id: null })],
  });
  assert.deepEqual(runs.map(r => [r.env, r.action, r.ok, r.failed, r.ms]), [['test', 'repair', 1, 0, 100], ['prod', 'deploy', 1, 0, 100], ['test', 'deploy', 1, 1, 200]]);
  assert.equal(runs[2].changes[1].message, 'ERROR: boom');
  assert.equal(runs[2].at.toISOString(), '2026-12-16T10:00:00.000Z', 'the registry writes UTC');
});

test('a run log is filed under the deployment it names', () => {
  assert.deepEqual(deploymentOf('INFO    Deployment \u001b[92mf7a9cb5\u001b[0m on prod: 1 change(s) applied, then a failure'), { id: 'f7a9cb5', env: 'prod' });
  assert.equal(deploymentOf('Deploy refused'), null);
});
