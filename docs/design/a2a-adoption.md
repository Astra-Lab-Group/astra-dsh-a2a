# A2A adoption of the Protocol Host — design

Status: adopted design (implementation pending)
Scope: how `astra-dsh-a2a` becomes a thin A2A adapter over
`astra-dsh-protocol-host`; what stays, what moves, and which host contract
amendments the move requires. The wire protocol and the module inventory are
described here; the host boundary lives in the astra-harness
`docs/design/protocol-host.md`.

## Baselines

Decided in this order; earlier sources win on conflict:

1. the external A2A protocol specification (wire shapes, task states, AgentCard);
2. the harness capability needs (what a DSH orchestrator must expose to peers);
3. the constellation blueprint (peer discovery, identity);
4. the existing implementation, as reference only — no upstream package exists,
   so nothing here is a compatibility promise to it.

## Module mapping

| Module | Verdict | Notes |
|:--|:--|:--|
| `protocol.ts` | keep | A2A wire shapes and task states |
| `card.ts` | keep | AgentCard assembly |
| `server.ts` | keep | inbound HTTP/SSE transport |
| `inbound-auth.ts` | keep | three-tier inbound auth (off/loopback/key) |
| `client.ts` | keep | outbound peer client |
| `tools.ts` | keep | one tool per peer skill |
| `store.ts` | keep, amended | task records gain `sessionId` (see below) |
| `panel.ts`, `config.ts`, `index.ts` | keep, rewire | settings and mounting against the new executor |
| `executor.ts` | **rewrite** | session orchestration delegates to the Host (below) |
| `service.ts` | keep | outbound `send/stream` never touched the session layer |

## Host contract amendments required

The survey found two gaps in the host contract; both are L2 changes on
`astra-dsh-protocol-host`, landed before this rewrite:

1. **`prompt` returns the turn result.** A2A `SendMessage` must answer with the
   task outcome (reply text, terminal state, artifacts). The contract changes
   from `Promise<void>` to `Promise<TurnResult>`; streaming updates stay on the
   native event plane.
2. **`createSession` accepts a session factory.** Inbound sessions need a
   preset mount, a workspace cwd and a title — knowledge that belongs to the
   adapter. The factory is supplied by the adapter at registration; the Host
   never learns what a preset is (decision A of 2026-11-14).

## Executor rewrite map

| Current executor concern | Goes to |
|:--|:--|
| `sessionIdForContext` + `handles` map | `host.ensureSession` (durable mapping) |
| preset resolution and mount, cwd meta, title | the adapter's session factory |
| default model selection | `host.selectModel` at session creation |
| `runTurn` / `agent.send` / `whenIdle` / `deriveMessages` | `backend.prompt` (returns the turn result) |
| cancel detaches the wait, never aborts | `host.cancel`; abort semantics decided at the backend boundary |
| task records (`TaskRecord`) | stays in `store.ts`; each record now carries `sessionId` |
| restart reconciliation (in-flight → FAILED with reason) | stays in `store.ts` + executor; webhook unchanged |
| push webhook (`notifyTerminal`) | stays in the adapter |
| per-context disposers and halt bookkeeping | stays (the adapter's turn-queue lifecycle stays adapter-side; the harness agent lifecycle itself is the Host backend's) |

## Behaviour decisions

Snapshot of current behaviour, decided explicitly; tests encode the decided
form, not the historical one:

| Behaviour | Decision |
|:--|:--|
| one `contextId` ⇒ one session | keep |
| restart settles in-flight tasks as FAILED with an explicit reason | keep |
| interrupted-turn repair (COMPLETED with no output → FAILED) | keep |
| push webhook on every terminal transition, including restart reconciliation | keep |
| blocking send detaches after `blockTimeoutMs`, never aborts | keep |
| session title = prompt summary (40 chars) | keep |
| session naming `a2a-<contextId>` | **drop** — session ids come from the harness; the mapping is the identity |
| legacy record repair on boot | keep until the first release, then remove |
| session fork / persisted delete | not in the A2A spec; deletion is part of the host contract (`deleteSession`), fork follows with the rewind consumer |

## Storage policy

Task records live in the plugin's own store (existing `store.ts`), retained
until the future session sweeper is designed; that sweeper, not this document,
defines retention and cleanup semantics.

## Migration path

1. Host contract amendments land in `astra-dsh-protocol-host` (docs, tests,
   code — one batch).
2. Characterisation tests: pin the current executor behaviour from a stub
   harness, then rewrite `executor.ts` against the Host; the pin assertions
   are reviewed behaviour-by-behaviour against the table above and kept only
   for the decided rows.
3. `panel`/`config` rewiring; `AGENTS.md` and repository metadata updated in
   the same batch.
4. Live cutover of the two production orchestrators happens with the AH v1
   bundle assembly, not per component.

## Acceptance criteria

- `pnpm test` covers every decided behaviour row.
- No `executor` module imports harness internals beyond the structural slices.
- The store's task records carry `sessionId`; restart reconciliation keeps its
  explicit-reason semantics.
- The repository metadata describes a thin A2A adapter, not a session
  orchestrator.
