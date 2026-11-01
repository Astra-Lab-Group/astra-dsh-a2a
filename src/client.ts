/**
 * A2A outbound client: AgentCard discovery + JSON-RPC calls to a peer.
 *
 * Discovery (§3.1.11): probe `GET {origin}/.well-known/agent-card.json` first,
 * then fall back to the configured path. The peer's advertised interface URL is
 * then used as the JSON-RPC endpoint.
 */

import type { AgentCard, Message, SendMessageConfiguration, SendMessageResponse, Task } from './protocol.js';
import { RPC_ERRORS, TASK_STATES, partsToText, DEFAULT_CARD_PATH } from './protocol.js';

export interface ClientOptions {
  /** Bearer token if the peer requires auth. */
  bearerToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class A2AClientError extends Error {
  constructor(readonly code: number, message: string) { super(message); this.name = 'A2AClientError'; }
}

const normalize = (u: string): string => u.replace(/\/+$/, '');

function originOf(url: string): string {
  const u = new URL(url);
  return u.origin;
}

/** Probe well-known first, then the given path/base (§agent-card discovery). */
export async function fetchAgentCard(baseOrCardUrl: string, options: ClientOptions = {}): Promise<AgentCard> {
  const f = options.fetchImpl ?? fetch;
  const timeout = options.timeoutMs ?? 15_000;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.bearerToken) headers.authorization = `Bearer ${options.bearerToken}`;

  // If it already points at a card file, use it directly.
  const direct = baseOrCardUrl.includes('agent-card.json') || baseOrCardUrl.endsWith('/card');
  const candidates = direct
    ? [baseOrCardUrl]
    : [`${normalize(baseOrCardUrl)}${DEFAULT_CARD_PATH}`, `${normalize(baseOrCardUrl)}/card`, normalize(baseOrCardUrl)];

  let lastErr: unknown;
  for (const url of candidates) {
    try {
      const res = await f(url, { headers, signal: AbortSignal.timeout(timeout) });
      if (!res.ok) { lastErr = new A2AClientError(res.status, `card fetch ${res.status} at ${url}`); continue; }
      const card = (await res.json()) as AgentCard;
      if (card && typeof card.name === 'string' && card.capabilities) {
        // Resolve a usable endpoint: prefer card.url, then first additionalInterface, else origin+default.
        if (!card.url) {
          const iface = card.additionalInterfaces?.[0]?.url;
          (card as { url?: string }).url = iface ?? `${originOf(url)}/a2a/rpc`;
        }
        return card;
      }
      lastErr = new A2AClientError(-1, `invalid agent card at ${url}`);
    } catch (err) { lastErr = err; }
  }
  throw lastErr instanceof Error ? lastErr : new A2AClientError(-1, `unable to fetch agent card from ${baseOrCardUrl}`);
}

export class A2AClient {
  readonly endpointUrl: string;

  private constructor(readonly card: AgentCard, private readonly options: ClientOptions = {}) {
    this.endpointUrl = card.url!;
  }

  static async connect(baseOrCardUrl: string, options: ClientOptions = {}): Promise<A2AClient> {
    const card = await fetchAgentCard(baseOrCardUrl, options);
    return new A2AClient(card, options);
  }

  private async rpcCall<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const f = this.options.fetchImpl ?? fetch;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.bearerToken) headers.authorization = `Bearer ${this.options.bearerToken}`;
    const res = await f(this.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 180_000),
    });
    if (!res.ok) throw new A2AClientError(res.status, `a2a rpc HTTP ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (body.error) throw new A2AClientError(body.error.code, body.error.message);
    return body.result as T;
  }

  sendMessage(message: Message, configuration?: SendMessageConfiguration): Promise<SendMessageResponse> {
    return this.rpcCall<SendMessageResponse>('SendMessage', { message, ...(configuration ? { configuration } : {}) });
  }

  getTask(id: string, historyLength?: number): Promise<Task> {
    return this.rpcCall<Task>('GetTask', { id, ...(historyLength ? { historyLength } : {}) });
  }

  cancelTask(id: string): Promise<Task> {
    return this.rpcCall<Task>('CancelTask', { id });
  }

  /** Send a message and wait for a terminal Task, returning its text reply. */
  async sendAndWait(
    message: Message,
    configuration?: SendMessageConfiguration,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ task?: Task; text: string }> {
    const resp = await this.sendMessage(message, { ...configuration, returnImmediately: false });
    let task = resp.task;
    if (!task) {
      // Server returned a direct Message (no task tracking).
      return { text: partsToText(resp.message?.parts) };
    }
    // Defensive: if blocking returned a non-terminal task, poll GetTask.
    const terminal: ReadonlySet<string> = new Set<string>([TASK_STATES.completed, TASK_STATES.failed, TASK_STATES.canceled, TASK_STATES.rejected]);
    for (let i = 0; i < 600 && !terminal.has(task.status.state); i++) {
      if (opts.signal?.aborted) break;
      await new Promise((r) => setTimeout(r, 500));
      task = await this.getTask(task.id);
    }
    const reply = task.artifacts?.flatMap((a) => a.parts);
    const text = partsToText(reply) || partsToText(task.status.message?.parts);
    if (task.status.state === TASK_STATES.failed) {
      throw new A2AClientError(RPC_ERRORS.taskNotFound, `remote task failed: ${text || task.status.message?.parts?.map((p) => 'text' in p ? p.text : '').join('') || 'no detail'}`);
    }
    return { task, text };
  }
}
