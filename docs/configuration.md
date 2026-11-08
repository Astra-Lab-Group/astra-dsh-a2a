# Configuration

All configuration lives in the profile's cordis patch (`cordis.patch.yml`) as
one row. Registration is owned by the profile patch; the bundle patch ships
`[]` so a second empty instance never shadows the configured one.

## Row shape

```yaml
- id: astra-a2a
  name: dsh-astra-a2a
  inject:
    - webServer
    - agents
    - agentDefaultModel
    - agentPresets
    - workspaceRegistry
  config:
    enabled: true
    advertiseUrl: http://orch.example.internal:9901
```

### inject

| Service | Needed for |
|:--|:--|
| `webServer` | mounting the JSON-RPC endpoint, card and status routes |
| `agents` | creating/resuming sessions for inbound contexts |
| `agentDefaultModel` | inheriting provider, model and reasoning effort |
| `agentPresets` | mounting the preset (without it sessions have no tools) |
| `workspaceRegistry` | grouping A2A sessions (optional; omit if absent) |

## Fields

| Field | Default | Meaning |
|:--|:--|:--|
| `enabled` | `true` | Mount the server routes and tools |
| `advertiseUrl` | — (required when enabled) | Public base URL advertised in the AgentCard |
| `endpointPath` | `/a2a/rpc` | JSON-RPC path; must start with `/` |
| `agentName` | `dsh-agent` | Card name |
| `agentDescription` | — | Card description |
| `agentVersion` | `0.1.0` | Card version |
| `agentPreset` | harness default | Preset mounted for inbound sessions |
| `inboundCwd` | `<profile dir>/a2a-sessions` | cwd (and workspace path) for inbound sessions |
| `blockTimeoutMs` | `120000` | Blocking wait budget. Elapsing detaches the caller (task stays `WORKING`); it never aborts the turn. `turnTimeoutMs` is a deprecated alias. |
| `statePath` | `<profile dir>/a2a-tasks.json` | Durable task registry file |
| `mapSkills` | `true` | Register one tool per peer skill |
| `peers` | `[]` | Outbound peers: `{name, url, bearerToken?}` |

## Validation rules

* A peer pointing at this instance's `advertiseUrl` is rejected as a **self
  loop** — an agent calling itself is always a configuration error.
* Peer URLs and `advertiseUrl` must be absolute `http(s)` URLs.
* Duplicate peer names are rejected.

## Examples

### Orchestrator with two outbound peers

```yaml
config:
  enabled: true
  advertiseUrl: http://orch-a.example.internal:9901
  agentName: orchid
  agentDescription: DSH orchestrator (A2A v1.0)
  agentPreset: orch-coder
  turnTimeoutMs: 300000
  peers:
    - name: guardian
      url: http://guardian.example.internal:9901/a2a/rpc
    - name: orch-b
      url: http://orch-b.example.internal:9901/a2a/rpc
      bearerToken: ${PEER_TOKEN}
```

### Durable registry on a dedicated volume

```yaml
config:
  statePath: /var/lib/dsh/a2a-tasks.json
```
