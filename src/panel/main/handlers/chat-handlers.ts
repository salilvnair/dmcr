/**
 * Chat / conversation message handlers: requestConversationHtml, chat (MasterAgent routing).
 */
import * as crypto from "crypto";
import * as vscode from "vscode";
import { setSelfCheckContext } from "../../../forms/llm/generation/self-check";
import { REPLY_FORMAT } from "../../../services/assistant/reply-format";
import * as path from "path";
import * as fs from "fs";
import {
  generateDmcrChangeWithCopilot,
  generateDmcrChangeWithCustomClient,
  loadDmcrContextText,
  type DmcrGeneratedChange,
} from "../../../forms/llm/generation/generator";
import { searchWiki } from "../../../forms/llm/generation/wiki-search";
import { getResolvedPrompt, getResolvedUserPrompt, getAgentName } from "../../../storage/prompt-library";
import { callActiveLlm } from "../../../services/llm/core/llm-client";
import {
  getActiveFamily,
  getActiveCustomProviderKey,
} from "../../../services/llm/core/llm-settings";
import {
  getAllCustomProviders,
  createCustomProviderClient,
} from "../../../services/llm/core/custom-providers";
import { getMaxAuditId, insertAudit, saveConversationSql, getConversationSql, upsert, remove, readCollection } from "../../../storage/db";
import { buildAgentPoolPrompt, executeAgentPoolCall } from "../../../services/agent-pool";
import { buildMcpToolsPrompt, executeMcpToolCalls, buildMcpResultsPrompt, getConfiguredMcpServers } from "../../../services/mcp/agent/mcp-agent";
import type { McpServerConfig } from "../../../services/mcp/server/mcp";
import { hasServerConn, serverConnUrl, connRef } from "../../../services/mcp/server/conn-url";
import type { HandlerContext, Message, PendingGeneration } from "./types";
import { compareChangeIds } from '../../../storage/change-order';

/**
 * A metadata form waits for its OK in memory and in DMCR's database, so a form still on screen works after
 * DMCR restarts, or when its chat is opened again from history. Kept a week, then dropped.
 */
const PENDING = 'pending_generation';
const PENDING_DAYS = 7;
type StoredPending = PendingGeneration & { at: number };
function storePending(id: string, p: PendingGeneration): void {
  const old = Date.now() - PENDING_DAYS * 86_400_000;
  for (const [k, v] of Object.entries(readCollection<StoredPending>(PENDING))) if (!v?.at || v.at < old) remove(PENDING, k);
  upsert<StoredPending>(PENDING, id, { ...p, at: Date.now() });
}
function findPending(mem: Record<string, PendingGeneration>, id: string | undefined, conversationId: string | undefined): [string, PendingGeneration] | undefined {
  if (id && mem[id]) return [id, mem[id]];
  const stored = readCollection<StoredPending>(PENDING);
  if (id && stored[id]) return [id, stored[id]];
  // older forms carry no pendingId: the latest one of this conversation
  const k = Object.keys(mem).filter(x => mem[x].conversationId === conversationId).pop();
  if (k) return [k, mem[k]];
  const s = Object.entries(stored).filter(([, v]) => v.conversationId === conversationId).sort((a, b) => a[1].at - b[1].at).pop();
  return s ? [s[0], s[1]] : undefined;
}

/** The {"mcpToolCalls": [...]} object an AI answer asks for tools with, also when it wraps it in prose or a code block. */
function toolCallsIn(text: string): Array<{ tool: string; args: Record<string, unknown> }> {
  const k = text.indexOf('"mcpToolCalls"');
  if (k === -1) return [];
  const a = text.lastIndexOf('{', k);
  if (a === -1) return [];
  let depth = 0, inStr = false;
  for (let i = a; i < text.length; i++) {
    const ch = text[i];
    if (inStr) { if (ch === '\\') i++; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try { const p = JSON.parse(text.slice(a, i + 1)); return Array.isArray(p.mcpToolCalls) ? p.mcpToolCalls : []; } catch { return []; }
    }
  }
  return [];
}

/**
 * The DMCR Config environments for a question about the database: each one's schema and database server, so
 * "the orders table" can be looked up without a schema. Which database it is about is DMCR's call, not the AI's:
 * the one environment the question names, else the active one; naming more than one opens them all.
 */
async function questionEnvironments(question: string, opts: { all?: boolean } = {}): Promise<{ scope: { dbServerId?: string; envName?: string }; section: string; /** the ones it is about: named, else the active one */ envs: string[] }> {
  try {
    const { cfgEnvSchemas, cfgEnvConns, managedId } = await import('../../../services/mcp/server/env-servers.js');
    const schemas = cfgEnvSchemas();
    const envs = Object.keys(schemas);   // the active environment first
    const says = (e: string) => new RegExp(`\\b${e.replace(/[^A-Za-z0-9_-]/g, '')}\\b`, 'i').test(question);
    const named = envs.filter(says);
    const every = [...new Set([...envs, ...Object.keys(cfgEnvConns())])];
    const about = every.filter(says);
    const on = opts.all ? undefined : named.length === 1 ? named[0] : named.length === 0 ? envs[0] : undefined;
    const lines = Object.entries(schemas).filter(([env]) => !on || env === on)
      .map(([env, sch]) => `  ${env}: schema ${sch} · its database server is "${managedId(env)}" (call its tools as "${managedId(env)}.<tool>")`);
    return {
      envs: about.length ? about : every.slice(0, 1),
      scope: on ? { dbServerId: managedId(on), envName: on } : {},
      section: lines.length ? `\n\n━━━ ENVIRONMENTS (DMCR Config) ━━━\nEach environment has its own schema (set in DMCR Config); DMCR runs changes there as their search_path, so change files and the user name tables WITHOUT a schema.${on ? ` This question is answered on ${on}: use its schema and its tools, and say it is ${on}.` : ' A table name, or ${schema}, without an environment means the first one below (the active environment): say which.'}\n${lines.join('\n')}` : '',
    };
  } catch { return { scope: {}, section: '', envs: [] }; /* no DMCR Config: tools only */ }
}

