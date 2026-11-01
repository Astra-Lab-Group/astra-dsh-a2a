# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
SemVer.

## [Unreleased]

### Fixed

- A restart during a running turn no longer reports the task as `COMPLETED`:
  plugin teardown cancels live agents, and the settle path used to record the
  empty reply as success. Teardown now leaves in-flight records untouched, so
  boot reconciliation settles them as `FAILED` with an explicit reason.
- A turn that ends with no assistant output settles as `FAILED` instead of
  `COMPLETED`.
- On boot, legacy records that claim completion without a reply or artifact are
  repaired to `FAILED` and notified.

### Changed

- `turnTimeoutMs` is now a **blocking wait budget** (`blockTimeoutMs`), not a
  turn deadline. When it elapses the caller gets the task back in
  `TASK_STATE_WORKING` with `metadata.detached`, the turn keeps running, and its
  terminal state is recorded and pushed when it arrives.
- A turn stopped by `CancelTask` or by the caller disconnecting settles as
  `TASK_STATE_CANCELED` instead of `COMPLETED`/`FAILED`.

## [0.1.0]

### Added

- A2A v1.0 server: `SendMessage`, `SendStreamingMessage` (SSE), `GetTask`,
  `ListTasks`, `CancelTask`, `GetExtendedAgentCard`, AgentCard discovery.
- Inbound execution over `ctx.agents.create/resume` with one session per
  `contextId` and serialised turns.
- Durable task registry (`statePath`) with atomic writes and restart
  reconciliation of in-flight tasks to `FAILED`.
- Push notifications: caller webhook persisted with the task and delivered on
  every terminal transition, including restart reconciliation.
- Outbound peer bridge registering one tool per remote skill.
- WebUI settings panel (client half bundled with the harness bundler).
- Automatic `A2A Sessions` workspace grouping and `reasoningEffort`
  propagation for inbound sessions.
