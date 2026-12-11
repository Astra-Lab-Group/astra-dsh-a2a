/**
 * A2A plugin configuration schema + validation.
 *
 * Config lives in the cordis patch `config:` block (dsh-native, same layer as
 * auth-exempt / MCP rows). Validation enforces two safety rules:
 *  1. NO SELF-LOOP: a peer whose URL equals this instance's advertise URL is a
 *     configuration bug (it makes the agent talk to itself) → hard reject.
 *  2. Card/advertise URLs must be http(s) absolute.
 */

export interface PeerConfig {
  readonly name: string
  readonly url: string
  readonly bearerToken?: string | undefined
}

export interface A2AConfig {
  readonly enabled?: boolean | undefined
  /** JSON-RPC endpoint path (default /a2a/rpc). */
  readonly endpointPath?: string | undefined
  /** Base URL this instance advertises in its AgentCard (required when enabled). */
  readonly advertiseUrl?: string | undefined
  readonly agentName?: string | undefined
  readonly agentDescription?: string | undefined
  readonly agentVersion?: string | undefined
  /** Outbound peers (skills become tools). Self-loop rejected. */
  readonly peers?: readonly PeerConfig[] | undefined
  /** Register one tool per peer skill (default true). */
  readonly mapSkills?: boolean | undefined
  /** Agent preset ID for inbound sessions; default: the registry default (deployment `default`). */
  agentPreset?: string | undefined
  /** Inbound session cwd (absolute); default: profile dir + /a2a-sessions. */
  readonly inboundCwd?: string | undefined
  /**
   * Blocking wait budget in ms (default 120000). When it elapses the caller
   * receives the task in WORKING state and the turn keeps running — this is a
   * wait budget, not a turn limit.
   */
  readonly blockTimeoutMs?: number | undefined
  /** Deprecated alias of `blockTimeoutMs`. */
  readonly turnTimeoutMs?: number | undefined
  /** Task registry file (default: profile dir + /a2a-tasks.json). */
  readonly statePath?: string | undefined
  /**
   * Inbound authorisation for the conversation surface (the AgentCard stays public):
   *   off      — no check; migration only, warns at boot
   *   loopback — loopback callers allowed, everyone else needs a key
   *   key      — `Authorization: Bearer <key>` required from every caller
   * Default `off` so an existing deployment keeps working while the caller side is wired.
   */
  readonly inboundAuth?: 'off' | 'loopback' | 'key' | undefined
  /** Environment variable holding the inbound bearer key (preferred over inline keys). */
  readonly inboundApiKeyEnv?: string | undefined
  /** Inline inbound bearer keys; prefer `inboundApiKeyEnv` so the key is not in the config file. */
  readonly inboundApiKeys?: readonly string[] | undefined
}

const absHttp = (u: string): boolean => { try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:' } catch { return false } }
const norm = (u: string): string => u.replace(/\/+$/, '')

export class ConfigError extends Error { constructor(m: string) { super(`astra-a2a: ${m}`); this.name = 'ConfigError' } }

/**
 * Validate config. Returns the normalized config or throws ConfigError.
 * Self-loop peers and malformed URLs fail loud at boot (misconfiguration must
 * not silently become an agent talking to itself).
 */
export function validateConfig(raw: A2AConfig | undefined): A2AConfig {
  const cfg = raw ?? {}
  const enabled = cfg.enabled !== false

  if (enabled) {
    if (!cfg.advertiseUrl) throw new ConfigError('enabled requires advertiseUrl (the public base URL of this instance)')
    if (!absHttp(cfg.advertiseUrl)) throw new ConfigError(`advertiseUrl must be an absolute http(s) URL: ${cfg.advertiseUrl}`)
    if (cfg.endpointPath && !cfg.endpointPath.startsWith('/')) throw new ConfigError('endpointPath must start with "/"')
  }

  const advertise = cfg.advertiseUrl ? norm(cfg.advertiseUrl) : undefined
  const seen = new Set<string>()
  for (const peer of cfg.peers ?? []) {
    if (!peer.name || !peer.url) throw new ConfigError('each peer requires name and url')
    if (!absHttp(peer.url)) throw new ConfigError(`peer "${peer.name}" url must be absolute http(s): ${peer.url}`)
    const peerNorm = norm(peer.url)
    if (advertise && (peerNorm === advertise || peerNorm.startsWith(`${advertise}/`) || advertise.startsWith(`${peerNorm}/`) || norm(peer.url) === norm(cfg.endpointPath ?? ''))) {
      throw new ConfigError(`peer "${peer.name}" points at THIS instance (${peer.url}) — self-loop rejected; remove it`)
    }
    if (seen.has(peer.name)) throw new ConfigError(`duplicate peer name "${peer.name}"`)
    seen.add(peer.name)
  }

  return {
    ...cfg,
    enabled,
    endpointPath: cfg.endpointPath ?? '/a2a/rpc',
    mapSkills: cfg.mapSkills !== false,
    turnTimeoutMs: cfg.turnTimeoutMs ?? 120_000,
  }
}
