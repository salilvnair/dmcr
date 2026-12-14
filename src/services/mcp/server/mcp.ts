/**
 * MCP (Model Context Protocol) service.
 *
 * Stores server configs in SQLite. Supports two transports:
 *   • HTTP  — JSON-RPC POST to a remote/local endpoint
 *   • STDIO — spawns a subprocess (e.g. `python -m app_mcp.server`)
 *             and speaks MCP JSON-RPC over stdin/stdout.
 * The PostgreSQL server also exists inside DMCR (builtin-pg.ts): used when there is no Python for pgsql_mcp.
 *
 * Ported from ck8t's working MCP implementation.
 */
import { redactText, maskSecretMap, unmaskSecretMap, maskArgs, unmaskArgs } from '../../security/redact';
import { storeSecretJson, retrieveSecretJson, deleteSecretJson } from '../../llm/core/secret-store';
import { spawn, ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { upsert, remove, findById, findAll } from '../../../storage/db';
import type { BuiltinPgServer } from './builtin-pg';

// ── Types ────────────────────────────────────────────────────────────────────

/** Server capability category — determines which UI surfaces are enabled. */
export type McpServerCategory = 'database' | 'general' | 'docs' | 'code';

export interface McpServerConfig {
  id: string;
  name: string;
  description?: string;
  url: string;
  /** Canonical transport stored internally */
  type: 'http' | 'sse' | 'stdio';
  /** Alias used by the React UI (STDIO | HTTP | SSE). Mapped to/from `type` at the boundary. */
  transport?: 'STDIO' | 'HTTP' | 'SSE';
  /** Capability category — controls which UI features are exposed for this server.
   * 'database' → enables Schema Explorer tree view
   * 'general'  → tool-calling only
   * 'docs'     → documentation retrieval
   * 'code'     → code analysis tools
   */
  category?: McpServerCategory;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Working directory for stdio subprocess. If set, the server is launched from this path so it can find config files (e.g. app_mcp.yml) relative to its project root. */
  cwd?: string;
  headers?: Record<string, string>;
  /** 'dmcr-env': made and kept by DMCR from a DMCR Config environment (env-servers.ts); not edited by hand */
  managed?: string;
  /** the DMCR Config environment a managed server belongs to */
  envName?: string;
  /** a managed server edited by hand: DMCR no longer overwrites it (Restore defaults does) */
  customized?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export function initMcpService(_storagePath: string) {
  // db is already initialised by initDb() in extension.ts activate()
}

/* ── Secrets (env, headers, args) ──
 * Values that look secret — connection URLs with passwords, tokens, API keys — are kept in
 * the OS keychain ("dmcr.mcp.<id>"). SQLite and the webview only ever see masked copies.
 * The keychain copy is loaded into memory at activation so lookups stay synchronous. */
type McpSecretFields = Pick<McpServerConfig, 'env' | 'headers' | 'args'>;
const _secretCache = new Map<string, McpSecretFields>();

function secretFields(s: McpServerConfig): McpSecretFields {
  return { env: s.env, headers: s.headers, args: s.args };
}

function maskServer(s: McpServerConfig): McpServerConfig {
  return { ...s, env: maskSecretMap(s.env), headers: maskSecretMap(s.headers), args: maskArgs(s.args) };
}

function hasSecrets(s: McpServerConfig): boolean {
  return JSON.stringify(secretFields(s)) !== JSON.stringify(secretFields(maskServer(s)));
}

/** Stored record + its keychain values. */
function hydrate(stored: McpServerConfig): McpServerConfig {
  const secret = _secretCache.get(stored.id);
  return secret ? { ...stored, ...secret } : stored;
}

/** Save a full config: secrets to the keychain, a masked copy to SQLite.
 *  Falls back to SQLite only if the keychain is unavailable. */
async function persistServer(server: McpServerConfig): Promise<void> {
  if (hasSecrets(server) && await storeSecretJson(`mcp.${server.id}`, secretFields(server))) {
    _secretCache.set(server.id, secretFields(server));
    upsert<McpServerConfig>('mcpServers', server.id, maskServer(server));
    return;
  }
  if (!hasSecrets(server)) {
    _secretCache.delete(server.id);
    await deleteSecretJson(`mcp.${server.id}`);
  }
  upsert<McpServerConfig>('mcpServers', server.id, server);
}

/** Load keychain values into memory and move any plain-text secrets out of SQLite.
 *  Call once at activation, after initDb() and initSecretStore(). */
export async function initMcpSecrets(): Promise<void> {
  for (const stored of findAll<McpServerConfig>('mcpServers')) {
    const secret = await retrieveSecretJson<McpSecretFields>(`mcp.${stored.id}`);
    if (secret) { _secretCache.set(stored.id, secret); }
    else if (hasSecrets(stored)) { await persistServer(stored); } // migrate older plain-text record
  }
}

/* ── Tool cache (per server, evicted on refresh) ── */
const _toolCache = new Map<string, McpTool[]>();

/* ── Transport type helpers ── */

/** Normalise the UI field (`transport: 'STDIO'`) to the internal `type` field. */
function uiTransportToType(transport: string | undefined): McpServerConfig['type'] {
  if (!transport) return 'http';
  switch (transport.toUpperCase()) {
    case 'STDIO': return 'stdio';
    case 'SSE':   return 'sse';
    default:      return 'http';
  }
}

/** Expose both `type` and `transport` on outbound objects so the React UI works. */
function withTransport(server: McpServerConfig): McpServerConfig {
  const map: Record<string, McpServerConfig['transport']> = {
    stdio: 'STDIO', sse: 'SSE', http: 'HTTP',
  };
  return { ...server, transport: map[server.type] ?? 'HTTP' };
}

/* ── CRUD ── */

/** Full configs, including secrets — for connecting. Never send these to a webview. */
export function listServers(): McpServerConfig[] {
  return findAll<McpServerConfig>('mcpServers').map(hydrate).map(withTransport);
}

/** Configs with secrets masked — safe for the webview. */
export function listServersForUi(): McpServerConfig[] {
  return listServers().map(maskServer);
}

export async function upsertServer(cfg: Record<string, unknown>): Promise<McpServerConfig> {
  const id  = (cfg.id as string) || `mcp_${Date.now()}`;
  const now = new Date().toISOString();
  const storedExisting = findById<McpServerConfig>('mcpServers', id);
  const existing = storedExisting ? hydrate(storedExisting) : undefined;

  // Accept either `type` (internal) or `transport` (from React UI)
  const resolvedType = (cfg.type as McpServerConfig['type']) ?? ((cfg.transport as string) ? uiTransportToType(cfg.transport as string) : existing?.type ?? 'http');

  const server: McpServerConfig = {
    id,
    name:        (cfg.name as string)    ?? existing?.name    ?? 'Unnamed',
    description: (cfg.description as string) ?? existing?.description,
    url:         (cfg.url as string)     ?? existing?.url     ?? '',
    type:        resolvedType,
    category:    (cfg.category as McpServerCategory) ?? existing?.category,
    command:     (cfg.command as string)   ?? existing?.command,
    // Values the UI sent back still masked keep their stored (keychain) value.
    args:        unmaskArgs(cfg.args as string[] | undefined, existing?.args) ?? existing?.args,
    env:         unmaskSecretMap(cfg.env as Record<string, string> | undefined, existing?.env) ?? existing?.env,
    cwd:         (cfg.cwd as string)       ?? existing?.cwd,
    headers:     unmaskSecretMap(cfg.headers as Record<string, string> | undefined, existing?.headers) ?? existing?.headers,
    managed:     (cfg.managed as string | undefined) ?? existing?.managed,
    envName:     (cfg.envName as string | undefined) ?? existing?.envName,
    customized:  (cfg.customized as boolean | undefined) ?? existing?.customized,
    createdAt:   existing?.createdAt ?? now,
    updatedAt:   now,
  };
  await persistServer(server);
  _toolCache.delete(id);
  // Kill any running stdio process so next call re-spawns with new config
  killStdioProcess(id);
  return withTransport(server);
}

/** List only servers tagged with category='database'. */
export function listDatabaseServers(): McpServerConfig[] {
  return listServers().filter(s => s.category === 'database');
}

/**
 * Auto-detect server category by inspecting discovered tool descriptions.
 * Returns 'database' if schema/table/column-related tools are found.
 */
export async function detectServerCategory(id: string): Promise<McpServerCategory> {
  try {
    const tools = await mcpListTools(id);
    const hasDbTools = tools.some(t => {
      const desc = (t.description || '').toLowerCase();
      const name = t.name.toLowerCase();
      return (
        (/schema|table|column|database|pg_|postgres|mysql|sql/i.test(desc) &&
         /list|discover|describe|query|introspect/i.test(desc)) ||
        /list_schemas|list_tables|describe_table|query|pg_|get_schema/i.test(name)
      );
    });
    return hasDbTools ? 'database' : 'general';
  } catch {
    return 'general';
  }
}

export function deleteServer(id: string): { ok: boolean } {
  remove('mcpServers', id);
  _secretCache.delete(id);
  void deleteSecretJson(`mcp.${id}`).catch(() => { /* keychain unavailable */ });
  _toolCache.delete(id);
  killStdioProcess(id);
  return { ok: true };
}

/** Kill the running process (if any) and clear the tool cache, then re-fetch tools.
 *  Use this after editing app_mcp.yml or any external config the server reads at startup. */
export async function restartServer(id: string): Promise<McpTool[]> {
  _toolCache.delete(id);
  killStdioProcess(id);
  return mcpListTools(id, true);
}

/** Stops a server's process (it starts again on the next call): it picks up a new password or connection then. */
export function reconnectServer(id: string): void {
  _toolCache.delete(id);
  killStdioProcess(id);
}

/* ── Tool discovery ── */

export async function mcpListTools(serverId: string, refresh = false): Promise<McpTool[]> {
  if (!refresh && _toolCache.has(serverId)) {
    return _toolCache.get(serverId)!;
  }
  const server = getServerOrThrow(serverId);
  const tools = await mcpListToolsFromServer(server);
  if (tools.length || !_lastError.has(serverId)) _toolCache.set(serverId, tools);   // a server that did not answer is asked again
  return tools;
}

/* ── Tool invocation ── */

export async function mcpCallTool(
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const server = getServerOrThrow(serverId);
  return mcpCallToolOnServer(server, toolName, args);
}

/* ── Helpers ── */

function getServerOrThrow(serverId: string): McpServerConfig {
  const server = findById<McpServerConfig>('mcpServers', serverId);
  if (!server) throw new Error(`MCP server "${serverId}" not found`);
  return hydrate(server);
}

/* ════════════════════════════════════════════════════════════════
   HTTP JSON-RPC transport
   ════════════════════════════════════════════════════════════════ */

let _rpcId = 1;

interface McpRpcResponse {
  id?: number;
  result?: { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> };
  error?: { message: string };
  [k: string]: unknown;
}

async function httpRpc(
  server: McpServerConfig,
  method: string,
  params: Record<string, unknown>,
): Promise<McpRpcResponse> {
  const id   = _rpcId++;
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(server.headers ?? {}),
  };
  const res = await fetch(server.url, { method: 'POST', headers, body });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`MCP server "${server.name}" HTTP ${res.status}: ${text}`);
  }
  const data = (await res.json()) as McpRpcResponse;
  if (data.error) throw new Error(`MCP error from "${server.name}": ${data.error.message}`);
  return data;
}

