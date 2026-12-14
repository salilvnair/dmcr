/**
 * Form-related message handlers: openForm, submit, cancel, browseFolder, saveChange, lint.
 */
import * as vscode from "vscode";
import { setSelfCheckContext } from "../../../forms/llm/generation/self-check";
import * as path from "path";
import { openAddColumnsForm, buildAddColumnsNormalizedRequest } from "../../../forms/core/panels/add-columns-form";
import { openInsertRowsForm, buildInsertRowsNormalizedRequest } from "../../../forms/core/panels/insert-rows-form";
import { openFreeformSqlForm, buildFreeformNormalizedRequest } from "../../../forms/core/panels/freeform-sql-form";
import { buildSchemaDiffNormalizedRequest } from "../../../forms/core/panels/schema-diff-form";
import { lintPostgresSql } from "../../../forms/utils/sql-utils";
import {
  generateDmcrChangeWithCopilot,
  generateDmcrChangeWithCustomClient,
  loadDmcrContextText,
  type DmcrGeneratedChange,
} from "../../../forms/llm/generation/generator";
import { hasDangerPatterns } from "../../../forms/llm/prompts/prompt-template";
import { getAgentName, getResolvedPrompt } from "../../../storage/prompt-library";
import {
  getActiveFamily,
  getActiveCustomProviderKey,
} from "../../../services/llm/core/llm-settings";
import {
  getAllCustomProviders,
  createCustomProviderClient,
} from "../../../services/llm/core/custom-providers";
import { insertAudit } from "../../../storage/db";
import type { HandlerContext, Message } from "./types";
import { computeNextChangeId, writeFileToDisk, saveChangeToDisk, gitAutoCommitIfEnabled } from "./types";

/** A change naming one environment's schema or role is not saved: prod runs the same files as test. */
async function assertNoEnvNames(change: DmcrGeneratedChange): Promise<void> {
  const { envPortableNames } = await import('../../../services/schema/env-schema.js');
  const { envNameProblems } = await import('../../../services/schema/placeholders.js');
  const names = envPortableNames();
  const found = (['deploySql', 'verifySql', 'revertSql'] as const)
    .flatMap(k => envNameProblems(change[k] ?? '', names).map(p => `${k.replace('Sql', '.sql')} ${p}`));
  if (found.length) throw new Error(`This SQL is tied to one environment: ${[...new Set(found)].join('; ')}.`);
}

