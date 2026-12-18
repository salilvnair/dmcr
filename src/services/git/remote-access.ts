import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * What Settings › DMCR Config › Git shows: the remote and the branches of the repository that holds the change
 * folders, and whether this computer may use a remote. Signing in is git's own: over HTTPS its credential manager
 * opens GitHub in the browser and keeps the sign-in, over SSH the key of this computer is used. DMCR never sees either.
 */

/** A remote without the user name and password or token some have in them: those are never shown or stored */
export function publicUrl(url: string): string {
  return url.trim().replace(/^(https?:\/\/)[^/@]*@/i, '$1');
}
/** ssh: git@host:owner/repo.git, ssh://… · https · path: a folder on this computer or the network */
export function urlKind(url: string): 'ssh' | 'https' | 'path' | 'bad' {
  const u = url.trim();
  if (!u || u.startsWith('-') || /[\r\n\0]/.test(u) || /^\w+::/.test(u)) return 'bad';
  if (/^https?:\/\//i.test(u)) return 'https';
  if (/^(ssh|git\+ssh):\/\//i.test(u) || /^[\w.-]+@[\w.-]+:(?!\/\/)./.test(u)) return 'ssh';
  if (/^file:\/\//i.test(u) || /^([a-z]:[\\/]|[\\/]|\.{1,2}[\\/])/i.test(u)) return 'path';
  return 'bad';
}
/** The same repository over HTTPS: git@github.com:org/repo.git → https://github.com/org/repo.git */
export function httpsOf(url: string): string {
  const m = /^(?:ssh:\/\/)?(?:[\w.-]+@)?([\w.-]+)(?::\d+\/|[:/])(.+)$/i.exec(url.trim());
  return urlKind(url) === 'ssh' && m ? `https://${m[1]}/${m[2].replace(/^\//, '')}` : '';
}

export type RemoteProblem = 'signin' | 'sshkey' | 'hostkey' | 'notfound' | 'network' | 'timeout' | 'other';
/** What git said, as what to do about it */
export function remoteProblem(err: string, url: string): { problem: RemoteProblem; message: string } {
  const host = /^(?:\w+:\/\/)?(?:[^@/]*@)?([^:/]+)/.exec(url.trim())?.[1] ?? 'the remote';
  if (/host key verification failed|authenticity of host/i.test(err)) return { problem: 'hostkey', message: `This computer has not connected to ${host} over SSH before. Use the HTTPS address, or connect once with SSH yourself to accept it.` };
  if (/permission denied \(|no such identity|could not open a connection to your authentication agent/i.test(err)) return { problem: 'sshkey', message: `${host} does not know the SSH key of this computer.` };
  if (/could not resolve|failed to connect|connection (timed out|refused|reset)|unable to access.*(resolve|connect)|network is unreachable/i.test(err)) return { problem: 'network', message: `${host} cannot be reached: check the address, the network or the VPN.` };
  if (/authentication failed|could not read (username|password)|terminal prompts disabled|invalid username|\b40[13]\b|user cancel/i.test(err)) return { problem: 'signin', message: `Not signed in to ${host}, or this account may not use the repository.` };
  if (/repository .*not found|not found|does not (exist|appear to be a git repository)/i.test(err)) return { problem: 'notfound', message: 'No such repository, or your account may not see it.' };
  const line = err.split('\n').map(l => l.trim()).filter(l => l && !/^hint:/.test(l)).find(l => /^(fatal|error)/.test(l)) ?? err.split('\n')[0] ?? '';
  return { problem: 'other', message: line.replace(/^(fatal|error): /, '').replace(/(https?:\/\/)[^/@\s]*@/gi, '$1') || 'git could not read the remote' };
}

export interface GitSettings { repo: boolean; root?: string; remoteUrl: string; current: string; local: string[]; remoteOnly: string[] }
/** The repository holding the change folders, as it is on this computer: nothing is fetched */
export async function readGitSettings(): Promise<GitSettings> {
  try {
    const { teamRepo } = await import('./git-service.js');
    const ts = await import('./team-sync.js');
    const repo = await teamRepo(), remote = await ts.remoteOf(repo), b = await ts.listBranches(repo);
    const url = remote ? (await repo.git(['remote', 'get-url', remote])).out : '';
    return { repo: true, root: repo.root, remoteUrl: publicUrl(url), current: b.current, local: b.local, remoteOnly: b.remoteOnly };
  } catch {
    return { repo: false, remoteUrl: '', current: '', local: [], remoteOnly: [] };
  }
}

/** The public SSH keys of this computer, to add to GitHub */
export function publicKeys(home = os.homedir()): { file: string; key: string }[] {
  const dir = path.join(home, '.ssh');
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.pub')).map(f => ({ file: f, key: fs.readFileSync(path.join(dir, f), 'utf8').trim() })).filter(k => /^(ssh-|ecdsa-|sk-)/.test(k.key));
  } catch { return []; }
}

export type RemoteCheck = { ok: true; url: string; kind: string; branches: string[] } | { ok: false; url: string; kind: string; problem: RemoteProblem; message: string; https?: string; keys?: { file: string; key: string }[] };
/** Reads the branches of `url` with this computer's sign-in. Nothing in the repository here changes. */
export async function checkRemote(url: string, cwd: string, timeout = 180_000): Promise<RemoteCheck> {
  const kind = urlKind(url), shown = publicUrl(url);
  if (kind === 'bad') return { ok: false, url: shown, kind, problem: 'other', message: 'Give an HTTPS or SSH address, like https://github.com/org/repo.git or git@github.com:org/repo.git' };
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  // never waits for a passphrase or a yes on a terminal nobody sees; an ssh the DBA has set up for git is kept
  if (kind === 'ssh' && !env['GIT_SSH_COMMAND'] && !env['GIT_SSH']) {
    const own = await new Promise<string>(res => cp.execFile('git', ['config', 'core.sshCommand'], { cwd }, (_e, out) => res(String(out ?? '').trim())));
    if (!own) env['GIT_SSH_COMMAND'] = 'ssh -o BatchMode=yes -o ConnectTimeout=15';
  }
  const r = await new Promise<{ ok: boolean; out: string; err: string; late: boolean }>(res =>
    cp.execFile('git', ['ls-remote', '--heads', '--', url.trim()], { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) =>
      res({ ok: !e, out: String(out ?? ''), err: String(err || (e ? e.message : '')), late: !!(e as { killed?: boolean } | null)?.killed })));
  if (r.ok) return { ok: true, url: shown, kind, branches: r.out.split('\n').map(l => /refs\/heads\/(.+)$/.exec(l.trim())?.[1] ?? '').filter(Boolean).sort() };
  if (r.late) return { ok: false, url: shown, kind, problem: 'timeout', message: 'The sign-in was not finished in 3 minutes. Try again.' };
  const p = remoteProblem(r.err, url);
  return { ok: false, url: shown, kind, ...p, ...(kind === 'ssh' && (p.problem === 'sshkey' || p.problem === 'hostkey') ? { https: httpsOf(url), keys: p.problem === 'sshkey' ? publicKeys() : undefined } : {}) };
}
