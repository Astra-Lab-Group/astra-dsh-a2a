/**
 * astra-dsh-a2a — cordis plugin entry.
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

import { InboundExecutor, type ProtocolHostLike } from './executor.js'
import { TaskStore } from './store.js'
import { dirname, join } from 'node:path'
import { A2AServer } from './server.js'
import { buildAgentCard } from './card.js'
import { validateConfig, type A2AConfig, ConfigError } from './config.js'
import { registerPeerTools, type RegisteredTool, type ToolsLike } from './tools.js'
import { attachStatusRoute, type A2AStatus, type PeerStatus } from './panel.js'
import { resolveInboundPolicy } from './inbound-auth.js'
import { A2A_SERVICE, createA2AService, type PeerEntry } from './service.js'
import { DEFAULT_ENDPOINT_PATH, type AgentSkillDef } from './protocol.js'

export const name = 'astra-a2a'
/** Minimal structural slices of the harness services the factory consumes. */
interface AgentPresetsLike {
  resolve(presetId?: string): Promise<{ id: string }>
  mount(agentCtx: unknown, presetId: string): Promise<void> | void
}
interface AgentDefaultModelLike {
  currentSelection(): { provider?: string; model?: string; reasoningEffort?: string } | undefined
}

/** Static dependency: cordis waits for webServer before calling apply (mirrors auth-exempt's `export const inject`). */
export const inject = ['webServer']

interface WebRouteLike { kind: 'exact'; path: string; handler: (req: never, res: never) => void | Promise<void> }
interface WebServerLike { register(route: WebRouteLike): () => void }

/** Runtime service probe (for optional services only). */
function hasMethod(svc: unknown, method: string): boolean {
  return !!svc && typeof (svc as Record<string, unknown>)[method] === 'function'
}
function optional<T>(svc: unknown, method: string): T | undefined {
  return hasMethod(svc, method) ? svc as T : undefined
}

interface PluginCtx {
  logger?: { info?: (...a: unknown[]) => void; warn?: (...a: unknown[]) => void; error?: (...a: unknown[]) => void }
  inject?(services: string[], fn: (c: PluginCtx) => void): void
  get?(key: string): unknown
  effect?(fn: () => void | (() => void), label?: string): unknown
  webServer?: WebServerLike | undefined
  agents?: unknown | undefined
  tools?: unknown | undefined
  agentPresets?: unknown | undefined
  agentDefaultModel?: unknown | undefined
  sessionTitle?: unknown | undefined
}

/** The constellation service, described structurally (soft injection). */
interface ConstellationLike {
  ready?: () => Promise<void>
  get?: (name: string) => Record<string, unknown> | undefined
}

