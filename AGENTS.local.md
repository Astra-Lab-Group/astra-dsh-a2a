# Local Instructions (private layer — only ≤ L1 remotes)

## Remotes

- `origin` → private Forgejo instance, owner `alrcatraz`, repository
  `astra-dsh-a2a`. Trust level **L1** (private authority, not a mirror).
- No public projection exists; nothing in this repository is copied elsewhere.

## Branch model for this remote

`main` (release line, PR-only) + `development` (integration, direct push
allowed). No `development` on any other remote because no other remote exists.

## Deployment target

- Orchestrator host runs the profile under a systemd **user** unit; the plugin
  is installed from a local checkout, so upgrades are
  `git pull && pnpm build && dsh plugin ... add && systemctl --user restart`.
- Inbound sessions live under the profile directory (`inboundCwd`,
  `statePath`) — never place them on a tmpfs path.

## Credentials

- Forge account and API access: vault entry `Gitea - DS425Plus` (username and
  password; basic auth for the API).
- Never inline tokens into the tree or into commit messages.

## Layer attribution

- Allowlist (may carry instance facts): `AGENTS.local.md`.
- Everything else — source, docs, README, AGENTS.md — stays free of hostnames,
  IPs and paths of this fleet; use `orch.example.internal` style placeholders.
