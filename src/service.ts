/**
 * The injectable A2A service.
 *
 * Other plugins acquire the A2A service and call it; they never read this
 * plugin's internals. That is the whole point of the service: a consumer such
 * as an orchestrator needs "send a task to a peer, streaming or not", not a
 * second implementation of AgentCard discovery, JSON-RPC framing and SSE
 * parsing.
 *
 * The service is thin on purpose. Every method delegates to `A2AClient`, so a
 * protocol fix lands once instead of once per consumer.
 */

import { randomUUID } from 'node:crypto'
import type { Message, SendMessageConfiguration, Task } from './protocol.js'
import { MessageRole } from './protocol.js'
import { A2AClient, fetchAgentCard, type ClientOptions, type StreamEvent } from './client.js'

/** Service name other plugins inject. */
export const A2A_SERVICE = 'astra-a2a' as const

export interface SendOptions {
  /** Bearer token for this call, overriding the service default. */
  readonly bearerToken?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

export interface SendResult {
  readonly ok: boolean
  readonly state: string
  readonly taskId?: string | undefined
  readonly text: string
  /** Events observed while streaming; 0 for a non-streaming send. */
  readonly events: number
}

/** What a caller may rely on. Kept structural so a consumer can supply a stub. */
export interface A2AService {
  /** Send one text prompt, non-streaming, and wait for the terminal task. */
  send(peer: string, text: string, options?: SendOptions): Promise<SendResult>
  /**
   * Send one text prompt and report every event as it arrives. A caller that
   * does not need events uses `send`.
   */
  stream(peer: string, text: string, onEvent: (event: StreamEvent) => void, options?: SendOptions): Promise<SendResult>
  /** Read a peer's AgentCard without sending anything. */
  card(peer: string, options?: SendOptions): Promise<{ name: string; url: string; description?: string }>
  /** Current status of one task on a peer. */
  status(peer: string, taskId: string, options?: SendOptions): Promise<Task>
}

export interface PeerEntry {
  /** Logical name the caller uses (and the service routes on). */
  readonly name: string
  /** Base URL or AgentCard URL. */
  readonly url: string
  /** Environment variable holding the bearer token. Preferred over `bearerToken`. */
  readonly bearerTokenEnv?: string | undefined
  /** Literal bearer token. Supported for configs that already resolve one; never logged. */
  readonly bearerToken?: string | undefined
  /** Default timeout for calls to this peer. */
  readonly timeoutMs?: number | undefined
}

export interface Defaults {
  readonly timeoutMs?: number | undefined
  readonly fetchImpl?: typeof fetch | undefined
}

function clientOptionsFor(peer: PeerEntry, defaults: Defaults, override: SendOptions): ClientOptions {
  const tokenEnv = peer.bearerTokenEnv
  const fromEnv = tokenEnv === undefined ? undefined : process.env[tokenEnv]
  return {
    // Environment first: a literal in config is a fallback for deployments that
    // already resolve one, never the preferred home for a secret.
    bearerToken: override.bearerToken
      ?? (fromEnv !== undefined && fromEnv !== '' ? fromEnv : undefined)
      ?? peer.bearerToken,
    timeoutMs: override.timeoutMs ?? peer.timeoutMs ?? defaults.timeoutMs,
    fetchImpl: defaults.fetchImpl,
  }
}

function textMessage(text: string): Message {
  return {
    messageId: randomUUID(),
    role: MessageRole.user,
    parts: [{ kind: 'text', text }],
  }
}

/**
 * Build the service over a fixed peer table.
 *
 * The table is captured, not re-read: a caller must not observe a peer list
 * change mid-turn. Reconfiguration rebuilds the service, which is what a
 * config reload does anyway.
 */
export function createA2AService(peers: readonly PeerEntry[], defaults: Defaults = {}): A2AService {
  const byName = new Map<string, PeerEntry>()
  for (const peer of peers) byName.set(peer.name, peer)

  const peerOrThrow = (name: string): PeerEntry => {
    const found = byName.get(name)
    if (found === undefined) {
      const known = [...byName.keys()].sort().join(', ') || '(none configured)'
      throw new Error(`unknown A2A peer "${name}"; configured peers: ${known}`)
    }
    return found
  }

  const connect = async (peer: PeerEntry, override: SendOptions): Promise<A2AClient> =>
    A2AClient.connect(peer.url, clientOptionsFor(peer, defaults, override))

  const toResult = (task: Task | undefined, text: string, events: number): SendResult => {
    const state = task?.status.state ?? 'TASK_STATE_UNKNOWN'
    return {
      ok: state === 'TASK_STATE_COMPLETED',
      state,
      taskId: task?.id,
      text,
      events,
    }
  }

  return {
    async send(peerName, text, options = {}) {
      const peer = peerOrThrow(peerName)
      const client = await connect(peer, options)
      const { task, text: reply } = await client.sendAndWait(
        textMessage(text),
        { returnImmediately: false } as SendMessageConfiguration,
        { ...(options.signal === undefined ? {} : { signal: options.signal }) },
      )
      return toResult(task, reply, 0)
    },

    async stream(peerName, text, onEvent, options = {}) {
      const peer = peerOrThrow(peerName)
      const client = await connect(peer, options)
      const { task, text: reply, events } = await client.sendMessageStream(
        textMessage(text),
        onEvent,
        undefined,
        { ...(options.signal === undefined ? {} : { signal: options.signal }) },
      )
      return toResult(task, reply, events)
    },

    async card(peerName, options = {}) {
      const peer = peerOrThrow(peerName)
      const card = await fetchAgentCard(peer.url, clientOptionsFor(peer, defaults, options))
      return { name: card.name, url: card.url ?? peer.url, description: card.description }
    },

    async status(peerName, taskId, options = {}) {
      const peer = peerOrThrow(peerName)
      const client = await connect(peer, options)
      return client.getTask(taskId)
    },
  }
}
