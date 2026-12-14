/**
 * MCP server + schema explorer message handlers.
 */
import * as vscode from "vscode";
import * as fs from "fs";
import { callSchemaCapability, discoverAllSchemas, validateDbServer } from "../../../services/mcp/agent/mcp-db-agent";
import type { HandlerContext, Message } from "./types";
import {
  buildTableSnapshot, checkWhere, columnsQuery, countQuery, primaryKeyQuery, snapshotName,
  takenNamesQuery, uniqueSnapshotName, type SnapshotColumn, type SnapshotRows,
} from "../../../services/snapshot/table-snapshot";

/** One read-only query through the server's run_readonly_query tool → rows as objects. */
async function mcpRows(sql: string, serverId?: string): Promise<Record<string, string | null>[]> {
  const r = await callSchemaCapability('run_readonly_query', { sql, limit: 1000 }, serverId);
  if (!r.success) { throw new Error(r.error ?? 'query failed'); }
  const data = r.data as { columns?: string[]; rows?: (string | null)[][]; error?: string } | null;
  if (data?.error) { throw new Error(data.error); }
  const cols = data?.columns ?? [];
  return (data?.rows ?? []).map(row => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

/** Columns (exact types), primary key and existing backup names of a table, read over MCP. */
async function readSnapshotSource(schema: string, table: string, serverId?: string) {
  const colRows = await mcpRows(columnsQuery(schema, table), serverId);
  if (!colRows.length) { throw new Error(`${schema}.${table} is not a table on this server`); }
  const columns: SnapshotColumn[] = colRows.map(r => ({ name: String(r.name), type: String(r.type), notNull: r.not_null === 'True' || r.not_null === 'true' || r.not_null === 't' }));
  const primaryKey = (await mcpRows(primaryKeyQuery(schema, table), serverId)).map(r => String(r.name));
  return { columns, primaryKey };
}

async function countRows(schema: string, table: string, where: string | undefined, serverId?: string): Promise<number> {
  const rows = await mcpRows(countQuery(schema, table, where), serverId);
  return Number(rows[0]?.n ?? 0);
}

async function takenNames(schema: string, prefix: string, serverId?: string): Promise<string[]> {
  return (await mcpRows(takenNamesQuery(schema, prefix), serverId)).map(r => String(r.name));
}

async function serverLabel(serverId?: string): Promise<string> {
  try {
    const { listDatabaseServers } = await import('../../../services/mcp/server/mcp.js');
    const srv = listDatabaseServers().find(s => s.id === serverId);
    return srv ? `MCP server "${srv.name}"` : 'MCP';
  } catch { return 'MCP'; }
}

/** The current definition of an object through its MCP server: every version of a function that has several. Throws why there is none. */
async function objectDefinition(schema: string, name: string, kind: string, serverId?: string): Promise<string> {
  const limit = <T,>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the database did not answer in 15 s')), 15_000))]);
  type Answer = { ddl?: string; definition?: string; sql?: string; error?: unknown; rows?: unknown[][] } | string | null;
  if (kind === 'function') {
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const all = await limit(callSchemaCapability('run_readonly_query', { limit: 100, sql: `SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ${q(schema)} AND p.proname = ${q(name)} AND p.prokind IN ('f', 'p') ORDER BY p.oid` }, serverId)).catch(() => null);
    const rows = all?.success ? (all.data as { rows?: unknown[][] } | null)?.rows ?? [] : [];
    if (rows.length) return rows.map(r => `${String(r[0]).trim()};\n`).join('\n');
  }
  const r = await limit(callSchemaCapability('get_ddl', { schema, name, object_type: kind }, serverId));
  if (!r.success) throw new Error(r.error ?? 'the MCP server has no tool for it');
  const d = r.data as Answer;
  if (d && typeof d === 'object' && d.error) throw new Error(String(d.error));
  const ddl = typeof d === 'string' ? d : d?.ddl || d?.definition || d?.sql || '';
  if (!ddl.trim()) throw new Error(`${schema}.${name} was not found. It may have been dropped or renamed: press Refresh.`);
  return ddl;
}

export async function handleMcpMessage(ctx: HandlerContext, msg: Message): Promise<boolean> {
  const { webview } = ctx;

  /** The server list for the page: secrets masked, plus which hand-added servers copy a DMCR Config database */
  const postServers = async () => {
        const { listServersForUi, listServers } = await import('../../../services/mcp/server/mcp.js');
    const { dbProgram, cfgEnvConns, dbKey } = await import('../../../services/mcp/server/env-servers.js');
    // a hand-added server on the same database as a DMCR Config environment: the page says so
    const envByDb = Object.fromEntries(Object.entries(cfgEnvConns()).map(([n, c]) => [dbKey(c), n]));
    const sameDb: Record<string, string> = {};
    for (const s of listServers()) {
      if (s.managed) continue;
      const v = Object.values(s.env ?? {}).find(x => /^postgres(ql)?:\/\//.test(String(x)) || /^@env:/.test(String(x)));
      const env = !v ? undefined : String(v).startsWith('@env:') ? String(v).slice(5) : envByDb[dbKey(String(v))];
      if (env) sameDb[s.id] = env;
    }
    webview.postMessage({ type: "mcpServers", payload: listServersForUi().map(s => ({ ...s, sameDbAs: sameDb[s.id] })) });
    webview.postMessage({ type: "dbMcpProgram", payload: dbProgram() });
  };

  switch (msg.type) {

    /* ── MCP Servers ── */
    /* Duplicate: a copy with the same command, args and (keychain) secrets, as an ordinary server of the user's */
    case "duplicateMcpServer": {
      try {
        const { listServers, upsertServer } = await import('../../../services/mcp/server/mcp.js');
        const { id } = msg.payload as { id: string };
        const src = listServers().find(x => x.id === id);
        if (!src) throw new Error(`no server ${id}`);
        const names = new Set(listServers().map(x => x.name));
        let name = `${src.name} copy`; for (let n = 2; names.has(name); n++) name = `${src.name} copy ${n}`;
        const { id: _id, createdAt: _c, updatedAt: _u, managed: _m, envName: _e, customized: _cu, ...rest } = src;
        const copy = await upsertServer({ ...rest, id: `mcp_${Date.now()}`, name });
        await postServers();
        webview.postMessage({ type: "mcpServerDuplicated", payload: { id: copy.id } });
      } catch (e) { webview.postMessage({ type: "error", payload: `duplicateMcpServer: ${e instanceof Error ? e.message : String(e)}` }); }
      return true;
    }

    /* Restore defaults: every DMCR Config environment gets DMCR's own server back (deleted or edited) */
    case "restoreDefaultMcpServers": {
      try {
        const { syncEnvMcpServers } = await import('../../../services/mcp/server/env-servers.js');
        const r = await syncEnvMcpServers({ restore: true });
        await postServers();
        webview.postMessage({ type: "mcpDefaultsRestored", payload: r });
      } catch (e) { webview.postMessage({ type: "error", payload: `restoreDefaultMcpServers: ${e instanceof Error ? e.message : String(e)}` }); }
      return true;
    }

    /* the database MCP program (one per install): saved, then the environment servers re-synced */
    case "saveDbMcpProgram": {
      const p = (msg.payload ?? {}) as { command?: string; args?: string[]; cwd?: string };
      try {
        const { saveDbProgram, syncEnvMcpServers } = await import('../../../services/mcp/server/env-servers.js');
        if (p.command?.trim()) saveDbProgram({ command: p.command, args: p.args ?? [], cwd: p.cwd });
        const r = await syncEnvMcpServers();
        webview.postMessage({ type: "dbMcpProgramSaved", payload: r });
      } catch (e) { webview.postMessage({ type: "error", payload: `saveDbMcpProgram: ${e instanceof Error ? e.message : String(e)}` }); }
      return true;
    }

    case "getMcpServers": {
      try {
        await postServers();
      } catch {
        webview.postMessage({ type: "mcpServers", payload: [] });
      }
      return true;
    }

    case "upsertMcpServer": {
      try {
        const { upsertServer, listServersForUi, listDatabaseServers, deleteServer } = await import('../../../services/mcp/server/mcp.js');
        const payload = msg.payload as Record<string, unknown>;
        if (payload.id && listServersForUi().some(x => x.id === payload.id && x.managed)) payload.customized = true;
        const isDatabase = payload.category === 'database';
        const { listServers } = await import('../../../services/mcp/server/mcp.js');
        const before = listServers().find(x => x.id === payload.id);
        const saved = await upsertServer(payload);
        // an edit that does not work puts the server back as it was; a new one is not added
        const undo = async () => { if (before) { await upsertServer({ ...before }); } else { deleteServer(saved.id); } };

        if (isDatabase) {
          try {
            const validation = await Promise.race([
              validateDbServer(saved.id, saved.name),
              new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Validation timed out after 15 s')), 15_000)),
            ]);
            if (!validation.compliant) {
              await undo();
              const missingList = validation.missing.join(', ');
              await postServers();
              webview.postMessage({
                type: "dbMcpValidation",
                payload: {
                  serverId: saved.id,
                  serverName: saved.name,
                  compliant: false,
                  supported: validation.supported,
                  missing: validation.missing,
                  error: `${validation.error ?? `Server "${saved.name}" does not implement required DB capabilities: ${missingList}.`} ${before ? 'Your edit was not saved.' : 'It was not added.'}`,
                },
              });
              return true;
            }
            webview.postMessage({
              type: "dbMcpValidation",
              payload: {
                serverId: saved.id,
                serverName: saved.name,
                compliant: true,
                supported: validation.supported,
                missing: [],
              },
            });
          } catch (valErr) {
            await undo();
            await postServers();
            webview.postMessage({
              type: "dbMcpValidation",
              payload: {
                serverId: saved.id,
                serverName: saved.name,
                compliant: false,
                supported: [],
                missing: [],
                error: `Could not validate server "${saved.name}": ${valErr instanceof Error ? valErr.message : String(valErr)}. Make sure the server is running and reachable.`,
              },
            });
            return true;
          }
        }

        await postServers();
        vscode.commands.executeCommand('setContext', 'dmcr.hasDbMcp', listDatabaseServers().length > 0);
      } catch (e: unknown) {
        webview.postMessage({ type: "error", payload: `upsertMcpServer: ${e instanceof Error ? e.message : String(e)}` });
      }
      return true;
    }

    case "deleteMcpServer": {
      try {
        const { deleteServer, listServersForUi, listDatabaseServers } = await import('../../../services/mcp/server/mcp.js');
        const { id } = msg.payload as { id: string };
        const gone = listServersForUi().find(x => x.id === id);
        if (gone?.managed && gone.envName) { const { dismissEnvServer } = await import('../../../services/mcp/server/env-servers.js'); dismissEnvServer(gone.envName); }
        deleteServer(id);
        await postServers();
        vscode.commands.executeCommand('setContext', 'dmcr.hasDbMcp', listDatabaseServers().length > 0);
      } catch (e: unknown) {
        webview.postMessage({ type: "error", payload: `deleteMcpServer: ${e instanceof Error ? e.message : String(e)}` });
      }
      return true;
    }

    case "validateDbMcpServer": {
      const { id: valId, name: valName } = (msg.payload ?? {}) as { id?: string; name?: string };
      if (!valId) return true;
      try {
        const validation = await Promise.race([
          validateDbServer(valId, valName),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 15_000)),
        ]);
        webview.postMessage({ type: "dbMcpValidation", payload: { ...validation } });
      } catch (e) {
        webview.postMessage({
          type: "dbMcpValidation",
          payload: { serverId: valId, serverName: valName ?? valId, compliant: false, supported: [], missing: [], error: String(e) },
        });
      }
      return true;
    }

    case "getMcpTools": {
      const { id } = (msg.payload ?? {}) as { id?: string };
      if (!id) {
        webview.postMessage({ type: "mcpTools", payload: { id, tools: [], error: "No server id" } });
        return true;
      }
      try {
        const { mcpListTools, mcpLastError } = await import('../../../services/mcp/server/mcp.js');
        const refresh = true;
        const tools = await mcpListTools(id, refresh);
        webview.postMessage({ type: "mcpTools", payload: { id, tools, error: tools.length ? null : mcpLastError(id) ?? null } });
      } catch (e: unknown) {
        webview.postMessage({ type: "mcpTools", payload: { id, tools: [], error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    case "restartMcpServer": {
      const { id } = (msg.payload ?? {}) as { id?: string };
      if (!id) { webview.postMessage({ type: "mcpRestarted", payload: { id, tools: [], error: "No server id" } }); return true; }
      try {
        const { restartServer, mcpLastError } = await import('../../../services/mcp/server/mcp.js');
        const tools = await restartServer(id);
        webview.postMessage({ type: "mcpRestarted", payload: { id, tools, error: tools.length ? null : mcpLastError(id) ?? null } });
      } catch (e: unknown) {
        webview.postMessage({ type: "mcpRestarted", payload: { id, tools: [], error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    /* ── MCP Schema Explorer ── */
    case "getDbMcpStatus": {
      const { listDatabaseServers: listDbServers } = await import('../../../services/mcp/server/mcp.js');
      const hasDbMcp = listDbServers().length > 0;
      webview.postMessage({ type: 'dbMcpStatus', payload: { hasDbMcp } });
      return true;
    }

    case "getDbMcpServers": {
      const { listDatabaseServers: listDbSrvs } = await import('../../../services/mcp/server/mcp.js');
      const servers = listDbSrvs().map(s => ({ id: s.id, name: s.name, envName: s.envName }));
      // the active DMCR Config environment: the AI checks query its database unless the Runner says another
      let activeEnv = '';
      try {
        const { getUserCfgPath: cfgPathOf } = await import('../../../storage/runner-paths.js');
        const { parseDmcrIni: parseIni, cfgActiveEnv: activeOf } = await import('./dmcr-cfg.js');
        const p = cfgPathOf();
        if (p && fs.existsSync(p)) activeEnv = activeOf(parseIni(fs.readFileSync(p, 'utf8')));
      } catch { /* no dmcr.cfg yet */ }
      webview.postMessage({ type: 'dbMcpServers', payload: { servers, activeEnv } });
      return true;
    }

    case "discoverAllDbSchemas": {
      try {
        const live = await discoverAllSchemas();
        // the live schemas (for browsing); changes are written without a schema, so no ${schema} entry
        const { envSchemaMap } = await import('../../../services/schema/env-schema.js');
        const envSchemas = envSchemaMap();
        const schemas = live;
        webview.postMessage({ type: 'allDbSchemas', payload: { schemas, envSchemas } });
      } catch {
        webview.postMessage({ type: 'allDbSchemas', payload: { schemas: [] } });
      }
      return true;
    }

    case "discoverMcpSchemas": {
      const sid = (msg.payload as { serverId?: string })?.serverId;
      try {
        const schemasResult = await Promise.race([
          callSchemaCapability('discover_schemas', {}, sid),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Schema discovery timed out after 15 s')), 15_000)),
        ]);
        if (!schemasResult.success) {
          webview.postMessage({ type: 'mcpSchemas', payload: { serverId: sid, schemas: [], connected: false, error: schemasResult.error ?? 'No tool matched for schema listing' } });
          return true;
        }
        const schemas: string[] = (schemasResult.data as { schemas?: string[] })?.schemas ?? [];
        webview.postMessage({ type: 'mcpSchemas', payload: { serverId: sid, schemas, connected: true } });
      } catch (e: unknown) {
        webview.postMessage({ type: 'mcpSchemas', payload: { serverId: sid, schemas: [], connected: false, error: String(e) } });
      }
      return true;
    }

    case "discoverMcpObjects": {
      const { schema, serverId: objSid } = (msg.payload ?? {}) as { schema?: string; serverId?: string };
      if (!schema) { webview.postMessage({ type: 'mcpObjects', payload: { schema, serverId: objSid, objects: null, error: 'No schema' } }); return true; }
      try {
        const objResult = await Promise.race([
          callSchemaCapability('discover_objects', { schema }, objSid),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out fetching objects')), 15_000)),
        ]);
        if (!objResult.success) {
          webview.postMessage({ type: 'mcpObjects', payload: { schema, serverId: objSid, objects: null, error: objResult.error ?? 'No tool matched for object listing' } });
          return true;
        }
        const said = (objResult.data as { error?: unknown } | null)?.error;
        if (said) throw new Error(String(said));
        const raw = (objResult.data as { objects?: Array<{ name: string; type: string }> })?.objects ?? [];
        const objects = {
          tables:    raw.filter(o => o.type === 'table').map(o => o.name),
          views:     raw.filter(o => o.type === 'view').map(o => o.name),
          functions: raw.filter(o => o.type === 'function').map(o => o.name),
          sequences: raw.filter(o => o.type === 'sequence').map(o => o.name),
        };
        webview.postMessage({ type: 'mcpObjects', payload: { schema, serverId: objSid, objects } });
      } catch (e: unknown) {
        webview.postMessage({ type: 'mcpObjects', payload: { schema, serverId: objSid, objects: null, error: String(e) } });
      }
      return true;
    }

    case "describeMcpTable": {
      const { schema, table, serverId: descSid } = (msg.payload ?? {}) as { schema?: string; table?: string; serverId?: string };
      if (!schema || !table) { webview.postMessage({ type: 'mcpTableDesc', payload: { schema, table, serverId: descSid, columns: null, error: 'Missing params' } }); return true; }
      try {
        const descResult = await Promise.race([
          callSchemaCapability('describe_table', { schema, name: table }, descSid),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out fetching columns')), 15_000)),
        ]);
        if (!descResult.success) {
          webview.postMessage({ type: 'mcpTableDesc', payload: { schema, table, serverId: descSid, columns: null, error: descResult.error ?? 'No tool matched for table description' } });
          return true;
        }
        const data = descResult.data as { columns?: Array<{ name: string; type?: string; data_type?: string; is_nullable?: boolean; nullable?: boolean; column_default?: string; default_value?: string }> } | null;
        const said = (descResult.data as { error?: unknown } | null)?.error;
        if (said) throw new Error(String(said));
        const columns = (data?.columns ?? []).map(c => ({
          name: c.name,
          type: c.type || c.data_type || '',
          nullable: c.nullable ?? c.is_nullable,
          default_value: c.default_value || c.column_default || null,
        }));
        webview.postMessage({ type: 'mcpTableDesc', payload: { schema, table, serverId: descSid, columns } });
      } catch (e: unknown) {
        webview.postMessage({ type: 'mcpTableDesc', payload: { schema, table, serverId: descSid, columns: null, error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    case "mcpCallTool": {
      const { serverId, toolName, args } = msg.payload as { serverId: string; toolName: string; args?: Record<string, unknown> };
      try {
        const { mcpCallTool } = await import('../../../services/mcp/server/mcp.js');
        const result = await mcpCallTool(serverId, toolName, args ?? {});
        webview.postMessage({ type: "mcpToolResult", payload: { serverId, toolName, success: true, data: result } });
      } catch (e: unknown) {
        webview.postMessage({ type: "error", payload: `mcpCallTool(${toolName}): ${e instanceof Error ? e.message : String(e)}` });
      }
      return true;
    }

    /* ── Schema Explorer (sidebar, Assistant): an object's current definition, shown or copied ── */
    case "objectDdl": {
      const { requestId, schema, name, nodeType, serverId } = msg.payload as { requestId?: number; schema: string; name: string; nodeType: string; serverId?: string };
      const answer = await objectDefinition(schema, name, nodeType, serverId)
        .then(ddl => ({ ddl }), (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
      webview.postMessage({ type: 'objectDdl', payload: { requestId, name, ...answer } });
      return true;
    }

    case "getObjectDefinition": {
      const { schema, name, nodeType, serverId } = msg.payload as { schema: string; name: string; nodeType: string; serverId?: string };
      try {
        await vscode.env.clipboard.writeText(await objectDefinition(schema, name, nodeType, serverId));
        vscode.window.showInformationMessage(`Definition copied to clipboard: ${name}`);
      } catch (e: unknown) {
        vscode.window.showErrorMessage(`Could not read the definition of ${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
      return true;
    }

    /* ── Table snapshot: a change folder that copies a table into <table>_backup_DD_MM_YYYY ── */
    case "snapshotTablePrepare": {
      const { schema, table, serverId } = (msg.payload ?? {}) as { schema: string; table: string; serverId?: string };
      try {
        const { columns, primaryKey } = await readSnapshotSource(schema, table, serverId);
        const rowCount = await countRows(schema, table, undefined, serverId);
        const base = snapshotName(table);
        const suggestedName = uniqueSnapshotName(base, await takenNames(schema, base, serverId));
        webview.postMessage({ type: 'tableSnapshotInfo', payload: { schema, table, serverId, server: await serverLabel(serverId), columns, primaryKey, rowCount, suggestedName } });
      } catch (e: unknown) {
        webview.postMessage({ type: 'tableSnapshotInfo', payload: { schema, table, serverId, error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    case "snapshotTableCount": {
      const { schema, table, serverId, where } = (msg.payload ?? {}) as { schema: string; table: string; serverId?: string; where?: string };
      try {
        const problem = where !== undefined ? checkWhere(where) : null;
        if (problem) { throw new Error(problem); }
        webview.postMessage({ type: 'tableSnapshotCount', payload: { where, count: await countRows(schema, table, where, serverId) } });
      } catch (e: unknown) {
        webview.postMessage({ type: 'tableSnapshotCount', payload: { where, error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    case "createTableSnapshot": {
      const p = (msg.payload ?? {}) as { schema: string; table: string; serverId?: string; rows: SnapshotRows; where?: string; backupName: string; location?: string };
      try {
        const backupName = (p.backupName ?? '').trim();
        if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(backupName)) { throw new Error('Backup table name: letters, digits and _ only, not starting with a digit'); }
        // Read everything again: the change must match the table as it is now
        const { columns, primaryKey } = await readSnapshotSource(p.schema, p.table, p.serverId);
        if ((await takenNames(p.schema, backupName, p.serverId)).includes(backupName)) {
          throw new Error(`${p.schema}.${backupName} already exists on this server — pick another name`);
        }
        const where = p.rows === 'where' ? p.where : undefined;
        const rowsAtGeneration = p.rows === 'none' ? 0 : await countRows(p.schema, p.table, where, p.serverId); // also validates the WHERE
        const change = buildTableSnapshot({
          schema: p.schema, table: p.table, columns, primaryKey, rows: p.rows, where, backupName,
          sourceLabel: await serverLabel(p.serverId), rowsAtGeneration,
        });
        const { saveChangeToDisk } = await import('./types.js');
        const { nextId, folderRel } = await saveChangeToDisk({ ...change, location: p.location });
        webview.postMessage({ type: 'tableSnapshotCreated', payload: { folderId: nextId, folderRel, backup: `${p.schema}.${backupName}`, rowsAtGeneration } });
        try {
          const { DmcrPanel } = await import("../DmcrPanel.js");
          DmcrPanel.currentPanel?.postMessage({ type: 'generationDone', payload: { folderId: nextId, folderRel, isDanger: false } });
        } catch { /* main panel may not be open */ }
      } catch (e: unknown) {
        webview.postMessage({ type: 'tableSnapshotCreated', payload: { error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    case "openFormWithPrefill": {
      const { form, table, schema, sql, hint, columns, manual } = msg.payload as { form: string; table?: string; schema?: string; sql?: string; hint?: string; columns?: Array<{name: string; type: string}>;
        /** the Manual tab's fields (Data Diff → make prod match) */
        manual?: { name: string; deploy: string; verify: string; revert: string; tags?: string } };
      try {
        const { DmcrPanel } = await import("../DmcrPanel.js");
        const prefill = { type: 'formPrefill', payload: { form, table, schema, sql, hint, columns, manual } };
        // The main panel when there is one (Schema Explorer is a separate panel); otherwise the
        // page that asked — e.g. Schema Diff → Generate Migration in DMCR Web, which has no DmcrPanel.
        if (DmcrPanel.currentPanel) { DmcrPanel.currentPanel.postMessage(prefill); }
        else { webview.postMessage(prefill); }
      } catch { /* main panel may not be open */ }
      return true;
    }

    default:
      return false;
  }
}
