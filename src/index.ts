/**
 * dsh-astra-a2a — cordis plugin entry.
 *
 * Composition (cordis wiring, matching dsh's own plugins):
 *   config  → validate (self-loop guard) → build AgentCard
 *   webServer routes: AgentCard + JSON-RPC + SSE + /a2a/status (panel data)
 *   inbound → InboundExecutor (ctx.agents.create/resume + send, ACP-bridge wiring)
 *   outbound→ registerPeerTools on ctx.tools (skills → a2a__* tools)
 *
 * Services are acquired the cordis way — `ctx.inject([...], cb)` (the cb runs
 * once the named services exist, and its `ctx` exposes them as properties) —
 * NOT via a `ctx.reflect` probe: that reflection layer is not present on a
 * plugin context, so probing it returns undefined for everything and the
 * plugin silently mounts nothing (verified failure mode).
 *
 * Optional services are probed with a runtime guard inside the inject callback
 * (same technique the reference implementation uses): `ctx.agents` may exist
 * without the agent-loop factory, and `agentPresets`/`agentDefaultModel`/
 * `sessionTitle` are optional in a minimal composition.
 */

import type { AgentPresetsLike, AgentDefaultModelLike, SessionTitleLike, AgentRegistryLike } from './executor.js';
import { InboundExecutor } from './executor.js';
import { TaskStore } from './store.js';
import { dirname, join } from 'node:path';
import { A2AServer } from './server.js';
import { buildAgentCard } from './card.js';
import { validateConfig, type A2AConfig, ConfigError } from './config.js';
import { registerPeerTools, type RegisteredTool, type ToolsLike } from './tools.js';
import { attachStatusRoute, type A2AStatus, type PeerStatus } from './panel.js';
import { resolveInboundPolicy } from './inbound-auth.js';
import { A2A_SERVICE, createA2AService, type PeerEntry } from './service.js';
import { DEFAULT_ENDPOINT_PATH, type AgentSkillDef } from './protocol.js';

export const name = 'astra-a2a';
/** Static dependency: cordis waits for webServer before calling apply (mirrors auth-exempt's `export const inject`). */
export const inject = ['webServer'];

interface WebRouteLike { kind: 'exact'; path: string; handler: (req: never, res: never) => void | Promise<void> }
interface WebServerLike { register(route: WebRouteLike): () => void }

/** Runtime service probe (for optional services only). */
function hasMethod(svc: unknown, method: string): boolean {
  return !!svc && typeof (svc as Record<string, unknown>)[method] === 'function';
}
function optional<T>(svc: unknown, method: string): T | undefined {
  return hasMethod(svc, method) ? svc as T : undefined;
}

interface PluginCtx {
  logger?: { info?: (...a: unknown[]) => void; warn?: (...a: unknown[]) => void; error?: (...a: unknown[]) => void };
  inject?(services: string[], fn: (c: PluginCtx) => void): void;
  get?(key: string): unknown;
  effect?(fn: () => void | (() => void), label?: string): unknown;
  webServer?: WebServerLike;
  agents?: unknown;
  tools?: unknown;
  agentPresets?: unknown;
  agentDefaultModel?: unknown;
  sessionTitle?: unknown;
}

