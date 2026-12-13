/**
 * The built-in database server's connection (builtin-pg.ts): one read-only session per database, opened on the first
 * question, kept for a minute after the last one, opened again when it died.
 */
import * as fs from 'fs';
import { Client, type ClientConfig } from 'pg';
import { redactText } from '../../security/redact';

/** How the connection is encrypted, as libpq reads sslmode: the ways to try, in order */
function sslWays(u: URL): ClientConfig['ssl'][] {
  const mode = u.searchParams.get('sslmode') || process.env.PGSSLMODE || 'prefer';
  const rootFile = u.searchParams.get('sslrootcert') || process.env.PGSSLROOTCERT;
  const ca = rootFile && rootFile !== 'system' ? fs.readFileSync(rootFile, 'utf8') : undefined;
  const file = (k: string) => { const f = u.searchParams.get(k); return f ? fs.readFileSync(f, 'utf8') : undefined; };
  const own = { cert: file('sslcert'), key: file('sslkey') };
  const unchecked = { ...own, rejectUnauthorized: false };
  switch (mode) {
    case 'disable': return [false];
    case 'allow': return [false, unchecked];
    case 'require': return [unchecked];
    case 'verify-ca': return [{ ...own, ca, rejectUnauthorized: true, checkServerIdentity: () => undefined }];
    case 'verify-full': return [{ ...own, ca, rejectUnauthorized: true }];
    default: return [unchecked, false];   // prefer
  }
}

/** What the driver says, in words for the usual causes */
export function explainDb(e: unknown): Error {
  const err = e as Error & { code?: string; errors?: Error[] };
  const msg = redactText(err?.message || err?.errors?.[0]?.message || String(e));
  const code = err?.code ?? '';
  let text = msg;
  if (/client password must be a string/i.test(msg)) text = 'The database needs a password: save it in DMCR Config.';
  else if (code === '28P01') text = 'The database refused the password: save the password again in DMCR Config.';
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') text = `It could not connect to the database: host name not found (${msg})`;
  else if (code === 'ECONNREFUSED') text = `It could not connect to the database: connection refused, is it running? (${msg})`;
  else if (/^(ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/.test(code) || /timeout expired/i.test(msg)) text = `It could not connect to the database: no answer (${msg})`;
  return new Error(text);   // no code: explained once, not again by whoever catches it next
}

/** The connection itself broke (not the SQL): a new one may work */
function isBroken(e: unknown): boolean {
  const { code, message } = e as { code?: string; message?: string };
  return /^(ECONNRESET|EPIPE|57P0\d|08\w{3})$/.test(code ?? '') || /connection terminated|not queryable|client was closed/i.test(message ?? '');
}

export class Db {
  private client?: Client;
  private idle?: ReturnType<typeof setTimeout>;
  private closed = false;
  /** one question at a time, as the Python server works */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly url: string, private readonly options?: string) {}

  private async open(): Promise<Client> {
    let u: URL;
    try { u = new URL(this.url.trim()); } catch { throw new Error('The database URL is not valid: it must look like postgresql://user@host:5432/database.'); }
    if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error('The database URL must start with postgresql://');
    const text = (v: string) => v ? decodeURIComponent(v) : undefined;
    const q = (k: string) => u.searchParams.get(k) || undefined;
    const base: ClientConfig = {
      host: q('host') ?? text(u.hostname.replace(/^\[|\]$/g, '')) ?? 'localhost',
      port: Number(u.port || q('port')) || undefined,
      user: text(u.username) ?? q('user'),
      password: text(u.password) ?? q('password'),
      database: text(u.pathname.replace(/^\//, '')),
      options: q('options') ?? this.options,
      application_name: 'dmcr', connectionTimeoutMillis: 10_000, keepAlive: true,
    };
    let first: unknown;
    for (const ssl of sslWays(u)) {
      const c = new Client({ ...base, ssl });
      const gone = () => { if (this.client === c) this.client = undefined; };   // dropped while idle: the next question connects again
      c.on('error', gone);
      c.on('end', gone);
      try {
        await c.connect();
        await c.query('SET default_transaction_read_only = ON');
        return c;
      } catch (e) {
        void c.end().catch(() => { /* never opened */ });
        first ??= e;
        // the other way only helps when this one was refused for its encryption, not for the host or the password
        if (/does not support SSL/i.test((e as Error).message ?? '')) { first = undefined; continue; }
        if ((e as { code?: string }).code !== '28000') break;
      }
    }
    throw explainDb(first ?? new Error('The server does not support SSL connections'));
  }

  /** `fn` with the connection, after everything asked before it */
  run<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    const job = async () => {
      if (this.closed) throw new Error('The database server was stopped.');
      if (this.idle) clearTimeout(this.idle);
      const kept = !!this.client;
      try {
        this.client ??= await this.open();
        return await fn(this.client);
      } catch (e) {
        if (!isBroken(e)) throw e;
        this.drop();
        if (!kept) throw explainDb(e);
        this.client = await this.open();   // the kept connection had died: once more on a new one
        return await fn(this.client);
      } finally {
        this.idle = setTimeout(() => this.drop(), 60_000);
        this.idle.unref?.();
        if (this.closed) this.close();
      }
    };
    const p = this.queue.then(job, job);
    this.queue = p.catch(() => { /* its caller has it */ });
    return p;
  }

  rows(sql: string, values: unknown[] = []): Promise<unknown[][]> {
    return this.run(async c => (await c.query({ text: sql, values, rowMode: 'array' })).rows as unknown[][]);
  }

  private drop(): void {
    const c = this.client;
    this.client = undefined;
    if (c) void c.end().catch(() => { /* already gone */ });
  }

  close(): void {
    this.closed = true;
    if (this.idle) clearTimeout(this.idle);
    this.drop();
  }
}
