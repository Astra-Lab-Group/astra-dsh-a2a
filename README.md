---
description: "Thin [A2A v1.0](https://a2a-protocol.org/) adapter for [Astra Harness](https://github.com/deepseek-ai/deepseek-harness) agents: a spec-clean server that lets other agents call this one, an..."
kind: "package-reference"
---

# astra-dsh-a2a

English | [中文](README.zh.md)

## Summary


Thin [A2A v1.0](https://a2a-protocol.org/) adapter for [Astra Harness](https://github.com/deepseek-ai/deepseek-harness) agents: a spec-clean server that lets other agents call this one, an outbound bridge that lets it call them, and a WebUI settings panel. Session mapping, creation and prompts live in the `astra-dsh-protocol-host` package of the same distribution; this package owns the wire protocol, task records and push webhooks. Written from the specification rather than forked from an existing plugin.

## Table of Contents

- What it does
- Requirements
- Install
- Minimal configuration
- Development
- Licence

## What it does

| Capability | Detail |
|:--|:--|
| Inbound A2A server | `SendMessage`, `SendStreamingMessage` (SSE), `GetTask`, `ListTasks`, `CancelTask`, `GetExtendedAgentCard`; AgentCard at `/.well-known/agent-card.json` |
| Outbound bridge | One tool per remote peer skill (`a2a_call`-style), peer discovery via AgentCard |
| Durable tasks | Task records survive a restart; in-flight tasks are reconciled to `FAILED` with an explicit reason instead of vanishing |
| Push notifications | Caller-registered webhook (`pushNotificationConfig`) receives every terminal transition, including restart reconciliation |
| Session mapping | One A2A `contextId` ⇔ one harness session (`a2a-<contextId>`), grouped under an `A2A Sessions` workspace |
| WebUI panel | Settings page listing peers and inbound status |

## Requirements

- Astra Harness `0.2.x`
- Node.js 20+ (uses global `fetch`, `AbortSignal.timeout`)
- pnpm for development

## Install

```bash
# host half (server + outbound tools)
dsh plugin --profile <profile> add /path/to/astra-dsh-a2a

# the profile patch owns registration (the bundle patch ships empty `[]`)
# add `- id: astra-a2a` with your config, then restart the profile
dsh --profile <profile> --dump-config | grep -A3 'id: astra-a2a'
```

Full configuration reference: [`docs/configuration.md`](docs/configuration.md). Deployment and troubleshooting: [`docs/operations.md`](docs/operations.md).

## Minimal configuration

```yaml
- id: astra-a2a
  name: astra-dsh-a2a
  inject:
    - webServer
    - agents
    - agentDefaultModel
    - agentPresets
    - workspaceRegistry      # optional: groups A2A sessions into a workspace
  config:
    enabled: true
    advertiseUrl: http://orch.example.internal:9901
    agentPreset: default
```

## Development

```bash
pnpm install
pnpm build          # tsc → lib/
pnpm typecheck
```

The **client half** (WebUI panel) is bundled by the harness's own client bundler, which requires the source to live inside a dsh checkout:

```bash
DSH_SRC=/path/to/dsh ./scripts/build-client.sh
```

See [`docs/architecture.md`](docs/architecture.md) for the module map.

## Licence

MIT — see `LICENSE`.

## Dev Note

Build and test with this repository's standard workflow (`npm run build`, `npm test`); see AGENTS.md for the loop.

## Model Experience

Indirectly, through the a2a_call tools the host registers for remote peers; this package owns their wire protocol, not their prompt surface.

#### KV Cache effect

A tool result appends to the caller's session like any other tool output, so it extends a reusable prefix without rewriting earlier request tokens.

## Known Limitations and Deferred Work

- **No agent directory service** — peers come from configuration, so adding one is a config edit rather than a lookup.
- **A2A v1.0 as implemented** — streaming, tasks, and push cover the specification this package was written against; an extension arrives with the specification.
