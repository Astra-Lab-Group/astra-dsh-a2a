/**
 * WebUI status panel: a JSON status endpoint consumed by the Settings panel.
 *
 * Read-only status (server on/off, endpoint, card URL, peers + tool registration, recent
 * tasks). It is gated by the same inbound policy as the conversation surface, so a remote
 * caller without the bearer learns nothing here either.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { authorizeInbound, type InboundPolicy } from './inbound-auth.js';

interface Route { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }
interface WebServerLike { register(route: Route): () => void }

export interface PeerStatus {
  readonly name: string;
  readonly url: string;
  readonly connected: boolean;
  readonly tools: readonly string[];
  readonly error?: string;
}

export interface A2AStatus {
  readonly enabled: boolean;
  readonly endpointPath: string;
  readonly cardUrl: string;
  readonly advertiseUrl: string;
  readonly inboundTasks: { readonly total: number; readonly working: number };
  readonly peers: readonly PeerStatus[];
}

const STATUS_PATH = '/a2a/status';
/** Attach the status route; returns a disposer. */
export function attachStatusRoute(webServer: WebServerLike, getStatus: () => A2AStatus, inbound: InboundPolicy): () => void {
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    // The status route exposes peers and task counts — same policy as the conversation surface.
    const verdict = authorizeInbound(req, inbound);
    if (!verdict.ok) {
      const denied = JSON.stringify({ error: verdict.message });
      res.writeHead(verdict.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(denied) });
      res.end(denied);
      return;
    }
    const body = JSON.stringify(getStatus());
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };
  const dispose = webServer.register({ kind: 'exact', path: STATUS_PATH, handler });
  return dispose;
}

export { STATUS_PATH as A2A_STATUS_PATH };