/* ════════════════════════════════════════════════════════════════
   STDIO transport  (child_process — persistent session per server)
   ════════════════════════════════════════════════════════════════ */

interface StdioSession {
  proc:     ChildProcess;
  pending:  Map<number, { resolve(v: McpRpcResponse): void; reject(e: Error): void }>;
  buf:      string;
  ready:    boolean;
}

const _stdioSessions = new Map<string, StdioSession>();
const KILLED = 'MCP process killed';

/* ── Why a server could not be used, per server: shown instead of "does not implement …" ── */
const _lastError = new Map<string, string>();
export function mcpLastError(id: string): string | undefined { return _lastError.get(id); }

/**
 * A stdio server that stopped, in one sentence: what its program printed last, put in words for the usual causes
 * (wrong path, package not installed, database not reachable, wrong password).
 */
export function explainServerExit(command: string, code: number | null, stderr: string): string {
  const text = redactText(stderr).replace(/\x1b\[[0-9;]*m/g, '');
  const no = /No module named '?([\w.]+)'?/.exec(text);
  if (no) return `${command} has no Python module "${no[1]}": the database MCP server is not installed there.`;
  if (/No connection string provided/.test(text)) return 'It got no database URL: check the environment in DMCR Config.';
  if (/password authentication failed|no password supplied/i.test(text)) return 'The database refused the password: save the password again in DMCR Config.';
  const db = /(?:connection (?:to server|failed)|could not translate host name|connection refused|PoolTimeout|couldn't get a connection|database "[^"]*" does not exist)[^\n]*/i.exec(text);
  if (db) return `It could not connect to the database: ${db[0].trim().slice(0, 220)}`;
  const last = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop() ?? '';
  return `Its program stopped${code === null ? '' : ` (exit ${code})`}${last ? `: ${last.slice(0, 260)}` : ' without an error message'}`;
}

/* ── The built-in PostgreSQL server: the program named BUILTIN_COMMAND, and the stand-in for a pgsql_mcp that does not start ── */
export const BUILTIN_COMMAND = 'dmcr-builtin';
const _builtin = new Map<string, BuiltinPgServer>();
/** server id → why its own program is not used */
const _standIn = new Map<string, string>();
export function mcpStandInReason(id: string): string | undefined { return _standIn.get(id); }

/** An environment's own server, or pgsql_mcp run by a Python on this computer: the built-in server can do its work */
function hasStandIn(server: McpServerConfig): boolean {
  const program = (server.command ?? '').split(/[\\/]/).pop() ?? '';
  return !!server.managed || /^(python|py)[\w.-]*$/i.test(program) && (server.args ?? []).includes('app_mcp.server');
}

async function builtinRpc(server: McpServerConfig, method: string, params: Record<string, unknown>): Promise<McpRpcResponse> {
  let srv = _builtin.get(server.id);
  if (!srv) {
    const [{ BuiltinPgServer: Server }, { resolveEnvRefs }, { extractServerConnUrl }] = await Promise.all([import('./builtin-pg.js'), import('./env-ref.js'), import('./conn-url.js')]);
    const env = await resolveEnvRefs(server.env);
    const url = extractServerConnUrl({ args: server.args, env });
    if (!url) throw new Error('It got no database URL: check the environment in DMCR Config.');
    const args = server.args ?? [];
    const flag = args.findIndex(a => a === '--config' || a.startsWith('--config='));
    const config = flag < 0 ? env['APP_MCP_CONFIG'] : args[flag].slice('--config='.length) || args[flag + 1];
    // two first calls at once: the one that got here first made it
    srv = _builtin.get(server.id) ?? new Server(url, { pgOptions: env['PGOPTIONS'], config: config || undefined, cwd: server.cwd || undefined });
    _builtin.set(server.id, srv);
  }
  return { result: await srv.rpc(method, params) } as McpRpcResponse;
}

/** Stops whatever serves this id: its process, or the built-in server standing in for it */
function killStdioProcess(serverId: string) {
  _builtin.get(serverId)?.close();
  _builtin.delete(serverId);
  _standIn.delete(serverId);
  stopProcess(serverId);
}

function stopProcess(serverId: string) {
  const s = _stdioSessions.get(serverId);
  if (!s) return;
  try { s.proc.kill(); } catch { /* ignore */ }
  for (const p of s.pending.values()) p.reject(new Error(KILLED));
  s.pending.clear();
  _stdioSessions.delete(serverId);
}

async function getOrCreateStdioSession(server: McpServerConfig): Promise<StdioSession> {
  const existing = _stdioSessions.get(server.id);
  if (existing && existing.proc.exitCode === null) {
    console.log(`[mcp-stdio] reusing existing session for "${server.name}" (pid ${existing.proc.pid})`);
    return existing;
  }

  if (!server.command) throw new Error(`MCP server "${server.name}" has no command configured`);

  // `@env:test` values are filled from DMCR Config (URL + keychain password)
  const { resolveEnvRefs } = await import('./env-ref.js');
  const env  = { ...process.env, ...(await resolveEnvRefs(server.env)) };
  const spawnOpts: import('child_process').SpawnOptions = { env, stdio: ['pipe', 'pipe', 'pipe'] };
  if (server.cwd) spawnOpts.cwd = server.cwd;
  const proc = spawn(server.command, server.args ?? [], spawnOpts);

  const session: StdioSession = { proc, pending: new Map(), buf: '', ready: false };
  _stdioSessions.set(server.id, session);
  let stderrTail = '';
  const fail = (why: string) => {
    for (const p of session.pending.values()) p.reject(new Error(why));
    session.pending.clear();
    if (_stdioSessions.get(server.id) === session) _stdioSessions.delete(server.id);
  };
  // the program is not there (or may not run): without this the error went nowhere and every call waited 30 s
  proc.on('error', (e: NodeJS.ErrnoException) => fail(e.code === 'ENOENT'
    ? (server.cwd && !existsSync(server.cwd) ? `Its folder ${server.cwd} does not exist.` : `Its program is not on this computer: ${server.command}`)
    : `Its program could not start: ${e.message}`));
  proc.stdin!.on('error', () => { /* the program is gone: 'exit' / 'error' says why */ });

  proc.stdout!.on('data', (chunk: Buffer) => {
    session.buf += chunk.toString();
    // MCP messages are newline-delimited JSON
    const lines = session.buf.split('\n');
    session.buf = lines.pop()!;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: McpRpcResponse;
      try { msg = JSON.parse(trimmed); } catch { continue; }
      if (msg.id != null) {
        const p = session.pending.get(msg.id as number);
        if (p) { session.pending.delete(msg.id as number); p.resolve(msg); }
      }
    }
  });

  proc.stderr!.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-8000);
    console.warn(`[mcp-stdio] "${server.name}" stderr:`, redactText(chunk.toString().trim()));
  });

  // 'close', not 'exit': by then everything it printed has been read
  proc.on('close', (code) => {
    console.log(`[mcp-stdio] "${server.name}" exited (code ${code})`);
    fail(explainServerExit(server.command ?? '', code, stderrTail));
  });

  // MCP handshake: initialize → initialized notification
  await stdioRpc(session, server, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'dmcr', version: '1.2.2' },
  });
  // Send the required 'notifications/initialized' notification (no response expected)
  proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

  session.ready = true;
  return session;
}