export function apply(ctx: PluginCtx, rawConfig?: A2AConfig): void {
  const log = (level: 'info' | 'warn' | 'error', msg: string): void => {
    // Errors/warnings also go to stderr: cordis's logger level can filter
    // plugin messages at boot, which made startup failures invisible.
    if (level !== 'info') { try { process.stderr.write(`${msg}\n`); } catch { /* ignore */ } }
    const l = ctx.logger?.[level];
    if (typeof l === 'function') l.call(ctx.logger, msg);
  };

  let config: A2AConfig;
  try {
    config = validateConfig(rawConfig);
  } catch (err) {
    // Misconfiguration must fail loud at boot.
    throw new ConfigError((err as Error).message);
  }
  if (!config.enabled) { log('info', '[astra-a2a] disabled'); return; }
  log('info', `[astra-a2a] config loaded: agentPreset=${config.agentPreset ?? '(default)'} blockTimeoutMs=${config.blockTimeoutMs ?? config.turnTimeoutMs} inboundCwd=${config.inboundCwd ?? '(default)'}`);

  const start = async (c: PluginCtx): Promise<void> => {
    const fetchSvc = (key: string): unknown => {
      // NOTE: every access to `c` must be inside try — cordis proxy's get trap
      // throws "cannot get property without inject" for undeclared services,
      // so even `c[key]` (not just `c.get(key)`) can throw.
      try {
        const direct = (c as Record<string, unknown>)[key];
        if (direct !== undefined) return direct;
        if (typeof c.get !== 'function') return undefined;
        return c.get(key);
      } catch {
        // Treat any cordis "without inject" / resolution error as absent.
        return undefined;
      }
    };

    const webServer = (fetchSvc('webServer') ?? c.webServer) as WebServerLike | undefined;
    const registry = optional<AgentRegistryLike>(fetchSvc('agents'), 'create');
    if (!webServer) { log('warn', '[astra-a2a] webServer service missing — no routes mounted'); return; }
    if (!registry) { log('warn', '[astra-a2a] agent registry missing — inbound disabled (outbound tools only)'); }

    const endpointPath = config.endpointPath ?? DEFAULT_ENDPOINT_PATH;
    const advertise = config.advertiseUrl!.replace(/\/+$/, '');

    const card = buildAgentCard({
      name: config.agentName ?? 'DSH Agent',
      description: config.agentDescription ?? 'DeepSeek Harness agent exposed over A2A v1.0',
      version: config.agentVersion ?? '0.1.0',
      advertiseUrl: advertise,
      endpointPath,
      skills: [] as AgentSkillDef[],
    });

    const presets = optional<AgentPresetsLike>(fetchSvc('agentPresets'), 'resolve');
    const defaultModel = optional<AgentDefaultModelLike>(fetchSvc('agentDefaultModel'), 'currentSelection');
    const title = optional<SessionTitleLike>(fetchSvc('sessionTitle'), 'rename');
    const inboundCwd = config.inboundCwd ?? `${process.cwd()}/a2a-sessions`;
    // Optional: group A2A sessions under one named workspace (host capability).
    const wsReg = fetchSvc('workspaceRegistry') as {
      create(path: string, title?: string): Promise<{ id: string; attachSession(sessionId: string): Promise<void> }>;
    } | undefined;
    // Durable task registry: identity must survive a restart (A2A §4: the
    // server is the authority on task state), so records live on disk.
    const store = new TaskStore(config.statePath ?? join(dirname(inboundCwd), 'a2a-tasks.json'));
    const workspace = wsReg !== undefined && typeof wsReg.create === 'function'
      ? {
          bind: async (sessionId: string): Promise<void> => {
            const ws = await wsReg.create(inboundCwd, 'A2A Sessions');
            await ws.attachSession(sessionId);
            console.error('[astra-a2a] attached session=%s to workspace=%s', sessionId, ws.id);
          },
        }
      : undefined;
    const executor = registry
      ? new InboundExecutor(registry, {
          cwd: inboundCwd,
          ...(config.agentPreset ? { agentPreset: config.agentPreset } : {}),
          ...(presets ? { presets } : {}),
          ...(defaultModel ? { defaultModel } : {}),
          ...(title ? { title } : {}),
          ...(workspace ? { workspace } : {}),
          store,
          ...((config.blockTimeoutMs ?? config.turnTimeoutMs) !== undefined
            ? { blockTimeoutMs: config.blockTimeoutMs ?? config.turnTimeoutMs }
            : {}),
        })
      : undefined;

    const inbound = resolveInboundPolicy(config);
    if (inbound.mode === 'off') {
      log('warn', '[astra-a2a] inboundAuth=off — the conversation surface accepts every caller; set inboundAuth=key (and inboundApiKeyEnv) once callers send the bearer');
    } else {
      log('info', `[astra-a2a] inbound auth: mode=${inbound.mode}, keys=${inbound.keys.length}`);
    }

    const server = executor ? new A2AServer({ card, endpointPath, executor, enabled: true, inbound }) : undefined;
    const disposers: Array<() => void> = [];
    if (server) disposers.push(server.attach(webServer));

    const tools = fetchSvc('tools') as ToolsLike | undefined;
    const peerTools: RegisteredTool[] = [];
    const peerStatus: PeerStatus[] = [];
    if (tools && config.peers?.length) {
      for (const peer of config.peers) {
        if (peer.name === config.agentName) { log('warn', `[astra-a2a] skipping self peer "${peer.name}"`); continue; }
        try {
          const regs = await registerPeerTools(tools, {
            peerName: peer.name,
            cardUrl: peer.url,
            ...(peer.bearerToken ? { bearerToken: peer.bearerToken } : {}),
            ...(config.mapSkills === false ? { mapSkills: false } : {}),
          });
          peerTools.push(...regs);
          peerStatus.push({ name: peer.name, url: peer.url, connected: true, tools: regs.map((r) => r.name) });
          log('info', `[astra-a2a] peer "${peer.name}" → ${regs.length} tool(s): ${regs.map((r) => r.name).join(', ')}`);
        } catch (err) {
          peerStatus.push({ name: peer.name, url: peer.url, connected: false, tools: [], error: (err as Error).message });
          log('warn', `[astra-a2a] peer "${peer.name}" unreachable: ${(err as Error).message}`);
        }
      }
    }

    const getStatus = (): A2AStatus => {
      const tasks = executor ? executor.listTasks() : [];
      const working = tasks.filter((t) => t.status.state === 'TASK_STATE_WORKING' || t.status.state === 'TASK_STATE_SUBMITTED').length;
      return {
        enabled: true,
        endpointPath,
        cardUrl: `${advertise}/.well-known/agent-card.json`,
        advertiseUrl: advertise,
        inboundTasks: { total: tasks.length, working },
        peers: peerStatus,
      };
    };
    disposers.push(attachStatusRoute(webServer, getStatus, inbound));

    // Expose the outbound client as an injectable service so other plugins
    // (an orchestrator, say) send to a peer without reimplementing AgentCard
    // discovery and SSE framing. Built from the same peer table the tool
    // registration used, so a peer the tools can reach is a peer the service
    // can reach — no second list to drift.
    const servicePeers: PeerEntry[] = (config.peers ?? []).map((peer) => ({
      name: peer.name,
      url: peer.url,
      ...(peer.bearerToken !== undefined ? { bearerToken: peer.bearerToken } : {}),
      ...(config.blockTimeoutMs !== undefined ? { timeoutMs: config.blockTimeoutMs } : {}),
    }));
    const provideService = (ctx as { reflect?: { provide?: (n: string, v: unknown) => () => void } }).reflect?.provide;
    if (typeof provideService === 'function') {
      // The plugin context may not expose the reflection layer (it is absent on
      // some compositions) — when it is, register and dispose with the rest.
      const dispose = provideService(A2A_SERVICE, createA2AService(servicePeers));
      if (typeof dispose === 'function') disposers.push(dispose);
      log('info', `[astra-a2a] service "${A2A_SERVICE}" provided for ${servicePeers.length} peer(s)`);
    }

    log('info', `[astra-a2a] server up: ${endpointPath} (card ${advertise}/.well-known/agent-card.json); peers=${peerStatus.length}, tools=${peerTools.length}`);

    c.effect?.(() => () => {
      for (const d of disposers) { try { d(); } catch { /* ignore */ } }
      for (const t of peerTools) { try { t.dispose(); } catch { /* ignore */ } }
      void executor?.disposeAll();
    }, 'astra-a2a.dispose');
  };

  // The cordis way: wait for the service we mount routes on, then start.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (c) => {
      void start(c).catch((err) => { const m = `[astra-a2a] startup failed: ${(err as Error).stack || (err as Error).message}`; try { process.stderr.write(m + '\n'); } catch {} log('error', m); });
    });
  } else {
    void start(ctx).catch((err) => log('error', `[astra-a2a] startup failed: ${(err as Error).message}`));
  }
}
