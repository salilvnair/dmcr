import React, { useState, useEffect } from 'react';
import {
  BookOpenIcon, ButtonView, CodeIcon, DuplicateIcon, RenameIcon, DatabaseTableIcon, IconButtonView, PlusIcon, RefreshIcon,
  RestartIcon, SaveIcon, SelectInputView, SettingsIcon, TrashIcon, WrenchToolIcon,
} from '@salilvnair/dui';
import './DmcrConfigPanel.css';
import { postMsg } from '../../vscode';
import { SideRail, RailHead } from '../../components/SideRail';

/* ── Types ── */
type McpTransport = 'STDIO' | 'HTTP' | 'SSE';
type McpCategory = 'database' | 'general' | 'docs' | 'code';

interface McpServer {
  id: string;
  name: string;
  description?: string;
  transport: McpTransport;
  category?: McpCategory;
  command?: string;
  args?: string | string[];
  env?: string | Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: string | Record<string, string>;
  /** 'dmcr-env': made by DMCR from a DMCR Config environment */
  managed?: string;
  envName?: string;
  customized?: boolean;
  /** a hand-added server on the same database as this DMCR Config environment */
  sameDbAs?: string;
}

interface McpTool { name: string; description?: string; }

type McpForm = {
  id: string; name: string; description: string; transport: McpTransport;
  category: McpCategory; command: string; args: string; env: string; cwd: string; url: string; headers: string;
};

const MCP_EMPTY: McpForm = { id: '', name: '', description: '', transport: 'STDIO', category: 'general', command: '', args: '', env: '', cwd: '', url: '', headers: '' };

function configToForm(cfg: McpServer): McpForm {
  return {
    id: cfg.id || '',
    name: cfg.name || '',
    description: cfg.description || '',
    transport: (cfg.transport || 'STDIO') as McpTransport,
    category: (cfg.category || 'general') as McpCategory,
    command: (cfg.command as string) || '',
    args: Array.isArray(cfg.args) ? cfg.args.join('\n') : (cfg.args as string) || '',
    env: cfg.env && typeof cfg.env === 'object'
      ? Object.entries(cfg.env as Record<string,string>).map(([k,v]) => `${k}=${v}`).join('\n')
      : (cfg.env as string) || '',
    url: cfg.url || '',
    cwd: cfg.cwd || '',
    headers: cfg.headers && typeof cfg.headers === 'object'
      ? Object.entries(cfg.headers as Record<string,string>).map(([k,v]) => `${k}: ${v}`).join('\n')
      : (cfg.headers as string) || '',
  };
}

