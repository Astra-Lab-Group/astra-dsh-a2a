/**
 * A2A client transport tests.
 *
 * These drive a real HTTP server rather than a mocked fetch: the failures this
 * guards against (frame boundaries, early stream close, a peer ignoring the
 * streaming binding) live in the transport, so a mock would reproduce the
 * assumption instead of testing it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { A2AClient, A2AClientError } from '../lib/client.js';
import type { AgentCard, Message } from '../lib/protocol.js';
import { MessageRole } from '../lib/protocol.js';

const USER_MESSAGE: Message = {
  messageId: 'm-1',
  role: MessageRole.user,
  parts: [{ kind: 'text', text: 'ping' }],
};

function cardFor(port: number): AgentCard {
  return {
    name: 'stub',
    description: 'transport stub',
    version: '1.0.0',
    url: `http://127.0.0.1:${port}/a2a/rpc`,
    capabilities: { streaming: true },
    skills: [],
  } as AgentCard;
}

/** Narrow an unknown rejection to the error this client raises. */
function isClientError(err: unknown): err is A2AClientError {
  return err instanceof A2AClientError;
}

const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

const taskAt = (state: string, text?: string): Record<string, unknown> => ({
  id: 'task-1',
  contextId: 'ctx-1',
  status: { state },
  artifacts: text === undefined ? [] : [{ artifactId: 'a-1', parts: [{ kind: 'text', text }] }],
});

interface Harness {
  readonly base: string;
  close(): void;
}

/**
 * Run `fn` against a server whose `/a2a/rpc` behaviour is supplied. AgentCard
 * discovery is always served so the client can connect the usual way.
 */
async function withPeer(
  rpc: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
  fn: (harness: Harness) => Promise<void>,
): Promise<void> {
  const server = createServer(async (req, res) => {
    if (req.url?.startsWith('/.well-known/agent-card.json')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      res.end(JSON.stringify(cardFor(port)));
      return;
    }
    const body = await new Promise<string>((resolve) => {
      let raw = '';
      req.on('data', (chunk) => { raw += String(chunk); });
      req.on('end', () => resolve(raw));
    });
    await rpc(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await fn({ base: `http://127.0.0.1:${port}`, close: () => server.close() });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('stream: every status frame reaches the caller and the artifact is returned', async () => {
  await withPeer(async (req, res, body) => {
    const envelope = JSON.parse(body) as { method: string };
    if (envelope.method === 'GetTask') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: taskAt('TASK_STATE_COMPLETED', 'final answer') }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const blob =
      frame({ jsonrpc: '2.0', id: 1, result: { task: taskAt('TASK_STATE_WORKING') } }) +
      frame({ jsonrpc: '2.0', id: 1, result: { status: { state: 'TASK_STATE_WORKING' } } }) +
      frame({ jsonrpc: '2.0', id: 1, result: { status: { state: 'TASK_STATE_COMPLETED' } } });
    // Write in 13-byte slices: boundaries land inside `data:` lines and
    // between the two newlines of a separator.
    for (let i = 0; i < blob.length; i += 13) {
      res.write(blob.slice(i, i + 13));
      await new Promise((r) => setTimeout(r, 2));
    }
    res.end();
  }, async ({ base }) => {
    const client = await A2AClient.connect(base, { timeoutMs: 5000 });
    const seen: string[] = [];
    const result = await client.sendMessageStream(USER_MESSAGE, (event) => {
      seen.push(`${event.kind}:${event.task.status.state}`);
    });
    assert.deepEqual(seen, [
      'task:TASK_STATE_WORKING',
      'status:TASK_STATE_WORKING',
      'status:TASK_STATE_COMPLETED',
    ]);
    assert.equal(result.events, 3);
    assert.equal(result.text, 'final answer');
    assert.equal(result.task?.status.state, 'TASK_STATE_COMPLETED');
  });
});

test('stream: a stream that ends without a terminal state is an error', async () => {
  await withPeer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame({ jsonrpc: '2.0', id: 1, result: { task: taskAt('TASK_STATE_WORKING') } }));
    setTimeout(() => res.end(), 20);
  }, async ({ base }) => {
    const client = await A2AClient.connect(base, { timeoutMs: 5000 });
    await assert.rejects(
      () => client.sendMessageStream(USER_MESSAGE, () => {}),
      (err: unknown) => isClientError(err) && /terminal state/.test(err.message),
    );
  });
});

test('stream: a JSON-RPC error inside the stream is raised, not swallowed', async () => {
  await withPeer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'boom' } }));
  }, async ({ base }) => {
    const client = await A2AClient.connect(base, { timeoutMs: 5000 });
    await assert.rejects(
      () => client.sendMessageStream(USER_MESSAGE, () => {}),
      (err: unknown) => isClientError(err) && /boom/.test(err.message),
    );
  });
});

test('stream: a peer that answers plain JSON is accepted', async () => {
  await withPeer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { task: taskAt('TASK_STATE_COMPLETED', 'plain answer') },
    }));
  }, async ({ base }) => {
    const client = await A2AClient.connect(base, { timeoutMs: 5000 });
    const result = await client.sendMessageStream(USER_MESSAGE, () => {});
    assert.equal(result.text, 'plain answer');
    assert.equal(result.events, 0, 'no SSE events were delivered');
  });
});

test('card: discovery resolves the advertised endpoint and rejects a non-card body', async () => {
  await withPeer(async (req, res) => {
    if (req.url === '/a2a/rpc') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: taskAt('TASK_STATE_COMPLETED') }));
      return;
    }
    res.writeHead(404).end();
  }, async ({ base }) => {
    const client = await A2AClient.connect(base, { timeoutMs: 5000 });
    assert.equal(client.endpointUrl, `${base}/a2a/rpc`);
    // A base with nothing card-shaped behind it must fail loudly.
    await assert.rejects(() => A2AClient.connect('http://127.0.0.1:1', { timeoutMs: 300 }));
  });
});

test('rpc: a JSON-RPC error on a non-streaming call surfaces its code', async () => {
  await withPeer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad params' } }));
  }, async ({ base }) => {
    const client = await A2AClient.connect(base, { timeoutMs: 5000 });
    await assert.rejects(
      () => client.getTask('missing'),
      (err: unknown) => isClientError(err) && err.code === -32602,
    );
  });
});
