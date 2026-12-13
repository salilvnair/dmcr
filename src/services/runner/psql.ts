/**
 * The PostgreSQL client (psql) DMCR uses outside the runner: where it is, and one read-only query through it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { getUserCfgPath } from '../../storage/runner-paths';
import { parseDmcrIni } from '../../panel/main/handlers/dmcr-cfg';
import { splitConnPassword, redactText } from '../security/redact';

/** Where the PostgreSQL client usually lives when it is not on PATH, for this OS only (newest version first on Windows) */
export function psqlInstallPaths(): string[] {
  if (process.platform === 'darwin') return ['/opt/homebrew/bin/psql', '/usr/local/bin/psql', '/Applications/Postgres.app/Contents/Versions/latest/bin/psql'];
  if (process.platform !== 'win32') return ['/usr/bin/psql', '/usr/local/bin/psql'];
  const out: string[] = [];
  for (const root of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']]) {
    const base = root && path.join(root, 'PostgreSQL');
    if (!base || !fs.existsSync(base)) continue;
    const versions = fs.readdirSync(base).sort((a, b) => (parseFloat(b) || 0) - (parseFloat(a) || 0));
    for (const v of versions) out.push(path.join(base, v, 'bin', 'psql.exe'));
  }
  // pgAdmin 4 ships its own psql (per-user or for all users)
  for (const root of [process.env['LOCALAPPDATA'] && path.join(process.env['LOCALAPPDATA'], 'Programs'), process.env['ProgramFiles']]) {
    const exe = root && path.join(root, 'pgAdmin 4', 'runtime', 'psql.exe');
    if (exe && fs.existsSync(exe)) out.push(exe);
  }
  return out;
}

/** psql to try, in order: a path just typed (not saved yet), dmcr.cfg's psql_path, DMCR_PSQL, PATH, this OS's install folders */
export function psqlCandidatesFor(typed = ''): string[] {
  let saved = '';
  try {
    const cfgPath = getUserCfgPath();
    if (cfgPath && fs.existsSync(cfgPath)) saved = String(parseDmcrIni(fs.readFileSync(cfgPath, 'utf8'))['dmcr']?.['psql_path'] ?? '').trim();
  } catch { /* unreadable dmcr.cfg: the other places */ }
  return [...new Set([typed, saved, process.env.DMCR_PSQL, 'psql', ...psqlInstallPaths()].filter(Boolean) as string[])];
}

/**
 * One SELECT through psql, in a read-only session: its rows as objects. `sql` is DMCR's own (one line, no double
 * quotes: a .ps1 psql wrapper gets it as an argument). Throws what psql said when it cannot connect.
 */
export async function psqlRows(connUrl: string, sql: string, schema = ''): Promise<Record<string, unknown>[]> {
  const { conn, password } = splitConnPassword(connUrl);
  const options = `-c default_transaction_read_only=on${schema ? ` -c search_path=${schema},public` : ''}`;
  const env = { ...process.env, PGOPTIONS: options, PGCLIENTENCODING: 'UTF8', PGCONNECT_TIMEOUT: '10', ...(password ? { PGPASSWORD: password } : {}) };
  const psqlArgs = [conn, '-X', '-q', '-t', '-A', '--no-password', '-c', `SELECT coalesce(json_agg(t), '[]') FROM (${sql}) t`];
  for (const psqlBin of psqlCandidatesFor()) {
    const [bin, args] = /\.ps1$/i.test(psqlBin)
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psqlBin, ...psqlArgs]]
      : [psqlBin, psqlArgs];
    const r = await new Promise<{ missing?: boolean; error?: string; out: string }>(resolve => {
      execFile(bin, args, { timeout: 20000, env, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') { resolve({ missing: true, out: '' }); return; }
        resolve(err ? { error: redactText(String(stderr || err.message).trim().replace(/\s+/g, ' ')).slice(0, 300), out: '' } : { out: String(stdout) });
      });
    });
    if (r.missing) continue;
    if (r.error) throw new Error(r.error);
    return JSON.parse(r.out.trim() || '[]') as Record<string, unknown>[];
  }
  throw new Error('psql not found');
}