/** What the AI is told about the definitions DMCR read for it before asking. */
const READ_FOR_YOU = '\n\nDMCR read the definitions above from the live database just now, for this question: they are current. Answer from them; request tools only for what is not there.';
/** Says in an answer which definitions were too big to send and not looked up either, above its "Next:" suggestions. */
function withNotSentNote(answer: string, ctx: { omitted: string[]; limit: number; byModel?: boolean }, first: string): string {
  const asked = JSON.stringify(toolCallsIn(first));
  const missed = ctx.omitted.filter(o => !asked.includes(`"${o.split(' (')[0]}"`));
  if (!missed.length) return answer;
  const note = `> **Too big to send with your question:** ${missed.join(', ')}. ${ctx.byModel ? 'The AI model cannot take more: pick a bigger one' : `The limit is ${ctx.limit.toLocaleString('en-US')} characters: raise it`} in Settings \u2192 LLM Provider.`;
  const next = /\n+(Next:[^\n]*)\s*$/.exec(answer);
  return next ? `${answer.slice(0, next.index)}\n\n${note}\n\n${next[1]}` : `${answer}\n\n${note}`;
}

/**
 * Goes on from an AI answer that asks for database tools: they run (read-only), the AI gets their results and may ask
 * for more, since a first look often leads to a second (schemas, then the table's DDL). A few rounds at most.
 */
async function answerWithTools(first: string, o: { system: string; question: string; conversationId: string; scope?: { dbServerId?: string; envName?: string }; token: vscode.CancellationToken; progress: (text: string) => void }): Promise<string> {
  const { callActiveLlmOnce, mcpToolErrors } = await import('../../../services/llm/core/llm-client.js');
  const ROUNDS = 4;
  let text = first, found = '';
  const errors: string[] = [];
  for (let round = 1; round <= ROUNDS; round++) {
    const calls = toolCallsIn(text);
    if (!calls.length) return text;
    o.progress(`Reading the database (${calls.length} tool call${calls.length === 1 ? '' : 's'})\u2026`);
    const results = await executeMcpToolCalls(calls, o.conversationId, o.scope);
    errors.push(...mcpToolErrors(calls, results));
    found += buildMcpResultsPrompt(results);
    o.progress('Writing the answer\u2026');
    text = await callActiveLlmOnce(o.system + '\n\n' + found,
      `Based on the tool results above, answer in clear markdown${round === ROUNDS ? ' (do not request more tools)' : '; request more tools only if they are needed to answer'}:\n\n${o.question}`,
      0.3, o.token, 'answering with the database results');
  }
  if (!toolCallsIn(text).length) return text;
  return errors.length
    ? `# Database not reachable\n\nI couldn't read it from the database:\n\n${errors.map(e => `- ${e}`).join('\n')}\n\nDMCR couldn't use that database's connection. Check it in Settings \u2192 Databases and press Test.`
    : "# No answer from the database\n\nI couldn't get an answer from the database tools. Try asking again, naming the table and the environment.";
}