function stdioRpc(
  session: StdioSession,
  server: McpServerConfig,
  method: string,
  params: Record<string, unknown>,
): Promise<McpRpcResponse> {
  const id  = _rpcId++;
  const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pending.delete(id);
      reject(new Error(`MCP STDIO timeout for "${method}" on "${server.name}"`));
    }, 30_000);
    session.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject:  (e) => { clearTimeout(timer); reject(e); },
    });
    session.proc.stdin!.write(msg);
  });
}

/* ════════════════════════════════════════════════════════════════
   Unified dispatch — picks transport based on server.type
   ════════════════════════════════════════════════════════════════ */

async function mcpRpc(
  server: McpServerConfig,
  method: string,
  params: Record<string, unknown>,
): Promise<McpRpcResponse> {
  if (server.type === 'stdio') {
    if (server.command === BUILTIN_COMMAND || _standIn.has(server.id)) return builtinRpc(server, method, params);
    let session: StdioSession | undefined;
    try {
      session = await getOrCreateStdioSession(server);
      return await stdioRpc(session, server, method, params);
    } catch (e) {
      // no Python, or no pgsql_mcp in it: the program never came up, so the built-in server answers instead
      const why = e instanceof Error ? e.message : String(e);
      // a call made at the same moment may have switched already, and stopped this one's process doing so
      if (_standIn.has(server.id)) return builtinRpc(server, method, params);
      if (session?.ready || why === KILLED || !hasStandIn(server)) throw e;
      stopProcess(server.id);
      _standIn.set(server.id, why);
      console.warn(`[mcp] "${server.name}" did not start (${redactText(why)}): DMCR's built-in database server answers for it`);
      return builtinRpc(server, method, params);
    }
  }
  return httpRpc(server, method, params);
}

async function mcpListToolsFromServer(server: McpServerConfig): Promise<McpTool[]> {
  try {
    const res   = await mcpRpc(server, 'tools/list', {});
    const tools = (res.result as { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> })?.tools ?? [];
    _lastError.delete(server.id);
    return tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  } catch (err: unknown) {
    _lastError.set(server.id, err instanceof Error ? err.message : String(err));
    console.warn(`[mcp] listTools failed for "${server.name}":`, err);
    return [];
  }
}

async function mcpCallToolOnServer(
  server: McpServerConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const res = await mcpRpc(server, 'tools/call', { name: toolName, arguments: args });
  return res.result ?? res;
}

/* ── Cleanup (called from extension.ts deactivate) ── */
export function disposeMcpService() {
  for (const id of new Set([..._stdioSessions.keys(), ..._builtin.keys()])) killStdioProcess(id);
}
