import test from 'node:test';
import assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkRemote, httpsOf, publicUrl, remoteProblem, urlKind } from '../../src/services/git/remote-access';

test('a token in the address is never shown', () => {
  assert.equal(publicUrl('https://me:tok@github.com/o/r.git'), 'https://github.com/o/r.git');
  assert.equal(publicUrl('git@github.com:o/r.git'), 'git@github.com:o/r.git');
  assert.ok(!remoteProblem("fatal: bad thing at 'https://me:tok@github.com/o/r.git'", 'https://me:tok@github.com/o/r.git').message.includes('tok'));
});
test('kinds of address', () => {
  for (const [u, k] of [['https://github.com/o/r.git', 'https'], ['git@github.com:o/r.git', 'ssh'], ['ssh://git@host:2222/o/r.git', 'ssh'], ['C:\\work\\r.git', 'path'], ['/srv/r.git', 'path'],
    ['--upload-pack=calc', 'bad'], ['ext::sh -c calc', 'bad'], ['', 'bad']]) assert.equal(urlKind(u), k, u);
});
test('ssh address as https', () => {
  assert.equal(httpsOf('git@github.com:o/r.git'), 'https://github.com/o/r.git');
  assert.equal(httpsOf('ssh://git@host:2222/o/r.git'), 'https://host/o/r.git');
  assert.equal(httpsOf('https://github.com/o/r.git'), '');
});
test('what git says becomes what to do', () => {
  const is = (err: string, p: string, u = 'git@github.com:o/r.git') => assert.equal(remoteProblem(err, u).problem, p, err);
  is('git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 'sshkey');
  is('Host key verification failed.\nfatal: Could not read from remote repository.', 'hostkey');
  is('ERROR: Repository not found.\nfatal: Could not read from remote repository.', 'notfound');
  is("fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'signin', 'https://github.com/o/r.git');
  is("fatal: unable to access 'https://nohost/': Could not resolve host: nohost", 'network', 'https://nohost/');
  assert.match(remoteProblem('Permission denied (publickey)', 'git@github.com:o/r.git').message, /^github\.com /);
});
test('branches are read without touching the repository', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmcr-remote-'));
  const g = (...a: string[]) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('commit', '-q', '--allow-empty', '-m', 'x'); g('branch', 'work');
  const ok = await checkRemote(dir, dir);
  assert.ok(ok.ok); assert.deepEqual(ok.ok && ok.branches, ['main', 'work']);
  assert.equal(String(g('remote')), '');
  const no = await checkRemote(path.join(dir, 'none'), dir);
  assert.equal(!no.ok && no.problem, 'notfound');
  fs.rmSync(dir, { recursive: true, force: true });
});
