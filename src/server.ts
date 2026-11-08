/**
 * A2A inbound server: AgentCard discovery + JSON-RPC 2.0 dispatch (§9) +
 * SSE streaming (§9.4.2 SendStreamingMessage).
 *
 * Routes are registered on `ctx.webServer` (exact paths), so the A2A surface
 * lives on the SAME port as the WebUI — cross-machine callers reach it exactly
 * like the WebUI, under the same trustedHosts fence (no extra port, no extra
 * auth model).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AgentCard, JsonRpcRequest, JsonRpcResponse, Message, SendMessageConfiguration,
} from './protocol.js';
import {
  A2A_METHODS, RPC_ERRORS, TASK_STATES, DEFAULT_CARD_PATH, DEFAULT_CARD_ALT_PATH,
} from './protocol.js';
import type { InboundExecutor } from './executor.js';
import { authorizeInbound, type InboundPolicy } from './inbound-auth.js';

export interface ServerOptions {
  readonly card: AgentCard;
  readonly endpointPath: string;     // JSON-RPC endpoint (POST)
  readonly executor: InboundExecutor;
  readonly enabled: boolean;
  /** Conversation-surface policy; the AgentCard stays public by design. */
  readonly inbound: InboundPolicy;
}

interface Route { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }
interface WebServerLike { register(route: Route): () => void }

