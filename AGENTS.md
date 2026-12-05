# AGENTS.md

Instructions for coding agents working in this repo.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `tanguyRa/zombie-td`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` and `docs/adr/` at the repo root (plus the existing `DECISIONS.md` log). See `docs/agents/domain.md`.

### Testing

Test commands, worktree and port rules, and the repo's hard rules (determinism, where logic lives, tunables, `DECISIONS.md`). See `docs/agents/testing.md`.
