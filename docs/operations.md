# Operations

## Build

```bash
pnpm install
pnpm build          # tsc -p tsconfig.json → lib/
pnpm typecheck
```

`lib/` is a build artifact and is not tracked.

## Install into a profile

```bash
DSH_HOME=~/.dsh dsh plugin --profile <profile> add /path/to/astra-dsh-a2a
# then add the `- id: astra-a2a` row (with config) to the profile patch
dsh --profile <profile> --dump-config | grep -c 'id: astra-a2a'   # must print 1
```

`--dump-config` printing two rows means the bundle patch and the profile patch
both registered it: the empty `config: {}` instance wins and every setting is
ignored. The shipped `cordis.patch.yml` is therefore `[]`.

Restart the profile after configuration changes; dsh reads the tree at boot.

## Verify

```bash
BASE=http://<host>:<port>

# discovery
curl -s $BASE/.well-known/agent-card.json | jq '.name, .capabilities'

# a real turn (blocking)
CTX=$(uuidgen)
curl -s -X POST $BASE/a2a/rpc -H 'Content-Type: application/json' -d "{
  \"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"SendMessage\",
  \"params\":{\"message\":{\"role\":\"ROLE_USER\",\"messageId\":\"m1\",
    \"contextId\":\"$CTX\",\"parts\":[{\"text\":\"Reply with OK\"}]}}}" \
  | jq -r '.result.task.status.state'

# task lookup (after a restart, this must still answer)
curl -s -X POST $BASE/a2a/rpc -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"GetTask","params":{"id":"<taskId>"}}' | jq '.result.status'
```

### Interrupt check (restart while a turn runs)

1. Send a task that genuinely blocks (a long shell command), `returnImmediately`.
2. Restart the profile mid-turn.
3. `GetTask` must answer `TASK_STATE_FAILED` with
   `server restarted while this task was in flight`, and the blocking process
   must be gone. A `COMPLETED` with no artifact is the signature of the old bug:
   teardown cancelling the agent and settling the empty reply as success.

### Detach-on-budget check

1. Set `blockTimeoutMs: 1` in the profile config and restart.
2. Send a normal `SendMessage` (blocking). The response must be a task in
   `TASK_STATE_WORKING` with `metadata.detached = true` — not `FAILED`.
3. Poll `GetTask` for that id: when the turn finishes it must flip to
   `TASK_STATE_COMPLETED` (or `FAILED` for a real model error), and a registered
   webhook must receive that terminal state.
4. Remove the override and restart.

### Restart-recovery check

1. Append a record with `state: "TASK_STATE_WORKING"` (and optionally
   `pushUrl`) to `statePath`.
2. Restart the profile.
3. `GetTask` for that id must return `TASK_STATE_FAILED` with reason
   `server restarted while this task was in flight`; a registered webhook must
   receive the same payload.

Do not create an in-flight task by asking the model to sleep — models often
answer immediately and the task settles as `COMPLETED`, so the restart path is
never exercised.

## Webhook payload

```json
{"kind":"task-status","taskId":"…","contextId":"…",
 "state":"TASK_STATE_FAILED",
 "reason":"server restarted while this task was in flight",
 "timestamp":"2026-01-01T00:00:00.000Z"}
```

Delivery is best effort: 5 s timeout, one retry, failures logged only.

## Troubleshooting

| Symptom | Cause | Fix |
|:--|:--|:--|
| Card 404, plugin row pending | `webServer` missing from `inject` | add the service to `inject` |
| Card 200 but inbound sessions have no tools | `agentPresets` missing / unknown preset id | add `agentPresets`, use an existing preset |
| `--dump-config` shows two rows | bundle patch and profile patch both register | set the bundle patch to `[]` |
| A2A sessions show as ungrouped | workspace never created, or `workspaceRegistry` not injected | inject `workspaceRegistry`; sessions attach on creation |
| A2A sessions always show the top reasoning level | `reasoningEffort` dropped from `agentOptions` | pass it from `agent-default-model.currentSelection()` |
| `GetTask` 404 after a restart | no `statePath` / store not wired | wire the store; check the file exists and is writable |
| `pushNotificationNotSupported` | older build without the push methods | upgrade; card must declare `pushNotifications: true` |
| Client panel absent from the WebUI | `dsh.client` missing from package.json or bundle not built | rebuild the client bundle in a dsh checkout |

## Upgrading

```bash
git pull
pnpm install && pnpm build
dsh plugin --profile <profile> add /path/to/astra-dsh-a2a   # refresh the installed copy
systemctl --user restart <profile service>
```

Existing `statePath` records are loaded on boot; unknown fields are ignored.
