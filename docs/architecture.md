# Architecture

## Layers

```text
A2A peer ──HTTP/JSON-RPC──▶ server.ts ──▶ executor.ts ──▶ dsh agent (session)
                                │              │
                                │              ├─▶ store.ts   (durable task records)
                                │              └─▶ webhook    (push notifications)
                                └─▶ card.ts / panel.ts (discovery, status)

dsh agent ──tools.ts──▶ client.ts ──HTTP/JSON-RPC──▶ remote A2A peer
```

## Module map

| File | Responsibility |
|:--|:--|
| `src/index.ts` | Plugin entry: validate config, probe harness services, build the card, mount routes, register outbound tools, expose status |
| `src/server.ts` | JSON-RPC dispatch, SSE streaming, push-notification config methods |
| `src/executor.ts` | Inbound execution: context → agent lifecycle, per-context turn serialisation, task registry, restart reconciliation, webhook delivery |
| `src/store.ts` | Durable task records (atomic JSON write, 500-record bound) |
| `src/protocol.ts` | A2A v1.0 vocabulary: PascalCase method names, task states, message/part helpers |
| `src/card.ts` | AgentCard construction |
| `src/panel.ts` | `/a2a/status` route for the WebUI panel |
| `src/tools.ts` | Outbound tool registration per peer skill |
| `src/client.ts` | Outbound JSON-RPC client |
| `src/config.ts` | Config schema, validation (self-loop rejection, URL checks) |
| `ui/` | Client half — the WebUI settings page (bundled by the harness bundler) |

## Inbound flow

1. `POST /a2a/rpc` with `SendMessage` (or SSE via `SendStreamingMessage`).
2. The executor derives `contextId` (caller-supplied or generated) and creates a
   task record in state `TASK_STATE_WORKING`, persisting it immediately.
3. `contextId` maps to exactly one harness session named `a2a-<contextId>`,
   created with `ctx.agents.create()` (or `resume()` when the session exists),
   cwd `inboundCwd`, and the configured `agentPreset`.
4. Turns are serialised per context (one at a time, in order).
5. The assistant reply becomes the task artifact; the record settles as
   `TASK_STATE_COMPLETED` or `TASK_STATE_FAILED` and is persisted again.

## Task lifecycle and restart semantics

```text
SUBMITTED ─▶ WORKING ─┬─▶ COMPLETED
                      ├─▶ FAILED
                      └─▶ CANCELED
```

* **A turn has no deadline.** `blockTimeoutMs` (formerly `turnTimeoutMs`) bounds
  only how long a blocking caller waits: when it elapses the caller receives the
  task in `TASK_STATE_WORKING` with `metadata.detached = true`, the turn keeps
  running, and its eventual settle updates the record and fires the webhook.
  Truncating the work instead would make the record lie.
* Cancellation is external and explicit: `CancelTask`, or the caller
  disconnecting (request abort). Both settle the task as `TASK_STATE_CANCELED`,
  never `FAILED` — a cancelled turn may have produced partial work.
* **A shutdown is an interruption, not a result.** Plugin teardown cancels live
  agents, which makes `whenIdle()` resolve; settling there would record an empty
  reply as `COMPLETED`. Teardown therefore leaves records untouched, and boot
  reconciliation settles them as `FAILED` with the restart reason.
* **A turn with no assistant text did not succeed.** Empty output settles as
  `FAILED` (`turn ended without assistant output`) rather than `COMPLETED`.
  Boot also repairs legacy records that claimed completion with neither reply
  nor artifact.
* The **server is the authority** on task state, so records live on disk
  (`statePath`). `GetTask` answers after a restart instead of returning 404.
* On boot, any task left in `SUBMITTED`/`WORKING` is settled as
  `TASK_STATE_FAILED` with reason
  `server restarted while this task was in flight`, and the caller's webhook is
  notified. In-flight turns are **not** replayed: `agent.send()` may already
  have produced side effects, so retrying is the caller's decision (same
  `contextId` continues the same session).
* Terminal transitions POST to a registered webhook (best effort, one retry):
  `{kind: "task-status", taskId, contextId, state, reason?, timestamp}`.

## Session grouping

Inbound sessions use `inboundCwd` as their working directory and are attached to
a workspace titled `A2A Sessions`, created on demand via `workspaceRegistry`.
Without this the WebUI lists them as ungrouped even though their cwd matches a
directory. `workspaceRegistry` must be listed in the row's `inject`, otherwise
the service is inaccessible and grouping is silently skipped.

The model selection passed to `create()` carries `agent-default-model`'s
`reasoningEffort` together with provider and model — omitting it makes A2A
sessions fall back to the adapter default while WebUI sessions keep their
explicit choice.

## Outbound flow

Configured peers are discovered through their AgentCards; each peer skill is
registered as a harness tool. Calls go through `client.ts`, which speaks the
same JSON-RPC vocabulary as the server side.

## Client half

`ui/` holds the WebUI settings page source. The harness client bundler
(`packages/client/tsdown.client.ts`) requires the package to be a member of the
dsh workspace, so the bundle is produced inside a dsh checkout
(`scripts/build-client.sh`) and emitted as `lib/client.js`.
