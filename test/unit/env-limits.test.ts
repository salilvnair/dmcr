import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { allowedEnvs, cleanEnvs } from '../../src/services/releases/env-limits';

test('environments lists: trimmed, once each, none when empty', () => {
  assert.deepEqual(cleanEnvs([' test ', 'TEST', '', 3, 'dev']), ['test', 'dev']);
  assert.equal(cleanEnvs([]), undefined);
  assert.equal(cleanEnvs('test'), undefined);
});

test('a change, its project and its release: the narrowest wins', () => {
  assert.equal(allowedEnvs(undefined, undefined), undefined);
  assert.deepEqual(allowedEnvs(undefined, ['test']), ['test']);
  assert.deepEqual(allowedEnvs(['dev', 'test', 'uat'], ['Test', 'DEV'], undefined), ['dev', 'test']);
  assert.deepEqual(allowedEnvs(['prod'], ['test']), []);
});
