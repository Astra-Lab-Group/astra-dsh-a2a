# A2A adapter on the Protocol Host

Status: implemented
Scope: how `astra-dsh-a2a` serves A2A peers as a thin adapter over
`astra-dsh-protocol-host`. The wire protocol and the module inventory are
described here; the host boundary lives in the astra-harness
`docs/design/protocol-host.md`.

## Baselines

Decided in this order; earlier sources win on conflict:

1. the external A2A protocol specification (wire shapes, task states, AgentCard);
2. the harness capability needs (what a DSH orchestrator must expose to peers);
3. the constellation blueprint (peer discovery, identity);
4. the previous in-package implementation, as reference only — no upstream
   package exists, so nothing here is a compatibility promise to it.

## Division of labour

The adapter carries what is A2A's alone: wire shapes, task records, restart
reconciliation, push webhooks, blocking budgets, the per-context turn queue,
and the creation payload an inbound session needs. The Protocol Host carries
the session layer: identity, mapping, creation, model selection, prompt, cancel,
teardown. The host never learns what a preset or a context id is; the adapter
never holds a session map.

## Module inventory

| Module | Role |
|:--|:--|
| `protocol.ts` | A2A wire shapes and task states |
| `card.ts` | AgentCard assembly |
| `server.ts` | inbound HTTP/SSE transport |
| `inbound-auth.ts` | three-tier inbound auth (off/loopback/key) |
| `client.ts` | outbound peer client |
| `tools.ts` | one tool per peer skill |
| `store.ts` | task records, each carrying the `sessionId` the Host mapped |
| `panel.ts`, `config.ts`, `index.ts` | settings and mounting; `index.ts` builds the per-creation payload |
| `executor.ts` | inbound orchestration over the Host |
| `service.ts` | outbound `send`/`stream`; never touches the session layer |

## Host contract

Two decisions bound the adapter's dependency on the Host:

1. **`prompt` returns the turn result.** A2A `SendMessage` answers with the task
   outcome (reply text, terminal state, artifacts), so the contract is
   `Promise<TurnResult>`; streaming updates stay on the native event plane.
2. **The creation payload rides on `ensureSession`.** Inbound sessions need a
   preset mount, a workspace cwd, a model and a title — knowledge that belongs
   to the adapter. It is passed as the third argument, which the Host consults
   only when no mapping exists; on a resume it is ignored. The Host forwards
   the payload without interpreting it.

Both are structural slices (`ProtocolHostLike`, `TurnResultLike`) declared in
the adapter; it imports no host code.

## Executor over the Host

| Concern | Mechanism |
|:--|:--|
| context id → session | `host.ensureSession` — the durable mapping is the identity; no adapter-side handle map |
| preset resolution and mount, cwd, workspace, title | the payload the adapter passes to `ensureSession`; the Host uses it at creation only |
| default model | the payload's `agentOptions`, from `agentDefaultModel.currentSelection()` |
| turn execution | `host.prompt`; the result's `state` and `replyText` become the task outcome |
| cancellation | `host.cancel`; a blocking send detaches the wait and never aborts the turn |
| task records (`TaskRecord`) | `store.ts`, each carrying `sessionId` |
| restart reconciliation (in-flight → FAILED with reason) | `store.ts` + executor; webhooks unchanged |
| push webhook (`notifyTerminal`) | the adapter, on every terminal transition |
| per-context disposers and halt bookkeeping | the adapter's turn-queue lifecycle; the harness agent lifecycle is the Host backend's |
| session teardown | `host.closeSession` / `host.deleteSession` |

## Behaviour

Decided explicitly; the tests encode the decided form, not the historical one:

| Behaviour | Decision |
|:--|:--|
| one `contextId` ⇒ one session | keep |
| restart settles in-flight tasks as FAILED with an explicit reason | keep |
| interrupted-turn repair (COMPLETED with no output → FAILED) | keep |
| push webhook on every terminal transition, including restart reconciliation | keep |
| blocking send detaches after `blockTimeoutMs`, never aborts | keep |
| session title = prompt summary (40 chars) | keep |
| adapter-chosen session ids (`a2a-<contextId>`) | drop — session ids come from the harness; the mapping is the identity |
| legacy record repair on boot | keep until the first release, then remove |
| session fork / persisted delete | not in the A2A spec; deletion is part of the host contract (`deleteSession`), fork follows with the rewind consumer |

## Storage policy

Task records live in the plugin's own store (`store.ts`); the session mapping
lives in the Host. Retention for task records is decided with the future
session sweeper, which owns those semantics — not this document.

## Non-goals (v1)

- Session fork over A2A; the wire has no method for it.
- Per-peer model overrides beyond the factory's default selection.
- Live cutover of the two production orchestrators: that happens with the AH v1
  bundle assembly, not per component.

## Acceptance criteria

- `pnpm test` covers every decided behaviour row.
- `executor` imports no harness internals; the Host and its result are
  structural slices.
- Store records carry `sessionId`; restart reconciliation keeps its explicit
  reason.
- The repository metadata describes a thin A2A adapter, not a session
  orchestrator.