export async function handleChatMessage(ctx: HandlerContext, msg: Message): Promise<boolean> {
  setSelfCheckContext(ctx.extensionPath, ctx.extensionContext);
  const { webview } = ctx;

  switch (msg.type) {

    /* ── Inline conversation HTML (navbar tab) ── */
    case "requestConversationHtml": {
      const distPath = path.join(ctx.extensionUri.fsPath, "webview", "dist");
      const htmlDir  = path.join(distPath, "webview-ui");
      const htmlPath = path.join(htmlDir, "conversation.html");
      if (!fs.existsSync(htmlPath)) return true;
      let html = fs.readFileSync(htmlPath, "utf8");
      html = html.replace(/(src|href)="((?:\.\.\/|\.\/|\/)[^"]+)"/g, (_m: string, attr: string, assetPath: string) => {
        const filePath = assetPath.startsWith("/")
          ? path.join(distPath, assetPath.slice(1))
          : path.resolve(htmlDir, assetPath);
        const resourceUri = webview.asWebviewUri(vscode.Uri.file(filePath));
        return `${attr}="${resourceUri}"`;
      });
      html = html.replace(/\s+crossorigin/g, "");
      const nonce = crypto.randomBytes(16).toString('base64');
      const shim = `<script nonce="${nonce}">
  if (window.parent && window.parent !== window && window.parent.__DMCR_VSCODE_API__) {
    window.__DMCR_VSCODE_API__ = window.parent.__DMCR_VSCODE_API__;
  } else {
    try { window.__DMCR_VSCODE_API__ = acquireVsCodeApi(); } catch(e) {}
  }
  window.__DMCR_MODE__ = 'vscode-extension';
</script>`;
      html = html.replace("</head>", `${shim}\n</head>`);
      const csp2 = [
        `default-src 'none'`,
        `script-src ${webview.cspSource} 'nonce-${nonce}'`,
        `style-src  ${webview.cspSource} 'unsafe-inline'`,
        `font-src   ${webview.cspSource} data:`,
        `img-src    ${webview.cspSource} data: https: blob:`,
        `connect-src 'none'`,
      ].join("; ");
      html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, `<meta http-equiv="Content-Security-Policy" content="${csp2}">`);
      if (!html.includes("Content-Security-Policy")) {
        html = html.replace("<head>", `<head>\n<meta http-equiv="Content-Security-Policy" content="${csp2}">`);
      }
      ctx.state.inlineConvSessionStartId = getMaxAuditId();
      webview.postMessage({ type: 'formHtml', payload: { form: 'conversation', html } });
      return true;
    }

    /* ── Inline conversation chat — MasterAgent routing ── */
    case "chat": {
       
      const { msgId, payload } = msg as { msgId?: string; payload?: any };
      const userText: string = payload?.text ?? "";
      // a new message: the Assistant's step list starts over
      webview.postMessage({ type: 'genActivity', payload: { form: 'conversation', reset: true } });

      // ── Handle metadata form response (from DmcrMetadataFormRenderer) ──
      const inputParams = payload?.inputParams ?? {};
      if (inputParams.action === 'metadata_confirmed' || inputParams.action === 'metadata_skipped') {
        const pendingMap = ctx.state.pendingGenerations;
        const found = findPending(pendingMap, inputParams.pendingId as string | undefined, payload?.conversationId);
        const [pendingKey, pending] = found ?? [undefined, undefined];
        if (!pending || !pendingKey) {
          webview.postMessage({ type: 'reply', msgId, text: JSON.stringify({ type: 'text', rawText: 'This metadata form has expired (the chat was reset or the change was already generated). Please describe the change again.' }) });
          webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
          return true;
        }
        delete pendingMap[pendingKey];
        remove(PENDING, pendingKey);

        const progress2 = (text: string) =>
          webview.postMessage({ type: 'sseEvent', stage: 'VERBOSE', data: JSON.stringify({ verbose: { text } }) });
        progress2(`${getAgentName('DMCR_RULES')} is generating your change\u2026`);

        const activeCustomKey2 = getActiveCustomProviderKey();
        const activeFamily2    = getActiveFamily();
        const cts2 = new vscode.CancellationTokenSource();
        ctx.disposables.push({ dispose: () => cts2.dispose() });

        try {
          const t0_2 = Date.now();
          let fullResponseText2 = '';
          let dmcrProgressSent2 = false;
          let usedModelLabel2 = '';
          const onChunk2 = (chunk: string) => { fullResponseText2 = chunk; if (!dmcrProgressSent2 && chunk.includes('"changeName"')) { dmcrProgressSent2 = true; progress2("Generating DMCR change\u2026"); } };
          // the AI's tokens are counted on its step in the progress card (trackAi), never shown raw
          const onToken2 = (_delta: string) => { /* streamed size is reported by the generator's AI step */ };
          // every step (MCP calls, the AI request, the self-check) goes to the Assistant's progress card
          const { withActivity } = await import('../../../services/activity.js');
          const postActivity2 = (event: unknown) => webview.postMessage({ type: 'genActivity', payload: { form: 'conversation', event } });
          let change2: DmcrGeneratedChange;
          if (activeCustomKey2) {
            const allP2 = getAllCustomProviders();
            const pCfg2 = allP2.find(p => p.key === activeCustomKey2);
            if (!pCfg2) throw new Error(`Custom provider '${activeCustomKey2}' not found.`);
            const client2 = await createCustomProviderClient(activeCustomKey2);
            const modelId2 = pCfg2.activeModel ?? '';
            usedModelLabel2 = `${pCfg2.name}/${modelId2 || 'default'}`;
            change2 = await withActivity(postActivity2, `${pCfg2.name} · ${modelId2 || 'default'}`,
              () => generateDmcrChangeWithCustomClient(client2, modelId2, pending.contextualUserText, pending.dmcrContext, onChunk2, onToken2));
          } else {
            usedModelLabel2 = activeFamily2 || 'copilot';
            change2 = await withActivity(postActivity2, `Copilot · ${activeFamily2 || 'default model'}`,
              () => generateDmcrChangeWithCopilot(pending.contextualUserText, pending.dmcrContext, cts2.token, onChunk2, activeFamily2 || undefined, onToken2));
          }

          if (inputParams.action === 'metadata_confirmed' && inputParams.metadata) {
            change2.metaJson = JSON.stringify(inputParams.metadata, null, 2);
          }
          // A name hint the user typed wins over the name the AI proposed
          const hintName = (pending.changeNameHint ?? '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
          if (hintName) change2.changeName = change2.changeName.startsWith('R__') ? `R__${hintName.replace(/^r__/, '')}` : hintName;

          const dur2 = Date.now() - t0_2;
          const systemPrompt2 = getResolvedPrompt('DMCR_RULES');
          insertAudit({ conversation_id: pending.conversationId, stage: 'DMCR_AGENT_OUTPUT', model: usedModelLabel2, system_prompt: systemPrompt2, user_prompt: pending.fullUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: systemPrompt2.slice(0, 2000) }, { role: 'user', content: pending.fullUserText.slice(0, 2000) }], context: pending.dmcrContext.slice(0, 2000) }), response_payload: JSON.stringify({ raw: fullResponseText2.slice(0, 4000) }), headers: JSON.stringify({ vendor: activeCustomKey2 ?? 'copilot', family: activeFamily2 }), duration_ms: dur2 });
          // Persist full SQL for SQL_REFINE agent lookups
          saveConversationSql({
            conversation_id: pending.conversationId,
            change_name: change2.changeName,
            deploy_sql: change2.deploySql,
            verify_sql: change2.verifySql,
            revert_sql: change2.revertSql,
            meta_json: change2.metaJson ?? null,
          });
          const dmcrPayload2 = { type: "DmcrChange" as const, changeName: change2.changeName, deploySql: change2.deploySql, verifySql: change2.verifySql, revertSql: change2.revertSql, metaJson: change2.metaJson, selfCheck: change2.selfCheck };
          webview.postMessage({ type: "reply", msgId, text: JSON.stringify(dmcrPayload2) });
        } catch (err2: unknown) {
          const errMsg2 = err2 instanceof Error ? err2.message : String(err2);
          webview.postMessage({ type: "error", msgId, text: errMsg2 });
        }
        webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
        return true;
      }

      if (!userText.trim()) return true;

      // ── /help intercept ──
      if (/^\/help\b|^help$/i.test(userText.trim())) {
        webview.postMessage({ type: "reply", msgId, text: JSON.stringify({ type: "dmcrHelp" }) });
        webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
        return true;
      }

      // ── "Copy the products rows from test to prod": compared on both databases, not guessed by the AI ──
      if (!inputParams._dmcr_schema_picker && !inputParams.changeNameHint) {
        const { answerCopyRequest } = await import('./copy-rows-handlers.js');
        const copy = await answerCopyRequest(ctx, userText, text => webview.postMessage({ type: 'sseEvent', stage: 'VERBOSE', data: JSON.stringify({ verbose: { text: `${text}\u2026` } }) })).catch(() => null);
        if (copy) {
          webview.postMessage({ type: 'reply', msgId, text: JSON.stringify(copy) });
          webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
          return true;
        }
      }

      // ── Schema server picker response — user selected a server from the interactive card ──
      if (inputParams._dmcr_schema_picker) {
        const serverId: string = inputParams.serverId ?? '';
        const serverName: string = inputParams.serverName ?? userText;
        const servers = getConfiguredMcpServers() as McpServerConfig[];
        const chosen = servers.find(s => s.id === serverId);
        const secondConn = chosen ? await serverConnUrl(chosen) : null;
        const cts2sp = new vscode.CancellationTokenSource();
        ctx.disposables.push({ dispose: () => cts2sp.dispose() });
        const progress2sp = (text: string) =>
          webview.postMessage({ type: 'sseEvent', stage: 'VERBOSE', data: JSON.stringify({ verbose: { text } }) });
        const callLlmSp = async (systemPrompt: string, um: string, temp = 0.5) =>
          callActiveLlm(systemPrompt, um, temp, cts2sp.token, (m) => progress2sp(m), undefined, undefined, msgId ?? `conv_${Date.now()}`);
        if (!secondConn) {
          const reply = `I couldn't extract a connection URL for **${serverName}**. Please check its configuration in Settings → MCP Servers and ensure the connection string is in the args (e.g. \`--conn postgresql://...\`) or env (\`DATABASE_URL\`).`;
          webview.postMessage({ type: 'reply', msgId, text: JSON.stringify({ type: 'text', rawText: reply, agent: 'McpToolAgent' }) });
          webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
          return true;
        }
        try {
          progress2sp(`Running compare_schemas against ${serverName}…`);
          const { executeMcpToolCalls: execTools, buildMcpResultsPrompt: buildResults } = await import('../../../services/mcp/agent/mcp-agent.js');
          const toolResults = await execTools([{ tool: 'compare_schemas', args: { second_conn: secondConn } }], msgId);
          const resultsCtx = buildResults(toolResults);
          const toolsPrompt = await buildMcpToolsPrompt();
          const { getResolvedPrompt: gRP } = await import('../../../storage/prompt-library.js');
          const synthSysPrompt = gRP('MCP_TOOL_AGENT', { toolList: toolsPrompt }) + '\n\n' + resultsCtx;
          const synthUserMsg = `Using compare_schemas results above, provide a clear markdown summary of what has drifted between the configured database and ${serverName}.`;
          progress2sp('Synthesizing drift report…');
          const finalReply = await callLlmSp(synthSysPrompt, synthUserMsg, 0.3);
          webview.postMessage({ type: 'reply', msgId, text: JSON.stringify({ type: 'text', rawText: finalReply, agent: 'McpToolAgent' }) });
        } catch (spErr: unknown) {
          webview.postMessage({ type: 'error', msgId, text: `Schema comparison failed: ${spErr instanceof Error ? spErr.message : String(spErr)}` });
        }
        webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
        return true;
      }

      const changeNameHint: string = (payload?.inputParams?.changeNameHint ?? "").trim();
      // no schema context: changes are written without a schema (each environment's schema, from DMCR Config, is the session search_path)
      const schemaContext = '';
      const changeNameContext = changeNameHint
        ? `\n\nChange name hint: ${changeNameHint}\nUse "${changeNameHint}" (or a close variation) as the changeName for the DMCR change file.`
        : '';
      const fullUserText = schemaContext || changeNameContext
        ? `${userText}${schemaContext}${changeNameContext}`
        : userText;
      const ws2 = vscode.workspace.workspaceFolders?.[0];
      const cts2 = new vscode.CancellationTokenSource();
      ctx.disposables.push({ dispose: () => cts2.dispose() });
      const conversationId = payload?.conversationId ?? msgId ?? `conv_${Date.now()}`;
      const activeCustomKey2 = getActiveCustomProviderKey();
      const activeFamily2    = getActiveFamily();
      const progress2 = (text: string) =>
        webview.postMessage({ type: 'sseEvent', stage: 'VERBOSE', data: JSON.stringify({ verbose: { text } }) });

      // an AI request: a step in the progress card when one is listening (no-op otherwise)
      // (each AI request ends before its MCP tools run: one step spins at a time)
      const callLlm = async (systemPrompt: string, userMsg: string, temp = 0.5, purpose = 'answering'): Promise<string> =>
        callActiveLlm(systemPrompt, userMsg, temp, cts2.token, (m) => progress2(m), undefined, undefined, conversationId, purpose);

      // Every AI request and database lookup of this message is a step in the Assistant's progress card,
      // whatever the question turns out to be (routing, refining a change, a question, a new change)
      const { setActivitySink } = await import('../../../services/activity.js');
      const restoreActivity = setActivitySink(
        (event: unknown) => webview.postMessage({ type: 'genActivity', payload: { form: 'conversation', event } }),
        activeCustomKey2 ? (getAllCustomProviders().find(p => p.key === activeCustomKey2)?.name ?? 'AI') : (activeFamily2 || 'AI'));
      try {
      // ── Dialogue intent resolution ──
      type HistoryEntry = { role: string; content: string };
      const rawHistory: HistoryEntry[] = payload?.inputParams?.conversationHistory ?? [];
      let resolvedUserText = fullUserText;
      const t0Intent = Date.now();
      if (rawHistory.length > 0) {
        try {
          progress2(`${getAgentName('DIALOGUE_INTENT')} resolving context\u2026`);
          const historyText = rawHistory
            .map((h: HistoryEntry) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content.slice(0, 600)}`)
            .join('\n\n');
          const intentPrompt = getResolvedPrompt('DIALOGUE_INTENT', { conversationHistory: historyText });
          const intentUserMsg = getResolvedUserPrompt('DIALOGUE_INTENT', { conversationHistory: historyText, userMessage: fullUserText });
          const resolved = await callLlm(intentPrompt, intentUserMsg, 0.1, 'reading the conversation');
          if (resolved.trim()) resolvedUserText = resolved.trim();
          insertAudit({
            conversation_id: conversationId,
            stage: 'DIALOGUE_INTENT_OUTPUT',
            model: activeFamily2 || 'copilot',
            system_prompt: intentPrompt.slice(0, 500),
            user_prompt: fullUserText,
            request_payload: JSON.stringify({ messages: [{ role: 'system', content: intentPrompt.slice(0, 2000) }, { role: 'user', content: intentUserMsg.slice(0, 2000) }], temperature: 0.1 }),
            response_payload: JSON.stringify({ original: fullUserText, resolved: resolvedUserText }),
            duration_ms: Date.now() - t0Intent,
            meta: JSON.stringify({ userInput: userText }),
          });
        } catch { /* fall back to original text */ }
      }

      const historyCtx = rawHistory.length > 0
        ? 'Recent conversation (for context):\n' +
          rawHistory
            .map((h: HistoryEntry) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content.slice(0, 600)}`)
            .join('\n') +
          '\n\nCurrent request:\n'
        : '';

      // Build the shared var map for all agent user prompts
      const agentPoolText = buildAgentPoolPrompt(conversationId);
      const chatVars: Record<string, string> = {
        userMessage: resolvedUserText,
        conversationHistory: historyCtx,
        schemaContext: schemaContext,
        changeNameContext: changeNameContext,
        agentPool: agentPoolText,
      };

      try {
        const dmcrCtx2 = ws2 ? await loadDmcrContextText(ws2) : "No workspace folder open.";

        // ─── Step 1: MasterAgent classifies intent ───
        progress2(`${getAgentName('MASTER_AGENT')} is routing your request\u2026`);
        let agentType: "GREETING" | "GENERAL_FAQ" | "SQL_FAQ" | "MCP_TOOL" | "SQL_REFINE" | "WIKI" | "DMCR" = "DMCR";
        const t0Master = Date.now();
        let masterClassification = '';
        const masterPrompt = getResolvedPrompt('MASTER_AGENT');
        const masterUserMsg = getResolvedUserPrompt('MASTER_AGENT', chatVars);
        // No answer from the provider (down, timed out) is an error the chat shows; only an answer DMCR cannot
        // read falls back to DMCR generation. (A question became an unasked change request before.)
        masterClassification = await callLlm(masterPrompt, masterUserMsg, 0, 'routing your request');
        try {
          const jsonStart = masterClassification.indexOf('{');
          const jsonEnd   = masterClassification.lastIndexOf('}');
          if (jsonStart !== -1 && jsonEnd > jsonStart) {
            const parsed = JSON.parse(masterClassification.slice(jsonStart, jsonEnd + 1));
            const agent = parsed.agent === 'FAQ' ? 'GENERAL_FAQ' : parsed.agent;
            if (['GREETING', 'GENERAL_FAQ', 'SQL_FAQ', 'MCP_TOOL', 'SQL_REFINE', 'WIKI', 'DMCR'].includes(agent)) {
              agentType = agent;
            }
            const questionRe = /^(what|how|why|when|where|explain|tell|describe|is|are|can|does|do|who|which)\b/i;
            if (agentType === 'DMCR' && (parsed.confidence ?? 1) < 0.6 && questionRe.test(userText.trim())) {
              agentType = 'GENERAL_FAQ';
            }
            // If SQL_REFINE but no prior SQL exists in this conversation, fall back to DMCR
            if (agentType === 'SQL_REFINE') {
              const priorSql = getConversationSql(conversationId);
              if (!priorSql) agentType = 'DMCR';
            }
          }
        } catch { /* an answer that is not the expected JSON: default to DMCR */ }
        insertAudit({ conversation_id: conversationId, stage: 'MASTER_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: masterPrompt, user_prompt: resolvedUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: masterPrompt.slice(0, 2000) }, { role: 'user', content: resolvedUserText.slice(0, 2000) }], temperature: 0 }), response_payload: JSON.stringify({ classification: masterClassification, routed_to: agentType }), duration_ms: Date.now() - t0Master, meta: JSON.stringify({ userInput: userText, routedTo: agentType }) });

        // ─── Step 2: Route to correct agent ───
        if (agentType === 'GREETING') {
          progress2(`${getAgentName('GREETING_AGENT')} responding\u2026`);
          const t0g = Date.now();
          const greetingPrompt = getResolvedPrompt('GREETING_AGENT');
          const greetingUserMsg = getResolvedUserPrompt('GREETING_AGENT', chatVars);
          const reply = await callLlm(greetingPrompt, greetingUserMsg, 0.7);
          insertAudit({ conversation_id: conversationId, stage: 'GREETING_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: greetingPrompt, user_prompt: resolvedUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: greetingPrompt.slice(0, 2000) }, { role: 'user', content: resolvedUserText.slice(0, 2000) }], temperature: 0.7 }), response_payload: JSON.stringify({ text: reply }), duration_ms: Date.now() - t0g, meta: JSON.stringify({ userInput: userText }) });
          webview.postMessage({ type: "reply", msgId, text: JSON.stringify({ type: "text", rawText: reply, agent: 'Conversational', ms: Date.now() - t0Intent }) });

        } else if (agentType === 'GENERAL_FAQ') {
          progress2(`${getAgentName('GENERAL_FAQ_AGENT')} answering\u2026`);
          const t0f = Date.now();
          // what DMCR knows (changes, releases, what is applied where), so "is it on prod?" gets a real answer
          const { buildDmcrStateContext: dmcrStateF } = await import('../../../services/assistant/dmcr-state.js');
          const faqPrompt = getResolvedPrompt('GENERAL_FAQ_AGENT') + await dmcrStateF(conversationId) + REPLY_FORMAT;
          const faqUserMsg = getResolvedUserPrompt('GENERAL_FAQ_AGENT', chatVars);
          const reply = await callLlm(faqPrompt, faqUserMsg, 0.3);
          insertAudit({ conversation_id: conversationId, stage: 'GENERAL_FAQ_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: faqPrompt, user_prompt: resolvedUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: faqPrompt.slice(0, 2000) }, { role: 'user', content: faqUserMsg.slice(0, 2000) }], temperature: 0.3 }), response_payload: JSON.stringify({ text: reply }), duration_ms: Date.now() - t0f, meta: JSON.stringify({ userInput: userText }) });
          webview.postMessage({ type: "reply", msgId, text: JSON.stringify({ type: "text", rawText: reply, agent: 'GeneralFaqAgent', ms: Date.now() - t0Intent }) });

        } else if (agentType === 'SQL_FAQ') {
          progress2(`${getAgentName('SQL_FAQ_AGENT')} answering\u2026`);
          const t0sf = Date.now();
          // The live database tools (the MCP servers DMCR keeps for test / prod, plus any you added),
          // limited to the one database the question is about
          const { scope, section: envSection, envs: envsSf } = await questionEnvironments(resolvedUserText);
          const sqlFaqTools = await buildMcpToolsPrompt(scope);
          const sqlFaqPrompt = getResolvedPrompt('SQL_FAQ_AGENT', { ...chatVars, toolList: sqlFaqTools }) + envSection;
          const sqlFaqUserMsg = getResolvedUserPrompt('SQL_FAQ_AGENT', chatVars);
          // the tool calls and the AI requests show as steps in the Assistant's progress card
          const { withActivity: withActivitySf } = await import('../../../services/activity.js');
          const postActivitySf = (event: unknown) => webview.postMessage({ type: 'genActivity', payload: { form: 'conversation', event } });
          let reply = await withActivitySf(postActivitySf, activeFamily2 || 'AI', async () => {
            // one step at a time: the AI asks for tools, they run (read-only), the AI goes on with their
            // results; a few rounds at most, since a first look often leads to a second (schemas \u2192 DDL)
            const { callActiveLlmOnce } = await import('../../../services/llm/core/llm-client.js');
            // what DMCR knows (changes, releases, what is applied where): read first, a step of its own each
            const { buildDmcrStateContext } = await import('../../../services/assistant/dmcr-state.js');
            // and what the question names, as it is in the database now: the AI does not have to think of looking
            const { questionSchemaContext, askWithin } = await import('../../../forms/llm/generation/generator.js');
            const state = sqlFaqPrompt + await buildDmcrStateContext(conversationId);
            const systemFor = (c: { text: string }) => state + (c.text && c.text + READ_FOR_YOU) + REPLY_FORMAT;
            const { answer: first, ctx: defs } = await askWithin(await questionSchemaContext(resolvedUserText, envsSf),
              c => callActiveLlmOnce(systemFor(c), sqlFaqUserMsg, 0.3, cts2.token, 'answering'));
            const answer = sqlFaqTools ? await answerWithTools(first, { system: systemFor(defs), question: resolvedUserText, conversationId, scope, token: cts2.token, progress: progress2 }) : first;
            return answer.includes('"agentPoolCall"') ? answer : withNotSentNote(answer, defs, first);
          });
          insertAudit({ conversation_id: conversationId, stage: 'SQL_FAQ_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: sqlFaqPrompt, user_prompt: resolvedUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: sqlFaqPrompt.slice(0, 2000) }, { role: 'user', content: sqlFaqUserMsg.slice(0, 2000) }], temperature: 0.3 }), response_payload: JSON.stringify({ text: reply }), duration_ms: Date.now() - t0sf, meta: JSON.stringify({ userInput: userText }) });

          // Check if the agent wants to delegate to another agent via agentPoolCall
          if (reply.includes('"agentPoolCall"')) {
            try {
              const jsonStart = reply.indexOf('{');
              const jsonEnd = reply.lastIndexOf('}');
              if (jsonStart !== -1 && jsonEnd > jsonStart) {
                const parsed = JSON.parse(reply.slice(jsonStart, jsonEnd + 1));
                if (parsed.agentPoolCall?.agent) {
                  progress2(`Delegating to ${parsed.agentPoolCall.agent}\u2026`);
                  const poolResult = await executeAgentPoolCall(
                    parsed.agentPoolCall.agent,
                    { ...parsed.agentPoolCall.params, userMessage: resolvedUserText },
                    conversationId,
                    { extensionPath: ctx.extensionPath },
                  );
                  if (poolResult.success) {
                    // The delegated agent returned a DmcrChange JSON — forward it
                    const delegateReply = poolResult.result;
                    try {
                      const delegateJson = JSON.parse(delegateReply.slice(delegateReply.indexOf('{'), delegateReply.lastIndexOf('}') + 1));
                      if (delegateJson.deploySql) {
                        saveConversationSql({ conversation_id: conversationId, change_name: delegateJson.changeName, deploy_sql: delegateJson.deploySql, verify_sql: delegateJson.verifySql || '', revert_sql: delegateJson.revertSql || '', meta_json: delegateJson.metaJson || null });
                        const dmcrPayload = { type: "DmcrChange" as const, changeName: delegateJson.changeName, deploySql: delegateJson.deploySql, verifySql: delegateJson.verifySql || '', revertSql: delegateJson.revertSql || '', metaJson: delegateJson.metaJson ?? undefined };
                        webview.postMessage({ type: "reply", msgId, text: JSON.stringify(dmcrPayload) });
                        webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
                        return true;
                      }
                    } catch { /* not a DmcrChange JSON, send as text */ }
                    reply = delegateReply;
                  }
                }
              }
            } catch { /* agentPoolCall parse failed, send original reply */ }
          }
          webview.postMessage({ type: "reply", msgId, text: JSON.stringify({ type: "text", rawText: reply, agent: 'SqlFaqAgent', ms: Date.now() - t0Intent }) });

        } else if (agentType === 'WIKI') {
          progress2(`${getAgentName('WIKI_AGENT')} is searching documentation\u2026`);
          const t0w = Date.now();
          const wikiContext  = searchWiki(resolvedUserText, ctx.extensionPath, 4);
          const wikiPrompt   = getResolvedPrompt('WIKI_AGENT', { context: wikiContext }) + REPLY_FORMAT;
          const wikiUserMsg  = getResolvedUserPrompt('WIKI_AGENT', chatVars);
          const reply = await callLlm(wikiPrompt, wikiUserMsg, 0.3, 'answering from the DMCR docs');
          insertAudit({ conversation_id: conversationId, stage: 'WIKI_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: wikiPrompt, user_prompt: resolvedUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: wikiPrompt.slice(0, 2000) }, { role: 'user', content: wikiUserMsg.slice(0, 2000) }], temperature: 0.3 }), response_payload: JSON.stringify({ text: reply }), duration_ms: Date.now() - t0w, meta: JSON.stringify({ userInput: userText }) });
          webview.postMessage({ type: "reply", msgId, text: JSON.stringify({ type: "text", rawText: reply, agent: 'WikiAgent', ms: Date.now() - t0Intent }) });

        } else if (agentType === 'SQL_REFINE') {
          // ─── SQL Refine Agent — modify previously generated SQL ───
          progress2(`${getAgentName('SQL_REFINE_AGENT')} refining your change\u2026`);
          const t0r = Date.now();
          const priorSql = getConversationSql(conversationId)!;
          const refineVars: Record<string, string> = {
            previousChangeName: priorSql.change_name,
            previousDeploySql:  priorSql.deploy_sql,
            previousVerifySql:  priorSql.verify_sql,
            previousRevertSql:  priorSql.revert_sql,
            previousMetaJson:   priorSql.meta_json || '{}',
            userMessage:        resolvedUserText,
          };
          const refinePrompt   = getResolvedPrompt('SQL_REFINE_AGENT', refineVars);
          const refineUserMsg  = getResolvedUserPrompt('SQL_REFINE_AGENT', refineVars);
          // the tables and functions of the change, and any the request adds, as they are now
          const { liveSchemaContextFor, askWithin } = await import('../../../forms/llm/generation/generator.js');
          const { answer: refineReply } = await askWithin(await liveSchemaContextFor(`${resolvedUserText}\n\n${priorSql.deploy_sql}`),
            c => callLlm(refinePrompt + c.text, refineUserMsg, 0.2, 'refining your change'));

          // Parse the JSON response from the refine agent
          let refinedChange: { changeName: string; deploySql: string; verifySql: string; revertSql: string; metaJson?: string } | null = null;
          try {
            const jsonStart = refineReply.indexOf('{');
            const jsonEnd   = refineReply.lastIndexOf('}');
            if (jsonStart !== -1 && jsonEnd > jsonStart) {
              refinedChange = JSON.parse(refineReply.slice(jsonStart, jsonEnd + 1));
            }
          } catch { /* parse failure handled below */ }

          if (refinedChange && refinedChange.deploySql) {
            // Merge meta: use refined metaJson if provided, otherwise carry forward prior
            const finalMetaJson = refinedChange.metaJson || priorSql.meta_json || null;
            // Persist the refined SQL for subsequent refine calls
            saveConversationSql({
              conversation_id: conversationId,
              change_name: refinedChange.changeName || priorSql.change_name,
              deploy_sql: refinedChange.deploySql,
              verify_sql: refinedChange.verifySql || '',
              revert_sql: refinedChange.revertSql || '',
              meta_json: finalMetaJson,
            });
            insertAudit({ conversation_id: conversationId, stage: 'SQL_REFINE_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: refinePrompt.slice(0, 500), user_prompt: resolvedUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: refinePrompt.slice(0, 2000) }, { role: 'user', content: refineUserMsg.slice(0, 2000) }], temperature: 0.2 }), response_payload: JSON.stringify({ raw: refineReply.slice(0, 4000) }), duration_ms: Date.now() - t0r, meta: JSON.stringify({ userInput: userText, priorChangeName: priorSql.change_name }) });
            const dmcrPayload = { type: "DmcrChange" as const, changeName: refinedChange.changeName || priorSql.change_name, deploySql: refinedChange.deploySql, verifySql: refinedChange.verifySql || '', revertSql: refinedChange.revertSql || '', metaJson: finalMetaJson ?? undefined };
            webview.postMessage({ type: "reply", msgId, text: JSON.stringify(dmcrPayload) });
          } else {
            // Refine failed to return valid JSON — send as text
            insertAudit({ conversation_id: conversationId, stage: 'SQL_REFINE_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: refinePrompt.slice(0, 500), user_prompt: resolvedUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: refinePrompt.slice(0, 2000) }, { role: 'user', content: refineUserMsg.slice(0, 2000) }], temperature: 0.2 }), response_payload: JSON.stringify({ text: refineReply }), duration_ms: Date.now() - t0r, error: 'Failed to parse refined SQL JSON', meta: JSON.stringify({ userInput: userText }) });
            webview.postMessage({ type: "reply", msgId, text: JSON.stringify({ type: "text", rawText: refineReply, agent: 'SqlRefineAgent', ms: Date.now() - t0Intent }) });
          }

        } else if (agentType === 'MCP_TOOL') {
          // ─── MCP Tool Agent — discover tools, call them, synthesize answer ───
          progress2(`${getAgentName('MCP_TOOL_AGENT')} discovering tools…`);
          const t0mcp = Date.now();

          // Configured connections for second_conn — as references only. The model never sees
          // the URL (which usually contains a password); DMCR substitutes it when calling the tool.
          const configuredServers = getConfiguredMcpServers() as McpServerConfig[];
          const connLines: string[] = [];
          for (const srv of configuredServers) {
            if (hasServerConn(srv)) connLines.push(`  ${srv.name}: ${connRef(srv.id)}`);
          }
          const configuredConnsSection = connLines.length > 0
            ? `\n\n━━━ CONFIGURED CONNECTIONS (use for second_conn) ━━━\nPass the reference exactly as shown (e.g. "second_conn": "${connRef(configuredServers[0]?.id ?? 'server-id')}"); DMCR replaces it with the real connection.\n${connLines.join('\n')}`
            : '';

          const toolsPrompt = await buildMcpToolsPrompt();
          // what DMCR knows (changes, releases, what is applied where), next to the live tools
          const { buildDmcrStateContext: dmcrStateM } = await import('../../../services/assistant/dmcr-state.js');
          // the reply format applies when it answers (a tool request stays the plain JSON the tools need)
          // each environment's schema: a table named without one is looked up at once
          const { section: envSectionM, envs: envsM } = await questionEnvironments(resolvedUserText, { all: true });
          const { questionSchemaContext, askWithin } = await import('../../../forms/llm/generation/generator.js');
          const mcpBase = getResolvedPrompt('MCP_TOOL_AGENT', { toolList: toolsPrompt }) + configuredConnsSection + envSectionM + await dmcrStateM(conversationId);
          const mcpPromptFor = (c: { text: string }) => mcpBase + (c.text && c.text + READ_FOR_YOU)
            + '\n\nWhen you answer instead of requesting tools, use this format:' + REPLY_FORMAT;
          const mcpToolAgentUserMsg = getResolvedUserPrompt('MCP_TOOL_AGENT', chatVars);

          // DMCR runs the tools itself (callActiveLlm would allow one lookup only, then answer "couldn't retrieve")
          const { callActiveLlmOnce: askOnce } = await import('../../../services/llm/core/llm-client.js');
          const { answer: firstReply, ctx: defsM } = await askWithin(await questionSchemaContext(resolvedUserText, envsM),
            c => askOnce(mcpPromptFor(c), mcpToolAgentUserMsg, 0.1, cts2.token, 'choosing the tools'));
          const mcpToolAgentPrompt = mcpPromptFor(defsM);

          // Check for SchemaServerPicker — agent signals it needs user to pick a server
          let schemaPickerPayload: { type: string; question: string; servers: { id: string; name: string; connAvailable: boolean }[] } | null = null;
          try {
            const jsonStart = firstReply.indexOf('{');
            const jsonEnd   = firstReply.lastIndexOf('}');
            if (jsonStart !== -1 && jsonEnd > jsonStart) {
              const parsed = JSON.parse(firstReply.slice(jsonStart, jsonEnd + 1));
              if (parsed.type === 'SchemaServerPicker') {
                // Populate servers from config — agent leaves them empty
                schemaPickerPayload = {
                  type: 'SchemaServerPicker',
                  question: parsed.question ?? 'Which database would you like to compare against?',
                  servers: configuredServers.map(s => ({
                    id: s.id,
                    name: s.name,
                    connAvailable: hasServerConn(s),
                  })),
                };
              }
            }
          } catch { /* not a picker */ }

          if (schemaPickerPayload) {
            // Return interactive picker — no LLM synthesis needed
            insertAudit({ conversation_id: conversationId, stage: 'MCP_TOOL_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: mcpToolAgentPrompt.slice(0, 500), user_prompt: resolvedUserText, request_payload: JSON.stringify({ type: 'SchemaServerPicker' }), response_payload: JSON.stringify(schemaPickerPayload), duration_ms: Date.now() - t0mcp, meta: JSON.stringify({ userInput: userText, interactivePicker: true }) });
            webview.postMessage({ type: 'reply', msgId, text: JSON.stringify(schemaPickerPayload) });
          } else {
            const finalReply = withNotSentNote(toolsPrompt
              ? await answerWithTools(firstReply, { system: mcpToolAgentPrompt, question: resolvedUserText, conversationId, token: cts2.token, progress: progress2 })
              : firstReply, defsM, firstReply);
            insertAudit({ conversation_id: conversationId, stage: 'MCP_TOOL_AGENT_OUTPUT', model: activeFamily2 || 'copilot', system_prompt: mcpToolAgentPrompt.slice(0, 500), user_prompt: resolvedUserText, request_payload: JSON.stringify({ messages: [{ role: 'system', content: mcpToolAgentPrompt.slice(0, 2000) }, { role: 'user', content: mcpToolAgentUserMsg.slice(0, 2000) }], temperature: 0.1 }), response_payload: JSON.stringify({ text: finalReply.slice(0, 4000) }), duration_ms: Date.now() - t0mcp, meta: JSON.stringify({ userInput: userText, toolCallsExecuted: toolCallsIn(firstReply).map(t => t.tool) }) });
            webview.postMessage({ type: 'reply', msgId, text: JSON.stringify({ type: 'text', rawText: finalReply, agent: 'McpToolAgent', ms: Date.now() - t0Intent }) });
          }

        } else {
          // ─── DMCR Agent — ask for metadata FIRST, then generate ───
          progress2(`${getAgentName('DMCR_RULES')} preparing metadata\u2026`);

          const metaTags: string[] = [];
          // Guess from the user's words only, not the schema / name-hint context appended above
          // ("...unqualified table/function/sequence names" would tag every request 'function').
          const reqText = resolvedUserText.replace(schemaContext, '').replace(changeNameContext, '').trim();
          const upperReq = reqText.toUpperCase();
          if (/\bCREATE\s+TABLE\b/.test(upperReq)) metaTags.push('ddl', 'create-table');
          else if (/\bALTER\s+TABLE\b/.test(upperReq)) metaTags.push('ddl', 'alter-table');
          if (/\bADD\s+COLUMN\b/.test(upperReq) || /\bADD\b/.test(upperReq)) metaTags.push('schema');
          if (/\bINSERT\b/.test(upperReq)) metaTags.push('data-migration');
          if (/\bGRANT\b/.test(upperReq)) metaTags.push('permissions');
          if (/\bDROP\b/.test(upperReq)) metaTags.push('destructive');
          if (/\bINDEX\b/.test(upperReq)) metaTags.push('index');
          if (/\bFUNCTION\b/.test(upperReq)) metaTags.push('function');
          if (/\bVIEW\b/.test(upperReq)) metaTags.push('view');
          const uniqueTags = [...new Set(metaTags)];

          const metaAuthor = process.env.USER || process.env.USERNAME || '';

          const existingChanges: string[] = [];
          if (ws2) {
            const { resolveChangesDir } = await import('../../../storage/changes-dir.js');
            try {
              const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(resolveChangesDir()));
              for (const [name, kind] of entries) {
                if (kind === vscode.FileType.Directory && /^\d+_/.test(name)) existingChanges.push(name);
              }
              existingChanges.sort(compareChangeIds);
            } catch { /* no changes dir yet */ }
          }

          // Requires: only what the request points at. Guessing "the latest changes" would tie
          // unrelated work together (project B's change requiring project A's blocks deploying B alone).
          const suggestedRequires = existingChanges.filter(id => reqText.includes(id));
          const tableNames = new Set((reqText.toLowerCase().match(/\b[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?\b/g) ?? [])
            .filter(w => w.includes('_') || w.includes('.'))
            .map(w => w.split('.').pop()!));
          if (ws2 && tableNames.size) {
            const { resolveChangesDir } = await import('../../../storage/changes-dir.js');
            for (const id of existingChanges) {
              if (suggestedRequires.includes(id)) continue;
              try {
                const sql = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(resolveChangesDir(), id, 'deploy.sql')))).toString('utf8');
                // the schema may be the ${schema} placeholder
                const created = [...sql.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"?[a-z_][a-z0-9_]*"?|\$\{[a-z_][a-z0-9_]*\})\.)?"?([a-z_][a-z0-9_]*)"?/gi)].map(m => m[1].toLowerCase());
                if (created.some(t => tableNames.has(t))) suggestedRequires.push(id);
              } catch { /* no deploy.sql */ }
            }
            suggestedRequires.sort(compareChangeIds);
          }
          const firstSentence = reqText.split(/(?<=[.!?])\s/)[0];
          const suggestedDescription = firstSentence.length <= 200 ? firstSentence : firstSentence.slice(0, 200).replace(/\s+\S*$/, '') + '…';

          const pendingId = `${conversationId}:${msgId ?? Date.now()}`;
          const metaFormPayload = {
            type: "DmcrMetadataForm" as const,
            pendingId,
            changeName: '(will be generated)',
            suggestedTags: uniqueTags,
            suggestedRequires,
            suggestedAuthor: metaAuthor,
            suggestedDescription,
            existingChanges,
          };

          ctx.state.pendingGenerations[pendingId] = {
            msgId: msgId!,
            contextualUserText: historyCtx + resolvedUserText,
            dmcrContext: dmcrCtx2,
            conversationId,
            fullUserText,
            changeNameHint,
          };
          storePending(pendingId, ctx.state.pendingGenerations[pendingId]);

          webview.postMessage({ type: "reply", msgId, text: JSON.stringify(metaFormPayload) });
        }

        webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
      } catch (err2: unknown) {
        const errMsg2 = err2 instanceof Error ? err2.message : String(err2);
        webview.postMessage({ type: "error", msgId, text: errMsg2 });
        webview.postMessage({ type: 'sseEvent', stage: 'ENGINE_RETURN', data: '{}' });
      }
      } finally { restoreActivity(); }
      return true;
    }

    default:
      return false;
  }
}
