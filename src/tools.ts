/**
 * Outbound tools: bridge a peer A2A agent's skills into DSH's tool registry.
 *
 * Three-terminal unification: every surface (TUI / Web / desktop) can call
 * model-facing tools, so exposing outbound A2A as tools covers all three with
 * one mechanism — no per-surface UI work for the core flow.
 *
 * Tool naming: `a2a__<agent>__<skill>` normalized to `[A-Za-z0-9_-]`, ≤64 chars
 * (mirrors dsh-mcp-client's rule). One contextId per calling agent session ⇒
 * multi-call conversations stay continuous with the peer.
 */

import { randomUUID } from 'node:crypto'
import type { AgentCard, AgentSkillDef, Message } from './protocol.js'
import { MessageRole } from './protocol.js'
import { A2AClient, A2AClientError } from './client.js'

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output?: { schema: Record<string, unknown>; render?: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
  execute(args: Record<string, unknown>, exec: { signal?: AbortSignal; agent?: { id?: string } }): Promise<string>
}
export interface ToolsLike {
  register?(definition: ToolDefinition): (() => void) | void
}

function normalizeName(raw: string): string {
  const norm = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
  if (norm.length > 0 && /^[A-Za-z0-9_-]+$/.test(norm)) return norm
  let h = 0
  for (let i = 0; i < raw.length; i++) h = (h * 31 + raw.charCodeAt(i)) >>> 0
  return `_${h.toString(16)}`
}
function skillToolName(agentName: string, skill: AgentSkillDef): string {
  return normalizeName(`a2a__${agentName}__${skill.id}`)
}

export interface RegisteredTool { readonly name: string; readonly peer: string; readonly dispose: () => void }

export interface RegisterPeerOptions {
  readonly peerName: string
  readonly cardUrl: string
  readonly bearerToken?: string | undefined
  readonly timeoutMs?: number | undefined
  /** Register one tool per skill (default true); else one generic tool. */
  readonly mapSkills?: boolean | undefined
  readonly fetchImpl?: typeof fetch | undefined
}

/**
 * Fetch a peer card and register its skills as tools on `ctx.tools`.
 * Returns the registered tool names + disposers, or throws on discovery failure.
 */
export async function registerPeerTools(tools: ToolsLike, opts: RegisterPeerOptions): Promise<RegisteredTool[]> {
  const client = await A2AClient.connect(opts.cardUrl, {
    bearerToken: opts.bearerToken,
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
  })
  const card = client.card
  const skills = card.skills ?? []
  const contextByAgent = new Map<string, string>()
  const contextFor = (agentId: string | undefined): string => {
    const key = agentId ?? '\0fallback'
    let ctxId = contextByAgent.get(key)
    if (ctxId === undefined) { ctxId = `a2a-out-${randomUUID()}`; contextByAgent.set(key, ctxId) }
    return ctxId
  }

  const defs: ToolDefinition[] = []
  if (opts.mapSkills === false || skills.length === 0) {
    defs.push(buildTool(normalizeName(`a2a__${opts.peerName}__agent`), card, { id: 'agent', name: opts.peerName, description: card.description }, client, contextFor))
  } else {
    for (const skill of skills) defs.push(buildTool(skillToolName(opts.peerName, skill), card, skill, client, contextFor))
  }

  const registered: RegisteredTool[] = []
  for (const def of defs) {
    const disposeRaw = tools.register?.(def)
    const dispose = typeof disposeRaw === 'function' ? disposeRaw : () => {}
    registered.push({ name: def.name, peer: opts.peerName, dispose })
  }
  return registered
}

function buildTool(
  name: string,
  card: AgentCard,
  skill: AgentSkillDef,
  client: A2AClient,
  contextFor: (agentId: string | undefined) => string,
): ToolDefinition {
  const description = [
    skill.description,
    `[A2A peer: ${card.name}]`,
    ...(skill.examples?.length ? [`Examples: ${skill.examples.join(' | ')}`] : []),
  ].filter(Boolean).join('\n')

  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The task or instruction to send to the remote agent.' },
      },
      required: ['prompt'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    async execute(args: { prompt?: string }, exec: { signal?: AbortSignal; agent?: { id?: string } }): Promise<string> {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) throw new A2AClientError(RPC_ERRORS_INVALID_PARAMS, 'prompt is required')
      const message: Message = {
        messageId: randomUUID(),
        role: MessageRole.user,
        contextId: contextFor(exec.agent?.id),
        parts: [{ text: prompt }],
      }
      try {
        const { task, text } = await client.sendAndWait(message, {}, { ...(exec.signal === undefined ? {} : { signal: exec.signal }) })
        const state = task?.status.state
        if (state === 'TASK_STATE_INPUT_REQUIRED' || state === 'TASK_STATE_AUTH_REQUIRED') {
          const ask = task?.status.message?.parts?.map(p => ('text' in p ? p.text : '')).filter(Boolean).join('') || ''
          return `Remote agent needs input (${state}): ${ask || 'provide the missing information'}\n[reply: ${text}]`
        }
        return text || '(no text reply)'
      } catch (err) {
        throw new A2AClientError((err as A2AClientError).code ?? -1, `a2a peer "${skill.name}" call failed: ${(err as Error).message}`)
      }
    },
  }
}

const RPC_ERRORS_INVALID_PARAMS = -32602