export function apply(ctx: PluginCtx, rawConfig?: A2AConfig): void {
  const log = (level: 'info' | 'warn' | 'error', msg: string): void => {
    // Errors/warnings also go to stderr: cordis's logger level can filter
    // plugin messages at boot, which made startup failures invisible.
    if (level !== 'info') { try { process.stderr.write(`${msg}\n`) } catch { /* ignore */ } }
    const l = ctx.logger?.[level]
    if (typeof l === 'function') l.call(ctx.logger, msg)
  }

  let config: A2AConfig
  try {
    config = validateConfig(rawConfig)
  } catch (err) {
    // Misconfiguration must fail loud at boot.
    throw new ConfigError((err as Error).message)
  }
  if (!config.enabled) { log('info', '[astra-a2a] disabled'); return }
  log('info', `[astra-a2a] config loaded: agentPreset=${config.agentPreset ?? '(default)'} blockTimeoutMs=${config.blockTimeoutMs ?? config.turnTimeoutMs} inboundCwd=${config.inboundCwd ?? '(default)'}`)

  const start = async (c: PluginCtx): Promise<void> => {
    const fetchSvc = (key: string): unknown => {
      // NOTE: every access to `c` must be inside try — cordis proxy's get trap
      // throws "cannot get property without inject" for undeclared services,
      // so even `c[key]` (not just `c.get(key)`) can throw.
      try {
        const direct = (c as Record<string, unknown>)[key]
        if (direct !== undefined) return direct
        if (typeof c.get !== 'function') return undefined
        return c.get(key)
      } catch {
        // Treat any cordis "without inject" / resolution error as absent.
        return undefined
      }
    }

    const webServer = (fetchSvc('webServer') ?? c.webServer) as WebServerLike | undefined
    if (!webServer) { log('warn', '[astra-a2a] webServer service missing — no routes mounted'); return }

    const endpointPath = config.endpointPath ?? DEFAULT_ENDPOINT_PATH
    const advertiseUrl = config.advertiseUrl
    if (advertiseUrl === undefined) {
      throw new Error('[astra-a2a] advertiseUrl is required to advertise the card')
    }
    const advertise = advertiseUrl.replace(/\/+$/, '')

    // Soft-inject the constellation service: when the composition mounts it,
    // this agent's own record (role/owner/device) rides on the card as the
    // formal urn:astra:constellation:v1 extension; otherwise the card ships
    // without extensions and peers keep their configured facts. A registry
    // outage never delays or fails the mount.
    const constellation = optional<ConstellationLike>(fetchSvc('constellation'), 'get')
    let constellationFacts: { role?: string | undefined; owner?: string | undefined; host?: string | undefined } | undefined
    if (constellation !== undefined) {
      if (typeof constellation.ready === 'function') { await constellation.ready().catch(() => undefined) }
      const record = typeof constellation.get === 'function' ? constellation.get(config.agentName ?? '') : undefined
      if (record !== undefined) {
        constellationFacts = {
          role: typeof record.role === 'string' ? record.role : undefined,
          owner: typeof record.owner === 'string' ? record.owner : undefined,
          host: typeof record.host === 'string' ? record.host : undefined,
        }
      }
    }

    const card = buildAgentCard({
      name: config.agentName ?? 'DSH Agent',
      description: config.agentDescription ?? 'Astra Harness agent exposed over A2A v1.0',
      version: config.agentVersion ?? '0.1.0',
      advertiseUrl: advertise,
      endpointPath,
      skills: [] as AgentSkillDef[],
      constellation: constellationFacts,
    })

    const presets = optional<AgentPresetsLike>(fetchSvc('agentPresets'), 'resolve')
    const defaultModel = optional<AgentDefaultModelLike>(fetchSvc('agentDefaultModel'), 'currentSelection')
    const inboundCwd = config.inboundCwd ?? `${process.cwd()}/a2a-sessions`
    // Workspace grouping is a harness-side interpretation of the creation
    // payload; the adapter only carries the intent.
    const workspaceTitle = 'A2A Sessions'
    // Durable task registry: identity must survive a restart (A2A §4: the
    // server is the authority on task state), so records live on disk.
    const store = new TaskStore(config.statePath ?? join(dirname(inboundCwd), 'a2a-tasks.json'))

    // The Protocol Host owns session mapping, creation and prompts; the
    // adapter registers a session factory so brand-new inbound sessions carry
    // the preset mount, workspace cwd, model and title they need.
    const host = optional<ProtocolHostLike>(fetchSvc('protocolHost'), 'ensureSession')
    const summarize = (prompt: string, max = 40): string => {
      const text = prompt.replace(/\s+/g, ' ').trim()
      return text.length <= max ? text || '(empty)' : `${text.slice(0, max)}…`
    }
    const sessionFactory = async (firstPrompt?: string): Promise<Record<string, unknown>> => {
      const options: Record<string, unknown> = { cwd: inboundCwd, workspace: workspaceTitle }
      if (config.agentPreset) {
        const preset = presets ? await presets.resolve(config.agentPreset) : undefined
        options.agentPreset = preset?.id ?? config.agentPreset
      }
      const model = defaultModel?.currentSelection()
      if (model?.model && model.provider) {
        options.agentOptions = {
          provider: model.provider,
          model: model.model,
          ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
        }
      }
      if (firstPrompt) options.title = `A2A: ${summarize(firstPrompt)}`
      return options
    }
    const executor = host
      ? new InboundExecutor(host, {
        store,
        createOptions: sessionFactory,
        ...((config.blockTimeoutMs ?? config.turnTimeoutMs) !== undefined
          ? { blockTimeoutMs: config.blockTimeoutMs ?? config.turnTimeoutMs }
          : {}),
      })
      : undefined

    const inbound = resolveInboundPolicy({
      ...(config.inboundAuth === undefined ? {} : { inboundAuth: config.inboundAuth }),
      ...(config.inboundApiKeyEnv === undefined ? {} : { inboundApiKeyEnv: config.inboundApiKeyEnv }),
      ...(config.inboundApiKeys === undefined ? {} : { inboundApiKeys: config.inboundApiKeys }),
    })
    if (inbound.mode === 'off') {
      log('warn', '[astra-a2a] inboundAuth=off — the conversation surface accepts every caller; set inboundAuth=key (and inboundApiKeyEnv) once callers send the bearer')
    } else {
      log('info', `[astra-a2a] inbound auth: mode=${inbound.mode}, keys=${inbound.keys.length}`)
    }

    const server = executor ? new A2AServer({ card, endpointPath, executor, enabled: true, inbound }) : undefined
    const disposers: Array<() => void> = []
    if (server) disposers.push(server.attach(webServer))

    const tools = fetchSvc('tools') as ToolsLike | undefined
    const peerTools: RegisteredTool[] = []
    const peerStatus: PeerStatus[] = []
    if (tools && config.peers?.length) {
      for (const peer of config.peers) {
        if (peer.name === config.agentName) { log('warn', `[astra-a2a] skipping self peer "${peer.name}"`); continue }
        try {
          const regs = await registerPeerTools(tools, {
            peerName: peer.name,
            cardUrl: peer.url,
            ...(peer.bearerToken ? { bearerToken: peer.bearerToken } : {}),
            ...(config.mapSkills === false ? { mapSkills: false } : {}),
          })
          peerTools.push(...regs)
          peerStatus.push({ name: peer.name, url: peer.url, connected: true, tools: regs.map(r => r.name) })
          log('info', `[astra-a2a] peer "${peer.name}" → ${regs.length} tool(s): ${regs.map(r => r.name).join(', ')}`)
        } catch (err) {
          peerStatus.push({ name: peer.name, url: peer.url, connected: false, tools: [], error: (err as Error).message })
          log('warn', `[astra-a2a] peer "${peer.name}" unreachable: ${(err as Error).message}`)
        }
      }
    }

    const getStatus = (): A2AStatus => {
      const tasks = executor ? executor.listTasks() : []
      const working = tasks.filter(t => t.status.state === 'TASK_STATE_WORKING' || t.status.state === 'TASK_STATE_SUBMITTED').length
      return {
        enabled: true,
        endpointPath,
        cardUrl: `${advertise}/.well-known/agent-card.json`,
        advertiseUrl: advertise,
        inboundTasks: { total: tasks.length, working },
        peers: peerStatus,
      }
    }
    disposers.push(attachStatusRoute(webServer, getStatus, inbound))

    // Expose the outbound client as an injectable service so other plugins
    // (an orchestrator, say) send to a peer without reimplementing AgentCard
    // discovery and SSE framing. Built from the same peer table the tool
    // registration used, so a peer the tools can reach is a peer the service
    // can reach — no second list to drift.
    const servicePeers: PeerEntry[] = (config.peers ?? []).map(peer => ({
      name: peer.name,
      url: peer.url,
      ...(peer.bearerToken !== undefined ? { bearerToken: peer.bearerToken } : {}),
      ...(config.blockTimeoutMs !== undefined ? { timeoutMs: config.blockTimeoutMs } : {}),
    }))
    const reflect = (ctx as { reflect?: { provide?: (n: string, v: unknown) => () => void } }).reflect
    // Bind before extracting: a bare `reflect.provide` loses `this` and cordis
    // reads `this.ctx` inside, which crashes the whole plugin startup.
    const provideService = reflect?.provide?.bind(reflect)
    if (typeof provideService === 'function') {
      // The plugin context may not expose the reflection layer (it is absent on
      // some compositions) — when it is, register and dispose with the rest.
      const dispose = provideService(A2A_SERVICE, createA2AService(servicePeers))
      if (typeof dispose === 'function') disposers.push(dispose)
      log('info', `[astra-a2a] service "${A2A_SERVICE}" provided for ${servicePeers.length} peer(s)`)
    }

    log('info', `[astra-a2a] server up: ${endpointPath} (card ${advertise}/.well-known/agent-card.json); peers=${peerStatus.length}, tools=${peerTools.length}`)

    c.effect?.(() => () => {
      for (const d of disposers) { try { d() } catch { /* ignore */ } }
      for (const t of peerTools) { try { t.dispose() } catch { /* ignore */ } }
      void executor?.disposeAll()
    }, 'astra-a2a.dispose')
  }

  // The cordis way: wait for the service we mount routes on, then start.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (c) => {
      void start(c).catch((err) => { const m = `[astra-a2a] startup failed: ${(err as Error).stack || (err as Error).message}`; try { process.stderr.write(m + '\n') } catch {} log('error', m) })
    })
  } else {
    void start(ctx).catch(err => log('error', `[astra-a2a] startup failed: ${(err as Error).message}`))
  }
}
