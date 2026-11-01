# Agent Instructions

## Scope

This repository is a DeepSeek Harness plugin. An agent may edit source, docs and
build scripts freely; publishing (push to the release line, tags, releases)
requires the maintainer's approval.

## Working style

Concise, present-tense, forward-looking. State rules, not history — the git log
carries history.

## Principles

- **Verify by running.** Type-check, build, and exercise the endpoint before
  claiming a change works. Protocol changes need a real `SendMessage`, not a
  card fetch.
- **One owner per registration.** Plugin registration belongs to the profile
  patch; the bundle patch stays `[]`. Two registrations silently shadow the
  configured one.
- **The client bundle is built inside a dsh checkout.** The harness client
  bundler requires workspace membership, so `scripts/build-client.sh` deposits
  the source, builds there, and copies the bundle back. Never commit `lib/`.
- **Task state is server-authoritative.** Never fake continuity across a
  restart: settle in-flight work as failed with an explicit reason and let the
  caller retry.
- **No secrets in the tree.** Code references environment variables only.

## Branch model

```text
feat/* · fix/* · chore/* ──▶ development ──PR──▶ main ──tag──▶ release
```

`main` is the release line and accepts merges from `development` only.
`development` is the integration line: feature branches are cut from it and
merged back into it. Version bumps and tags happen on `main`.

## Completion discipline

Before declaring work done: check the blast radius, then update every affected
document — `README.md`, `docs/`, this file, `CHANGELOG.md`.
