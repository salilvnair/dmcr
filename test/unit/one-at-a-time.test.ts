import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { oneAtATime } from '../../src/services/git/one-at-a-time';

test('git work runs one after the other, in the order asked, and a failure does not stop the next', async () => {
  const log: string[] = [];
  const work = (name: string, ms: number, fail = false) => oneAtATime(async () => {
    log.push(`${name} starts`);
    await new Promise(r => setTimeout(r, ms));
    log.push(`${name} ends`);
    if (fail) throw new Error(name);
    return name;
  });
  const all = await Promise.allSettled([work('a', 20), work('b', 5, true), work('c', 1)]);
  assert.deepEqual(all.map(r => (r.status === 'fulfilled' ? r.value : 'failed')), ['a', 'failed', 'c']);
  assert.deepEqual(log, ['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends']);
});