export async function handleFormMessage(ctx: HandlerContext, msg: Message): Promise<boolean> {
  setSelfCheckContext(ctx.extensionPath, ctx.extensionContext);
  const { webview } = ctx;

  switch (msg.type) {

    /* ── Home: open a form ── */
    case "openForm": {
      const formName: string = msg.payload?.form ?? "";
      type FormResult = { normalizedRequest: string; panel: vscode.WebviewPanel };
      let formResult: FormResult | null = null;

      try {
        if (formName === "ddl") {
          formResult = await openAddColumnsForm({
            extensionUri: ctx.extensionUri,
            title: "DMCR: Schema Builder (PostgreSQL)",
          });
        } else if (formName === "insert") {
          formResult = await openInsertRowsForm({
            extensionUri: ctx.extensionUri,
            title: "DMCR: Insert Rows (PostgreSQL)",
          });
        } else if (formName === "freeform") {
          formResult = await openFreeformSqlForm({
            extensionUri: ctx.extensionUri,
            title: "DMCR: Freeform SQL",
          });
        }

        if (!formResult) {
          webview.postMessage({ type: "formCancelled", payload: { form: formName } });
          return true;
        }

        const { normalizedRequest, panel: formPanel } = formResult;

        const formDisposables: vscode.Disposable[] = [];
        let savedOk = false;
        formDisposables.push(formPanel.onDidDispose(() => {
          for (const d of formDisposables) d.dispose();
          if (!savedOk) webview.postMessage({ type: "formCancelled", payload: { form: formName } });
        }));

         
        formDisposables.push(formPanel.webview.onDidReceiveMessage(async (m: any) => {
          if (m.type === "saveChange") {
            try {
              const change = m.payload as DmcrGeneratedChange & { location?: string };
              const { nextId, folderRel, isDanger } = await saveChangeToDisk(change);
              savedOk = true;
              formPanel.webview.postMessage({ type: "saved", payload: { folderId: nextId, folderRel } });
              webview.postMessage({ type: "generationDone", payload: { folderId: nextId, folderRel, isDanger } });
              // Auto-commit if enabled
              gitAutoCommitIfEnabled(folderRel, change.deploySql, nextId).then(r => {
                if (r?.ok && r.committed) {
                  webview.postMessage({ type: 'gitCommitDone', payload: { folderRel, commitHash: r.commitHash, commitMessage: r.commitMessage } });
                } else if (r && !r.ok) {
                  webview.postMessage({ type: 'gitCommitError', payload: { folderRel, error: r.error } });
                }
              }).catch(() => {});
            } catch (saveErr: unknown) {
              const saveErrMsg = saveErr instanceof Error ? saveErr.message : String(saveErr);
              formPanel.webview.postMessage({ type: "saveError", payload: { msg: saveErrMsg } });
            }
          } else if (m.type === "revealFolder") {
            const ws3 = vscode.workspace.workspaceFolders?.[0];
            if (ws3) {
              const folderUri3 = vscode.Uri.file(path.join(ws3.uri.fsPath, m.payload.folderRel));
              vscode.commands.executeCommand("revealInExplorer", folderUri3);
            }
          } else if (m.type === "browseFolder") {
            const picked = await vscode.window.showOpenDialog({
              canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
              openLabel: 'Select save folder',
            });
            if (picked?.[0]) {
              const relPath = vscode.workspace.asRelativePath(picked[0]);
              formPanel.webview.postMessage({ type: 'folderPicked', path: relPath });
            }
          } else if (m.type === "cancel") {
            formPanel.dispose();
          }
        }));

        webview.postMessage({ type: "generating", payload: { form: formName } });

        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws) throw new Error("No workspace folder open. Open a workspace first.");

        const cts = new vscode.CancellationTokenSource();
        formDisposables.push({ dispose: () => cts.dispose() });

        const postProgress = (text: string) =>
          formPanel.webview.postMessage({ type: 'progressUpdate', payload: { text } });
        const postChunk = (chunk: string) =>
          formPanel.webview.postMessage({ type: 'streamChunk', payload: { text: chunk } });
        postProgress('Loading DMCR context…');
        const dmcrContext = await loadDmcrContextText(ws);
        postProgress('Agent is preparing DMCR change…');
        const change = await generateDmcrChangeWithCopilot(normalizedRequest, dmcrContext, cts.token, postChunk);
        postProgress('Generating your DMCR change…');
        formPanel.webview.postMessage({ type: "generationDone", payload: change });

      } catch (err: unknown) {
        const errMsg   = err instanceof Error ? err.message : String(err);
        const errStack = err instanceof Error ? (err.stack ?? errMsg) : errMsg;
         
        const errCode  = (err as any)?.statusCode ?? (err as any)?.code ?? undefined;
        const errPayload = { message: errMsg, stack: errStack, code: errCode, timestamp: new Date().toISOString(), source: 'submit/inline' };
        if (formResult?.panel) {
          formResult.panel.webview.postMessage({ type: "generationError", payload: errPayload });
        }
        webview.postMessage({ type: "generationError", payload: errPayload });
      }
      return true;
    }

    /* ── Inline iframe forms: form submitted ── */
    case "submit": {
      // The page sends its own form id; activeFormType is only a fallback (it is cleared by
      // save/cancel and never set when a tab is restored or opened by shortcut).
      const form = ((msg.payload as { form?: string })?.form) || ctx.state.activeFormType;
      if (!form) {
        webview.postMessage({ type: 'generationError', payload: { message: 'Could not tell which form was submitted. Reopen the form tab and try again.', timestamp: new Date().toISOString(), source: 'submit' } });
        return true;
      }
      ctx.state.activeFormType = form;
      const t0Form = Date.now();
      try {
         
        const payload = msg.payload as any;
        // pasted CREATE FUNCTION / PROCEDURE / VIEW of one that exists is an update: deploy.sql says CREATE OR REPLACE
        if (form === 'freeform' && payload.sql && !payload.isRepeatable) {
          const { existingAsReplace } = await import('../../../forms/llm/generation/generator.js');
          payload.sql = await existingAsReplace(String(payload.sql));
        }
        let normalized = '';
        if (form === 'ddl') normalized = buildAddColumnsNormalizedRequest(payload);
        else if (form === 'insert') normalized = buildInsertRowsNormalizedRequest(payload);
        else if (form === 'freeform') normalized = buildFreeformNormalizedRequest(payload);
        else if (form === 'schema_diff') normalized = buildSchemaDiffNormalizedRequest(payload);
        if (!normalized) return true;
        // Freeform → "Repeatable migration R__": an R__ folder the runner re-applies whenever
        // deploy.sql changes, recording it in dmcr.repeatable_log (not dmcr.change_log)
        const repeatable = form === 'freeform' && !!payload.isRepeatable;
        if (repeatable) {
          normalized += [
            '',
            'This is a REPEATABLE migration (an R__ folder, re-applied every time deploy.sql changes):',
            '- deploy.sql must be safe to run again and again (CREATE OR REPLACE, IF NOT EXISTS, guarded GRANTs).',
            "- verify.sql must gate on dmcr.repeatable_log (SELECT 1 FROM dmcr.repeatable_log WHERE change_id = '__DMCR_CHANGE_ID__') instead of dmcr.change_log, and check only the applied state (no reverted-state block).",
            '- revert.sql removes the objects deploy.sql creates (it is run by hand; DMCR does not revert repeatables).',
          ].join('\n');
        }

        webview.postMessage({ type: 'showProgress', payload: { form, message: `${getAgentName(form === 'ddl' ? 'ADD_COLUMNS' : form === 'insert' ? 'INSERT_ROWS' : 'FREEFORM_SQL')} is thinking\u2026` } });
        webview.postMessage({ type: 'generating', payload: { form } });

        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws) throw new Error('No workspace folder open. Open a workspace first.');
        const cts = new vscode.CancellationTokenSource();
        ctx.disposables.push({ dispose: () => cts.dispose() });

        const agentLabel = getAgentName(form === 'ddl' ? 'ADD_COLUMNS' : form === 'insert' ? 'INSERT_ROWS' : 'FREEFORM_SQL');
        const postProgress = (text: string) => webview.postMessage({ type: 'progressUpdate', payload: { form, text } });
        const postChunk = (chunk: string) => webview.postMessage({ type: 'streamChunk', payload: { form, text: chunk } });
        postProgress(`${agentLabel} is loading DMCR context\u2026`);
        const dmcrContext = await loadDmcrContextText(ws);
        postProgress(`${agentLabel} is preparing DMCR change\u2026`);

        // Freeform replacing one routine with its Previous version given: the revert is that previous definition, word for word
        const { exactRoutineRevert } = await import('../../../forms/utils/sql-utils.js');
        const exactRevert = form === 'freeform' && payload.includePrevious && !repeatable
          ? exactRoutineRevert(String(payload.sql ?? ''), String(payload.previousSql ?? '')) ?? undefined : undefined;
        // where Previous version came from: filled by DMCR (repository / live database) or typed by the user
        const { onlyReplacesObjects } = await import('../../../forms/llm/generation/previous-definition.js');
        const exactDeploy = form === 'freeform' && onlyReplacesObjects(String(payload.sql ?? '')) ? String(payload.sql).trim().replace(/;?\s*$/, ';') + '\n' : undefined;
        const exactRevertFrom = exactRevert ? (payload.previousSource ? `Previous version, filled from ${payload.previousSource}` : 'Previous version') : undefined;
        const activeCustomKeyF = getActiveCustomProviderKey();
        const activeFamilyF    = getActiveFamily();
        let change: DmcrGeneratedChange;
        let usedModelF = 'copilot';

        // each step (MCP tool calls, AI requests, the definition lookup, the self-check) goes to the progress screen
        const { withActivity } = await import('../../../services/activity.js');
        const postActivity = (event: unknown) => webview.postMessage({ type: 'genActivity', payload: { form, event } });
        if (activeCustomKeyF) {
          const allProvidersF = getAllCustomProviders();
          const pCfgF = allProvidersF.find(p => p.key === activeCustomKeyF);
          if (!pCfgF) throw new Error(`Custom provider '${activeCustomKeyF}' not found.`);
          const clientF = await createCustomProviderClient(activeCustomKeyF);
          const modelIdF = pCfgF.activeModel ?? '';
          usedModelF = `${pCfgF.name}/${modelIdF || 'default'}`;
          change = await withActivity(postActivity, `${pCfgF.name} · ${modelIdF || 'default'}`,
            () => generateDmcrChangeWithCustomClient(clientF, modelIdF, normalized, dmcrContext, postChunk, () => {}, { exactRevert, exactRevertFrom, exactDeploy }));
        } else {
          usedModelF = activeFamilyF || 'copilot';
          change = await withActivity(postActivity, `Copilot · ${activeFamilyF || 'default model'}`,
            () => generateDmcrChangeWithCopilot(normalized, dmcrContext, cts.token, postChunk, activeFamilyF || undefined, undefined, { exactRevert, exactRevertFrom, exactDeploy }));
        }

        if (repeatable && !/^R__/.test(change.changeName)) {
          change.changeName = 'R__' + change.changeName.replace(/^r_+/i, '');   // the AI sometimes starts it with r_ (one underscore)
        }

        // Merge user-provided metadata into metaJson
        const metaTags = (payload.metaTags ?? '').trim();
        const metaRequires = (payload.metaRequires ?? '').trim();
        const metaAuthor = (payload.metaAuthor ?? '').trim();
        const metaTicket = (payload.metaTicket ?? '').trim();
        if (metaTags || metaRequires || metaAuthor || metaTicket) {
          let meta: Record<string, unknown> = {};
          if (change.metaJson) { try { meta = JSON.parse(change.metaJson); } catch {} }
          if (metaTags) meta.tags = metaTags.split(/,\s*/).filter(Boolean);
          if (metaRequires) meta.requires = metaRequires.split(/,\s*/).filter(Boolean);
          if (metaAuthor) meta.author = metaAuthor;
          if (metaTicket) meta.ticket = metaTicket;   // recorded in dmcr.change_log.ticket_id at deploy
          change.metaJson = JSON.stringify(meta, null, 2);
        }

        const formStage = form === 'ddl' ? 'DDL_AGENT_OUTPUT' : form === 'insert' ? 'DML_AGENT_OUTPUT' : form === 'schema_diff' ? 'SCHEMA_DIFF_AGENT_OUTPUT' : 'SQL_AGENT_OUTPUT';
        const formSystemPrompt = getResolvedPrompt(form === 'ddl' ? 'ADD_COLUMNS' : form === 'insert' ? 'INSERT_ROWS' : 'FREEFORM_SQL');
        insertAudit({ conversation_id: `form-${form}`, stage: formStage, model: usedModelF, system_prompt: formSystemPrompt.slice(0, 2000), user_prompt: normalized.slice(0, 2000), request_payload: JSON.stringify({ messages: [{ role: 'system', content: formSystemPrompt.slice(0, 2000) }, { role: 'user', content: normalized.slice(0, 2000) }] }), response_payload: JSON.stringify({ changeName: change.changeName }), duration_ms: Date.now() - t0Form });
        webview.postMessage({ type: 'generationDone', payload: { ...change, form } });
      } catch (err: unknown) {
        const errMsg   = err instanceof Error ? err.message : String(err);
        const errStack = err instanceof Error ? (err.stack ?? errMsg) : errMsg;
         
        const errCode  = (err as any)?.statusCode ?? (err as any)?.code ?? undefined;
        const formStage = form === 'ddl' ? 'DDL_AGENT_OUTPUT' : form === 'insert' ? 'DML_AGENT_OUTPUT' : form === 'schema_diff' ? 'SCHEMA_DIFF_AGENT_OUTPUT' : 'SQL_AGENT_OUTPUT';
        insertAudit({ conversation_id: `form-${form}`, stage: `${formStage}_ERROR`, model: getActiveCustomProviderKey() ? (getAllCustomProviders().find(p => p.key === getActiveCustomProviderKey())?.name ?? 'custom') : (getActiveFamily() || 'copilot'), user_prompt: '', request_payload: JSON.stringify({ error: true }), response_payload: JSON.stringify({ error: errMsg, code: errCode }), duration_ms: Date.now() - t0Form });
        webview.postMessage({ type: 'generationError', payload: { message: errMsg, stack: errStack, code: errCode, timestamp: new Date().toISOString(), source: `submit/${form}`, form } });
      }
      return true;
    }

    /* ── Inline iframe forms: cancel / close ── */
    case "cancel": {
      const cancelledForm = msg.payload?.form || ctx.state.activeFormType || 'unknown';
      const goHome = !!msg.payload?.goHome;
      const reset = !!msg.payload?.reset;
      ctx.state.activeFormType = null;
      webview.postMessage({ type: 'formCancelled', payload: { form: cancelledForm, goHome, reset } });
      return true;
    }

    /* ── Inline iframe forms: browse for folder ── */
    case "browseFolder": {
      const requestId = (msg.payload as { requestId?: string })?.requestId;
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Select save folder',
      });
      if (picked?.[0]) {
        const relPath = vscode.workspace.asRelativePath(picked[0]);
        webview.postMessage({ type: 'folderPicked', path: relPath, payload: { path: relPath, requestId } });
      }
      return true;
    }

    /* ── Inline iframe forms: save generated change ── */
    /* Manual tab: deploy / verify / revert you wrote yourself, test-run on the environment you picked.
       No AI and no MCP: only the runner's round trip (deploy, verify, revert, verify, rolled back). */
    case "manualSelfCheck": {
      const form = 'manual';
      const p = (msg.payload ?? {}) as { changeName?: string; deploySql?: string; verifySql?: string; revertSql?: string; metaJson?: string; env?: string };
      const change = { changeName: (p.changeName ?? '').trim() || 'manual_change', deploySql: p.deploySql ?? '', verifySql: p.verifySql ?? '', revertSql: p.revertSql ?? '', metaJson: p.metaJson };
      try {
        webview.postMessage({ type: 'showProgress', payload: { form, message: `Checking your change on ${p.env || 'test'}…` } });
        webview.postMessage({ type: 'generating', payload: { form } });
        const { setSelfCheckContext, runSelfCheck } = await import('../../../forms/llm/generation/self-check.js');
        setSelfCheckContext(ctx.extensionPath, ctx.extensionContext);
        const { withActivity, activityStart } = await import('../../../services/activity.js');
        const postActivity = (event: unknown) => webview.postMessage({ type: 'genActivity', payload: { form, event } });
        const selfCheck = await withActivity(postActivity, 'no AI', async () => {
          const h = activityStart('check', `Self-check on ${p.env || 'test'}`, 'deploy, verify, revert, verify in one rolled-back transaction');
          const r = await runSelfCheck(change, p.env);
          h.end(r.status !== 'failed', r.message);
          return r;
        });
        webview.postMessage({ type: 'generationDone', payload: { ...change, form, selfCheck } });
      } catch (err: unknown) {
        webview.postMessage({ type: 'generationError', payload: { form, message: err instanceof Error ? err.message : String(err) } });
      }
      return true;
    }

    case "saveChange": {
      try {
        const change = msg.payload as DmcrGeneratedChange & { location?: string; requestId?: string };
        await assertNoEnvNames(change);
        const { nextId, folderRel, isDanger } = await saveChangeToDisk(change);
        webview.postMessage({ type: 'saved', payload: { folderId: nextId, folderRel, changeName: change.changeName, requestId: change.requestId } });
        // saved: DMCR stays in front (no editor tab for deploy.sql); Reveal in Explorer opens the folder
        webview.postMessage({ type: 'generationDone', payload: { folderId: nextId, folderRel, isDanger } });
        // Auto-commit if enabled
        gitAutoCommitIfEnabled(folderRel, change.deploySql, nextId).then(r => {
          if (r?.ok && r.committed) {
            webview.postMessage({ type: 'gitCommitDone', payload: { folderRel, commitHash: r.commitHash, commitMessage: r.commitMessage } });
          } else if (r && !r.ok) {
            webview.postMessage({ type: 'gitCommitError', payload: { folderRel, error: r.error } });
          }
        }).catch(() => {});
      } catch (saveErr: unknown) {
        const saveErrMsg = saveErr instanceof Error ? saveErr.message : String(saveErr);
        const failed = (msg.payload ?? {}) as { changeName?: string; requestId?: string };
        webview.postMessage({ type: 'saveError', payload: { changeName: failed.changeName ?? '', requestId: failed.requestId, msg: saveErrMsg } });
      }
      return true;
    }

    /* ── SQL lint for DmcrChangeRenderer (conversation change card) ── */
    case "lintSql": {
      const { id, sql: lintSqlText, which: lintWhich, requestId } = (msg.payload ?? {}) as { id?: string; sql?: string; which?: string; requestId?: string };
      const which = lintWhich ?? 'deploy';
      try {
        const res = await lintPostgresSql(lintSqlText ?? '');
        webview.postMessage({ type: 'lintResult', payload: { id, which, requestId, ok: res.ok, msg: res.msg } });
      } catch {
        webview.postMessage({ type: 'lintResult', payload: { id, which, requestId, ok: false, msg: 'Lint engine error' } });
      }
      return true;
    }

    /* ── DDL / DML "update" actions: what there is to change, and the SQL to start from (opens in Freeform) ── */
    case "listUpdatable": {
      const { kind } = (msg.payload ?? {}) as { kind: import('../../../services/schema/env-query').UpdateKind };
      const { generationEnv, generationSchema } = await import('../../../services/schema/env-schema.js');
      const env = generationEnv();
      try {
        const { listUpdatable } = await import('../../../services/schema/env-query.js');
        webview.postMessage({ type: 'updatable', payload: { kind, env, items: await listUpdatable(env, generationSchema() || 'public', kind) } });
      } catch (e) { webview.postMessage({ type: 'updatable', payload: { kind, env, items: [], error: e instanceof Error ? e.message : String(e) } }); }
      return true;
    }

    case "openUpdatable": {
      const { kind, name, detail, op } = (msg.payload ?? {}) as { kind: import('../../../services/schema/env-query').UpdateKind; name: string; detail?: string; op?: 'update' | 'delete' | 'alter' };
      try {
        const { generationEnv, generationSchema } = await import('../../../services/schema/env-schema.js');
        const { updateTemplate } = await import('../../../services/schema/env-query.js');
        const { stripSchema } = await import('../../../services/schema/placeholders.js');
        const schema = generationSchema() || 'public';
        // no schema in what a change says: each environment's schema is its search_path
        const sql = stripSchema(await updateTemplate(generationEnv(), schema, kind, name, detail ?? '', op), schema);
        const hint = `${op === 'delete' ? 'delete_from' : op === 'alter' ? 'alter' : 'update'}_${name}`.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+$/, '');
        webview.postMessage({ type: 'formPrefill', payload: { form: 'freeform', sql, hint } });
        webview.postMessage({ type: 'updatableOpened', payload: { kind } });
      } catch (e) { webview.postMessage({ type: 'updatableOpened', payload: { kind, error: e instanceof Error ? e.message : String(e) } }); }
      return true;
    }

    /* ── DDL / DML / Freeform: what the tables named on the form (or changed by its SQL) look like now ── */
    case "currentTables": {
      const { requestId, names, sql } = (msg.payload ?? {}) as { requestId?: string; names?: string[]; sql?: string };
      const { generationEnv, generationSchema } = await import('../../../services/schema/env-schema.js');
      const env = generationEnv();
      try {
        const { currentTables } = await import('../../../services/schema/env-query.js');
        const { tablesChangedBy } = await import('../../../services/schema/sql-tables.js');
        const { stripSchema } = await import('../../../services/schema/placeholders.js');
        const schema = generationSchema() || 'public';
        const tables = await currentTables(env, schema, [...(names ?? []), ...tablesChangedBy(sql ?? '')]);
        // no schema in what the forms show: each environment's schema is its search_path
        webview.postMessage({ type: 'currentTables', payload: { requestId, env, tables: tables.map(t => ({ ...t, ddl: stripSchema(t.ddl, schema) })) } });
      } catch (e) { webview.postMessage({ type: 'currentTables', payload: { requestId, env, tables: [], error: e instanceof Error ? e.message : String(e) } }); }
      return true;
    }

    /* ── Freeform: fill Previous version from the repository / the live test database ── */
    case "previousDefinition": {
      const { requestId, sql } = (msg.payload ?? {}) as { requestId?: number; sql?: string };
      try {
        const { lookupPreviousDefinitions } = await import('../../../forms/llm/generation/generator.js');
        const { sourceLabel } = await import('../../../forms/llm/generation/previous-definition.js');
        // CREATE OR REPLACE, and a plain CREATE of something that exists already (Generate makes it CREATE OR REPLACE)
        const prev = [...await lookupPreviousDefinitions(String(sql ?? '')),
          ...(await lookupPreviousDefinitions(String(sql ?? ''), false, { plainCreates: true })).filter(p => p.sql || p.unknown)];
        webview.postMessage({ type: 'previousDefinitionResult', payload: { requestId, items: prev.map(p => ({
          object: p.object.display, kind: p.object.kind, sql: p.sql, source: p.source ? sourceLabel(p.source) : null, sourceKind: p.source?.kind ?? null, unknown: p.unknown ?? null,
        })) } });
      } catch (e) {
        webview.postMessage({ type: 'previousDefinitionResult', payload: { requestId, items: [], error: e instanceof Error ? e.message : String(e) } });
      }
      return true;
    }

    /* ── Inline iframe forms: SQL lint ── */
    case "lint": {
      const { id, which, sql } = (msg.payload ?? {}) as { id?: number; which?: string; sql?: string };
      try {
        const res = await lintPostgresSql(sql ?? '');
        webview.postMessage({ type: 'lintResult', payload: { id, which, ok: res.ok, msg: res.msg } });
      } catch {
        webview.postMessage({ type: 'lintResult', payload: { id, which, ok: false, msg: 'Lint engine error' } });
      }
      return true;
    }

    /* ── Conversation session scope for audit ── */
    case "conversationSessionStart": {
      const { getMaxAuditId } = await import("../../../storage/db.js");
      ctx.state.inlineConvSessionStartId = getMaxAuditId();
      ctx.state.pendingGenerations = {};  // new chat: forget unconfirmed metadata forms
      return true;
    }

    /* ── Update active form type for cached form re-activation ── */
    case "setActiveForm": {
      const formName = (msg.payload as { form?: string })?.form ?? '';
      if (['ddl', 'insert', 'freeform', 'schema_diff'].includes(formName)) {
        ctx.state.activeFormType = formName;
      }
      return true;
    }

    /* ── Manual commit & push (from ChangeCard Commit button) ── */
    case 'manualCommitAndPush': {
      const { folderRel, requestId, message } = msg.payload as { folderRel: string; requestId?: string; message?: string };
      const postCommit = (r: Record<string, unknown>) =>
        webview.postMessage({ type: 'commitResult', payload: { ...r, folderRel, requestId } });
      if (!folderRel) {
        postCommit({ ok: false, error: 'No folder path provided.' });
        return true;
      }
      try {
        const { isGitAvailable, isGitRepo, commitAndPush, getCurrentBranch } = await import('../../../services/git/git-service.js');
        if (!(await isGitAvailable()) || !(await isGitRepo())) {
          postCommit({ ok: false, error: 'Git not available or not a git repository.' });
          return true;
        }
        // Stage + commit with simple message
        const folderName = folderRel.split(/[\\/]/).pop() || folderRel;
        // a later commit of the same folder (Save details) says what it changes
        const commitMsg = message?.trim() || `feat(dmcr): add change ${folderName}`;
        const result = await commitAndPush(folderRel, commitMsg);
        postCommit({ ...result });
      } catch (e: unknown) {
        postCommit({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    default:
      return false;
  }
}