const readBody = (req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('astra-a2a: request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
};

export class A2AServer {
  private disposers: Array<() => void> = [];

  constructor(private readonly opts: ServerOptions) {}

  /** Register card + JSON-RPC routes; returns a disposer. */
  attach(webServer: WebServerLike): () => void {
    const { endpointPath } = this.opts;
    const cardPath = DEFAULT_CARD_PATH;
    const cardAlt = DEFAULT_CARD_ALT_PATH;

    this.disposers.push(webServer.register({ kind: 'exact', path: cardPath, handler: (req, res) => this.handleCard(req, res) }));
    this.disposers.push(webServer.register({ kind: 'exact', path: cardAlt, handler: (req, res) => this.handleCard(req, res) }));
    this.disposers.push(webServer.register({ kind: 'exact', path: endpointPath, handler: (req, res) => this.handleRpc(req, res) }));

    return () => this.detach();
  }

  detach(): void {
    for (const d of this.disposers) { try { d(); } catch { /* already gone */ } }
    this.disposers = [];
  }

  private handleCard(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return; }
    sendJson(res, 200, this.opts.card);
  }

  private async handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return; }
    if (!this.opts.enabled) { sendJson(res, 503, { error: 'a2a server disabled' }); return; }
    // Conversation surface: authorised here, in the plugin, so an install that omits any other
    // companion package is still safe. Discovery (the card routes above) stays public.
    const verdict = authorizeInbound(req, this.opts.inbound);
    if (!verdict.ok) { sendJson(res, verdict.status, { error: verdict.message }); return; }

    let payload: JsonRpcRequest;
    try {
      const raw = await readBody(req);
      payload = JSON.parse(raw) as JsonRpcRequest;
    } catch {
      sendJson(res, 200, this.rpcError(null, RPC_ERRORS.parseError, 'Parse error'));
      return;
    }
    const id = payload?.id ?? null;
    if (!payload || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
      sendJson(res, 200, this.rpcError(id, RPC_ERRORS.invalidRequest, 'Invalid Request'));
      return;
    }

    // Streaming method: switch to SSE before dispatch.
    if (payload.method === A2A_METHODS.sendStreamingMessage) {
      await this.handleStream(payload, req, res);
      return;
    }

    try {
      const result = await this.dispatch(payload.method, payload.params ?? {}, req);
      if (result === undefined) {
        sendJson(res, 200, this.rpcError(id, RPC_ERRORS.methodNotFound, `Method not found: ${payload.method}`));
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id, result } satisfies JsonRpcResponse);
    } catch (err) {
      const e = err as { rpcCode?: number; message?: string };
      sendJson(res, 200, this.rpcError(id, e.rpcCode ?? RPC_ERRORS.internalError, e.message ?? 'Internal error'));
    }
  }

  /** Route one JSON-RPC method → executor call. undefined = method not found. */
  private async dispatch(method: string, params: Record<string, unknown>, req: IncomingMessage): Promise<unknown> {
    switch (method) {
      case A2A_METHODS.sendMessage: {
        const message = params.message as Message | undefined;
        if (!message || !Array.isArray(message.parts)) throw rpc(RPC_ERRORS.invalidParams, 'params.message.parts required');
        const configuration = params.configuration as SendMessageConfiguration | undefined;
        return this.opts.executor.execute(message, configuration, abortSignalOf(req));
      }
      case A2A_METHODS.getTask: {
        const id = params.id as string | undefined;
        const rec = this.opts.executor.getTask(id ?? '', params.historyLength as number | undefined);
        if (!rec) throw rpc(RPC_ERRORS.taskNotFound, `Task not found: ${String(id)}`);
        return rec;
      }
      case A2A_METHODS.listTasks:
        return { tasks: this.opts.executor.listTasks() };
      case A2A_METHODS.cancelTask: {
        const id = params.id as string | undefined;
        const rec = this.opts.executor.cancelTask(id ?? '');
        if (!rec) throw rpc(RPC_ERRORS.taskNotFound, `Task not found: ${String(id)}`);
        return rec;
      }
      case A2A_METHODS.getExtendedAgentCard:
        return this.opts.card;
      // Push notifications: a webhook URL is persisted with the task and POSTed
      // on every terminal transition (including boot-time restart settlement).
      case A2A_METHODS.createPushNotificationConfig: {
        const taskId = (params.taskId ?? params.id) as string | undefined;
        const url = (params.pushNotificationConfig as { url?: string } | undefined)?.url;
        if (!taskId || !url) throw rpc(RPC_ERRORS.invalidParams, 'taskId and pushNotificationConfig.url required');
        const saved = this.opts.executor.setPushConfig(taskId, url);
        if (!saved) throw rpc(RPC_ERRORS.taskNotFound, `Task not found: ${String(taskId)}`);
        return saved;
      }
      case A2A_METHODS.getPushNotificationConfig: {
        const taskId = (params.taskId ?? params.id) as string | undefined;
        const saved = this.opts.executor.getPushConfig(taskId ?? '');
        if (!saved) throw rpc(RPC_ERRORS.taskNotFound, `No push notification config for task: ${String(taskId)}`);
        return saved;
      }
      case A2A_METHODS.listPushNotificationConfigs: {
        const taskId = (params.taskId ?? params.id) as string | undefined;
        const saved = this.opts.executor.getPushConfig(taskId ?? '');
        return { configs: saved ? [saved] : [] };
      }
      case A2A_METHODS.deletePushNotificationConfig: {
        const taskId = (params.taskId ?? params.id) as string | undefined;
        if (!this.opts.executor.deletePushConfig(taskId ?? '')) {
          throw rpc(RPC_ERRORS.taskNotFound, `No push notification config for task: ${String(taskId)}`);
        }
        return {};
      }
      case A2A_METHODS.subscribeToTask:
        throw rpc(RPC_ERRORS.unsupportedOperation, 'Subscribe requires the streaming binding; use SendStreamingMessage');
      default:
        return undefined;
    }
  }

  /** SendStreamingMessage: SSE with initial Task then status events until terminal. */
  private async handleStream(payload: JsonRpcRequest, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const id = payload.id ?? null;
    const params = payload.params ?? {};
    const message = params.message as Message | undefined;
    if (!message || !Array.isArray(message.parts)) {
      sendJson(res, 200, this.rpcError(id, RPC_ERRORS.invalidParams, 'params.message.parts required'));
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    const write = (obj: unknown): void => { res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: obj })}\n\n`); };
    try {
      const response = await this.opts.executor.execute(message, { ...(params.configuration as object | undefined), returnImmediately: true } as SendMessageConfiguration, abortSignalOf(req));
      write(response); // initial Task (WORKING)
      const task = response.task;
      if (task) {
        // Poll the record until terminal, emitting status transitions.
        await pollToTerminal(task.id, (status) => write({ status }), this.opts.executor);
      }
    } catch (err) {
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, error: { code: RPC_ERRORS.internalError, message: (err as Error).message } })}\n\n`);
    }
    res.end();
  }

  private rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }
}

function rpc(code: number, message: string): Error & { rpcCode: number } {
  const e = new Error(message) as Error & { rpcCode: number };
  e.rpcCode = code;
  return e;
}

function abortSignalOf(req: IncomingMessage): AbortSignal | undefined {
  const ac = new AbortController();
  req.on('close', () => { if (!resClosed(req)) ac.abort(); });
  return ac.signal;
}
function resClosed(req: IncomingMessage): boolean { return (req as unknown as { destroyed?: boolean }).destroyed === true; }

/** Emit status events for a task until it reaches a terminal state. */
async function pollToTerminal(
  taskId: string,
  emit: (status: unknown) => void,
  executor: InboundExecutor,
): Promise<void> {
  const seen = new Set<string>();
  for (let i = 0; i < 1200; i++) {
    const task = executor.getTask(taskId);
    if (!task) return;
    const key = `${task.status.state}:${task.status.timestamp ?? ''}`;
    if (!seen.has(key)) { seen.add(key); emit(task.status); }
    if (Object.values(TASK_STATES).filter((s) => ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'].includes(s)).includes(task.status.state)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}