function formToConfig(form: McpForm): McpServer {
  const cfg: McpServer = { id: form.id || ('mcp_' + Date.now()), name: form.name.trim(), description: form.description.trim() || undefined, transport: form.transport, category: form.category };
  if (form.transport === 'STDIO') {
    cfg.command = form.command.trim();
    cfg.args = (form.args || '').split('\n').map(s => s.trim()).filter(Boolean);
    if (form.cwd.trim()) cfg.cwd = form.cwd.trim();
    const env: Record<string,string> = {};
    for (const line of (form.env || '').split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    if (Object.keys(env).length) cfg.env = env;
  } else {
    cfg.url = form.url.trim();
    const headers: Record<string,string> = {};
    for (const line of (form.headers || '').split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    if (Object.keys(headers).length) cfg.headers = headers;
  }
  return cfg;
}

/** the command of DMCR's built-in database server (BUILTIN_COMMAND in src/services/mcp/server/mcp.ts) */
const BUILTIN = 'dmcr-builtin';

export function McpPanel() {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<McpForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const [toolsByServer, setToolsByServer] = useState<Record<string, McpTool[] | null>>({});
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [restartingId, setRestartingId] = useState<string | null>(null);
  const [dbValidation, setDbValidation] = useState<Record<string, { compliant: boolean; supported: string[]; missing: string[]; error?: string; standIn?: string }>>({});
  const [validatingId, setValidatingId] = useState<string | null>(null);
  // the database MCP program DMCR uses for its environment servers
  const [dbProg, setDbProg] = useState<{ command: string; args: string[]; cwd?: string } | null>(null);
  const [progEdit, setProgEdit] = useState<{ command: string; args: string } | null>(null);
  // a duplicate opens in Edit as soon as it shows up in the list
  const [dupOpen, setDupOpen] = useState('');
  useEffect(() => {
    if (!dupOpen) return;
    const d = servers.find(x => x.id === dupOpen);
    if (d) { setSelected(d.id); setEditing(configToForm(d)); setError(null); setDupOpen(''); }
  }, [dupOpen, servers]);
  useEffect(() => {
    const h = (e: MessageEvent) => {
      if (e.data?.type === 'dbMcpProgram') setDbProg(e.data.payload ?? null);
      if (e.data?.type === 'dbMcpProgramSaved') { setProgEdit(null); postMsg({ type: 'getMcpServers' }); }
      if (e.data?.type === 'mcpServerDuplicated') setDupOpen(String(e.data.payload?.id ?? ''));
    };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);
  // DMCR Config's environments: a database server can use one instead of a typed URL (@env:<name>)
  const [dmcrEnvs, setDmcrEnvs] = useState<string[]>([]);
  useEffect(() => {
    const h = (e: MessageEvent) => { if (e.data?.type === 'dmcrConfig') setDmcrEnvs(((e.data.payload?.envs ?? []) as { name: string }[]).map(x => x.name).filter(Boolean)); };
    window.addEventListener('message', h);
    postMsg({ type: 'getDmcrConfig' });
    return () => window.removeEventListener('message', h);
  }, []);
  /** The env line holding the database URL (or APP_PG_CONN) becomes KEY=@env:<name> */
  const useDmcrEnv = (name: string) => {
    if (!editing) return;
    const lines = editing.env.split('\n');
    const i = lines.findIndex(l => /^[A-Za-z_][A-Za-z0-9_]*=(postgres(ql)?:\/\/|@env:)/.test(l.trim()));
    const key = i >= 0 ? lines[i].split('=')[0].trim() : 'APP_PG_CONN';
    const line = `${key}=@env:${name}`;
    if (i >= 0) lines[i] = line; else lines.unshift(line);
    up('env', lines.filter((l, k) => l.trim() || k === 0).join('\n'));
  };
  const [connectingIds, setConnectingIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    setLoading(true);
    postMsg({ type: 'getMcpServers' });
    const handler = (e: MessageEvent) => {
      const msg = e.data as { type: string; payload?: unknown };
      if (!msg) return;
      if (msg.type === 'mcpServers') {
        const srvs = (msg.payload as McpServer[]) ?? [];
        setServers(srvs);
        setLoading(false);
        const ids = new Set(srvs.map(s => s.id));
        setConnectingIds(ids);
        for (const s of srvs) {
          postMsg({ type: 'getMcpTools', payload: { id: s.id } });
          if (s.category === 'database') {
            postMsg({ type: 'validateDbMcpServer', payload: { id: s.id, name: s.name } });
          }
        }
      }
      if (msg.type === 'mcpTools') {
        const { id, tools, error: err } = msg.payload as { id: string; tools?: McpTool[]; error?: string };
        setToolsByServer(prev => ({ ...prev, [id]: err ? null : (tools ?? []) }));
        setConnectingIds(prev => { const n = new Set(prev); n.delete(id); return n; });
      }
      if (msg.type === 'mcpRestarted') {
        const { id, tools, error: err } = msg.payload as { id: string; tools?: McpTool[]; error?: string };
        setToolsByServer(prev => ({ ...prev, [id]: err ? null : (tools ?? []) }));
        setRestartingId(null);
        setConnectingIds(prev => { const n = new Set(prev); n.delete(id); return n; });
      }
      if (msg.type === 'dbMcpValidation') {
        const v = msg.payload as { serverId: string; serverName?: string; compliant: boolean; supported: string[]; missing: string[]; error?: string; standIn?: string };
        setDbValidation(prev => ({ ...prev, [v.serverId]: { compliant: v.compliant, supported: v.supported, missing: v.missing, error: v.error, standIn: v.standIn } }));
        setValidatingId(null);
        if (!v.compliant && v.error) {
          setError(v.error);
        }
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);

  function refresh() {
    setLoading(true); setError(null);
    postMsg({ type: 'getMcpServers' });
  }

  async function handleSave() {
    if (!editing) return;
    if (!editing.name.trim()) { setError('Name is required.'); return; }
    if (editing.transport === 'STDIO' && !editing.command.trim()) { setError('Command is required.'); return; }
    if ((editing.transport === 'HTTP' || editing.transport === 'SSE') && !editing.url.trim()) { setError('URL is required.'); return; }
    setBusy(true);
    setError(null);
    try {
      const cfg = formToConfig(editing);
      if (editing.category === 'database') {
        setValidatingId(cfg.id);
      }
      postMsg({ type: 'upsertMcpServer', payload: cfg });
      if (editing.category !== 'database') {
        setServers(prev => editing.id
          ? prev.map(s => s.id === editing.id ? cfg : s)
          : [...prev, cfg]);
      }
      setEditing(null);
    } finally { setBusy(false); }
  }

  function handleDelete(id: string) { setPendingDelete(id); }

  function confirmDelete() {
    if (!pendingDelete) return;
    postMsg({ type: 'deleteMcpServer', payload: { id: pendingDelete } });
    setServers(prev => prev.filter(s => s.id !== pendingDelete));
    setPendingDelete(null);
  }

  function up<K extends keyof McpForm>(k: K, v: McpForm[K]) {
    setEditing(prev => prev ? { ...prev, [k]: v } : prev);
  }

  // the Python program does not start on this computer: DMCR's built-in server does its work
  const progStandIn = servers.filter(s => s.managed && !s.customized).map(s => dbValidation[s.id]?.standIn).find(Boolean);

  const own = servers.filter(s => !s.managed), auto = servers.filter(s => s.managed);
  const cur = servers.find(s => s.id === selected) ?? auto[0] ?? own[0];
  const stateOf = (s: McpServer) => {
    const t = toolsByServer[s.id];
    return connectingIds.has(s.id) || restartingId === s.id ? 'busy' as const : t === undefined ? undefined : t === null ? 'off' as const : 'on' as const;
  };
  const builtIn = (s: McpServer) => s.command === BUILTIN || !!dbValidation[s.id]?.standIn;
  const endpoint = (s: McpServer) => (s.transport === 'STDIO' ? `${s.command || '?'} ${Array.isArray(s.args) ? s.args.join(' ') : (s.args || '')}` : s.url || '?');
  const item = (s: McpServer) => ({ id: s.id, icon: s.category === 'database' ? <DatabaseTableIcon size={16} /> : s.category === 'docs' ? <BookOpenIcon size={16} /> : s.category === 'code' ? <CodeIcon size={16} /> : <SettingsIcon size={16} />,
    title: s.name || s.id, desc: { on: 'Connected', off: 'Not reachable', busy: 'Connecting' }[stateOf(s) ?? 'busy'] + (s.managed ? (builtIn(s) ? ', built-in' : '') : `, ${s.category ?? 'general'}`), dot: stateOf(s), tag: s.customized ? 'edited' : s.sameDbAs ? 'copy' : undefined });
  const details = (s: McpServer) => {
    const tools = toolsByServer[s.id], st = stateOf(s), v = dbValidation[s.id];
    return (
      <>
        <RailHead title={s.name || s.id}
          desc={s.managed ? `Made and kept by DMCR from your ${s.envName ?? ''} environment` : s.description || 'A server you added'}
          right={<>
            <ButtonView variant="secondary" iconLeft={restartingId === s.id ? undefined : <RestartIcon size={12} />} loading={restartingId === s.id} disabled={restartingId === s.id} label={restartingId === s.id ? 'Restarting…' : 'Restart'}
              onClick={() => { setRestartingId(s.id); setToolsByServer(prev => ({ ...prev, [s.id]: null })); postMsg({ type: 'restartMcpServer', payload: { id: s.id } }); }} />
            <ButtonView variant="secondary" iconLeft={<RenameIcon size={12} />} label="Edit" onClick={() => { setEditing(configToForm(s)); setError(null); }} />
            <ButtonView variant="ghost" iconLeft={<DuplicateIcon size={12} />} label="Duplicate" title="Make a copy (same command, settings and secrets) to change" onClick={() => postMsg({ type: 'duplicateMcpServer', payload: { id: s.id } })} />
            <IconButtonView size="md" variant="ghost" icon={<TrashIcon size={14} />} tooltip="Delete server" aria-label="Delete server" color="var(--dm-c-f87171)" onClick={() => handleDelete(s.id)} />
          </>} />
        <div className="mcp2">
          {error && <div className="bs-mcp-error">{error}</div>}
          {!s.managed && s.sameDbAs && <div className="mcp2-note">Same database as the {s.sameDbAs} server DMCR keeps. This copy can be deleted.</div>}
          {v && !v.compliant && <div className="mcp2-note">{v.error ?? `Some tools DMCR uses are missing: ${v.missing.join(', ')}`}</div>}
          <div className="mcp2-kv">
            <div><small>Status</small><b className={`mcp2-${st ?? 'busy'}`}>{{ on: 'Connected', off: 'Not reachable', busy: 'Connecting' }[st ?? 'busy']}</b></div>
            <div><small>Program</small><b>{builtIn(s) ? 'Built into DMCR' : s.transport === 'STDIO' ? 'Your own program' : 'Over the network'}</b></div>
            {s.category === 'database' && <div title="The Assistant can only call tools that read"><small>Access</small><b>Read only</b></div>}
            <div><small>Type</small><b>{`${s.category === 'database' ? 'Database' : s.category ?? 'general'}, ${(s.transport || 'STDIO').toLowerCase()}`}</b></div>
            {s.category === 'database' && <div><small>Works with DMCR</small><b>{validatingId === s.id || !v ? 'Checking' : v.compliant ? 'Yes' : 'Not fully'}</b></div>}
          </div>
          {!builtIn(s) && <code className="mcp2-cmd">{endpoint(s)}</code>}
          <h4>What the Assistant can ask it</h4>
          {tools == null ? <div className="bs-hint">{st === 'off' ? 'The server did not answer. Restart it, or check its settings.' : 'Reading its tools…'}</div>
            : tools.length === 0 ? <div className="bs-hint">It offers no tools.</div>
            : <div className="mcp2-tools">{tools.map(t => <div key={t.name}><WrenchToolIcon size={13} /><span><b>{t.name}</b>{t.description && <small>{t.description}</small>}</span></div>)}</div>}
          {s.managed && <>
            <h4>Program for the database servers</h4>
            {progEdit ? (
              <div className="mcp-auto-edit">
                <input className="bs-custom-provider-input" value={progEdit.command} onChange={e => setProgEdit({ ...progEdit, command: e.target.value })} placeholder="python.exe of the pgsql_mcp venv" />
                <input className="bs-custom-provider-input" value={progEdit.args} onChange={e => setProgEdit({ ...progEdit, args: e.target.value })} placeholder="-m app_mcp.server" />
                <ButtonView variant="primary" label="Save" disabled={!progEdit.command.trim()}
                  onClick={() => postMsg({ type: 'saveDbMcpProgram', payload: { command: progEdit.command, args: progEdit.args.split(/\s+/).filter(Boolean) } })} />
                {dbProg?.command !== BUILTIN && <ButtonView variant="ghost" label="Use built-in" title="DMCR's own server: no Python, nothing to install"
                  onClick={() => postMsg({ type: 'saveDbMcpProgram', payload: { command: BUILTIN, args: [] } })} />}
                <ButtonView variant="ghost" label="Cancel" onClick={() => setProgEdit(null)} />
              </div>
            ) : (
              <div className="mcp-auto-prog">
                <span className="mcp-auto-label">Program</span>
                {!dbProg || dbProg.command === BUILTIN || progStandIn
                  ? <b className="mcp-auto-builtin">Built into DMCR</b>
                  : <code>{`${dbProg.command} ${dbProg.args.join(' ')}`}</code>}
                {progStandIn
                  ? <span className="mcp-auto-note" title={progStandIn}>The Python server did not start, so DMCR uses its own.</span>
                  : (!dbProg || dbProg.command === BUILTIN) && <span className="mcp-auto-note">No Python, nothing to install.</span>}
                <ButtonView variant="ghost" label="Change" title="Run the Python server (pgsql_mcp) instead"
                  onClick={() => setProgEdit(dbProg && dbProg.command !== BUILTIN ? { command: dbProg.command, args: dbProg.args.join(' ') } : { command: '', args: '-m app_mcp.server' })} />
              </div>
            )}
              </>}
        </div>
      </>
    );
  };

  return (
    <div className="bs-mcp-panel mcp2-full">
      <SideRail label="MCP servers" value={editing ? editing.id : cur?.id ?? ''} onPick={id => { setSelected(id); setEditing(null); setError(null); }}
        top={<div className="mcp2-top"><h3 className="bs-settings-h3">MCP Servers</h3>
          <IconButtonView size="md" variant="ghost" icon={<RefreshIcon size={14} className={`bs-refresh-glyph${loading ? ' is-spinning' : ''}`} />} tooltip="Read the list again" aria-label="Read the list again" onClick={refresh} disabled={loading} /></div>}
        groups={[
          { title: 'From DMCR Config', items: auto.map(item), foot: <div className="mcp2-foot">{!auto.length && <span>Add a database in DMCR Config and its server shows here.</span>}
            <ButtonView variant="ghost" iconLeft={<RestartIcon size={12} />} label="Restore defaults" title="Bring back DMCR's server for every DMCR Config environment (deleted or edited ones too)" onClick={() => postMsg({ type: 'restoreDefaultMcpServers' })} /></div> },
          { title: 'Your own', items: own.map(item), foot: <div className="mcp2-foot">{!own.length && <span>Documentation, code or files: anything else the Assistant should be able to read.</span>}
            <ButtonView variant="secondary" iconLeft={<PlusIcon size={13} />} label="Add server" onClick={() => { setEditing({ ...MCP_EMPTY }); setError(null); }} /></div> },
        ]}>
      {!editing && (cur ? details(cur) : <RailHead title="No servers yet" desc={loading ? 'Reading the list…' : 'Add a database in DMCR Config, or a server of your own.'} />)}
      {editing && error && <div className="mcp2"><div className="bs-mcp-error">{error}</div></div>}

      {editing && (
        <div className="bs-mcp-form">
          <div className="bs-mcp-form-title">{editing.id ? 'Edit MCP server' : 'New MCP server'}</div>

          <label className="bs-custom-provider-label">
            Name
            <input className="bs-custom-provider-input" value={editing.name}
              onChange={e => up('name', e.target.value)}
              placeholder="Filesystem (local)" />
          </label>

          <label className="bs-custom-provider-label">
            Description <span className="bs-optional-hint">(optional — used as LLM hint)</span>
            <input className="bs-custom-provider-input" value={editing.description}
              onChange={e => up('description', e.target.value)}
              placeholder="PostgreSQL schema introspection and query tools" />
          </label>

          <label className="bs-custom-provider-label">
            Transport
            <SelectInputView size="md"
              width="100%"
              value={editing.transport}
              onChange={(v) => up('transport', v as McpTransport)}
              options={[
                { value: 'STDIO', label: 'stdio (spawn subprocess)' },
                { value: 'HTTP',  label: 'http (JSON-RPC POST)' },
                { value: 'SSE',   label: 'sse (server-sent events)' },
              ]}
            />
          </label>

          <label className="bs-custom-provider-label">
            Category <span className="bs-optional-hint">(determines which UI features are enabled)</span>
            <SelectInputView size="md"
              width="100%"
              value={editing.category}
              onChange={(v) => up('category', v as McpCategory)}
              options={[
                { value: 'database', label: 'Database — enables Schema Explorer', icon: <DatabaseTableIcon size={13} /> },
                { value: 'general',  label: 'General — tool-calling only', icon: <SettingsIcon size={13} /> },
                { value: 'docs',     label: 'Docs — documentation retrieval', icon: <BookOpenIcon size={13} /> },
                { value: 'code',     label: 'Code — code analysis tools', icon: <CodeIcon size={13} /> },
              ]}
            />
          </label>

          {editing.transport === 'STDIO' ? (<>
            <label className="bs-custom-provider-label">
              Command
              <input className="bs-custom-provider-input" value={editing.command}
                onChange={e => up('command', e.target.value)}
                placeholder="npx" />
            </label>
            <label className="bs-custom-provider-label">
              Arguments (one per line)
              <textarea className="bs-custom-provider-textarea" rows={4} value={editing.args}
                onChange={e => up('args', e.target.value)}
                placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/tmp'} />
            </label>
            <label className="bs-custom-provider-label">
              Environment <span className="bs-optional-hint">(KEY=value per line, optional)</span>
              {dmcrEnvs.length > 0 && (
                <span className="mcp-envref">
                  <span>Database from DMCR Config:</span>
                  {dmcrEnvs.map(n => (
                    <button key={n} type="button" className={`mcp-envref-btn${editing.env.includes(`@env:${n}`) ? ' is-on' : ''}`} onClick={e => { e.preventDefault(); useDmcrEnv(n); }}
                      title={`Use ${n}'s URL and password from Settings > DMCR Config (filled in when the server starts)`}>{n}</button>
                  ))}
                </span>
              )}
              <textarea className="bs-custom-provider-textarea" rows={3} value={editing.env}
                onChange={e => up('env', e.target.value)}
                placeholder="GITHUB_TOKEN=ghp_xxx" />
            </label>
            <label className="bs-custom-provider-label">
              Working Directory <span className="bs-optional-hint">(optional — for finding config files like app_mcp.yml)</span>
              <input className="bs-custom-provider-input" value={editing.cwd}
                onChange={e => up('cwd', e.target.value)}
                placeholder="C:\\path\\to\\project" />
            </label>
          </>) : (<>
            <label className="bs-custom-provider-label">
              URL
              <input className="bs-custom-provider-input" value={editing.url}
                onChange={e => up('url', e.target.value)}
                placeholder="https://example.com/mcp" />
            </label>
            <label className="bs-custom-provider-label">
              Headers <span className="bs-optional-hint">(KEY: value per line, optional)</span>
              <textarea className="bs-custom-provider-textarea" rows={3} value={editing.headers}
                onChange={e => up('headers', e.target.value)}
                placeholder="Authorization: Bearer xxx" />
            </label>
          </>)}

          <div className="bs-mcp-form-actions">
            <ButtonView variant="ghost" label="Cancel" onClick={() => { setEditing(null); setError(null); }} disabled={busy} />
            <ButtonView
              variant="primary"
              iconLeft={<SaveIcon size={12} />}
              loading={busy}
              label={busy ? 'Saving\u2026' : 'Save'}
              onClick={handleSave}
              disabled={busy}
            />
          </div>
        </div>
      )}

      </SideRail>

      {pendingDelete && (
        <div className="bs-mcp-confirm-overlay">
          <div className="bs-mcp-confirm">
            <div className="bs-mcp-form-title">Delete MCP server?</div>
            <p>This server and its configuration will be removed. This cannot be undone.</p>
            <div className="bs-mcp-form-actions">
              <ButtonView variant="ghost" label="Cancel" onClick={() => setPendingDelete(null)} />
              <ButtonView variant="danger" iconLeft={<TrashIcon size={12} />} label="Delete" onClick={confirmDelete} />
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
