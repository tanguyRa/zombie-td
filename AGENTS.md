# AGENTS.md

Instructions for coding agents working in this repo.

## Principles

### KISS: Keep It Stupid Simple

The first code and design principle. Deliver what is asked with the least machinery: the fewest concepts, files, layers, options and lines that meet the requirement and its tests. Start from the plain version (a function before a class, inline code before a single-use helper, a direct data path before an indirection, existing code before new code) and add structure only when a present requirement or a second real caller needs it. Between two designs that work, pick the one a newcomer reads fastest. The same holds for game and UI design: a feature or rule earns its complexity in play.

### Simplicity review

Every development (ticket, plan task, ad-hoc change) gets a dedicated simplicity review before it lands: a separate `simplicity-reviewer` subagent runs the `review-simplicity` skill on the diff, with pointers only (base, head, ticket or plan section), never the implementer's conclusions. Fix its blocking findings and re-review until it returns `PASS`.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `tanguyRa/zombie-td`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` and `docs/adr/` at the repo root (plus the existing `DECISIONS.md` log). See `docs/agents/domain.md`.

### Testing

Test commands, worktree and port rules, and the repo's hard rules (determinism, where logic lives, tunables, `DECISIONS.md`). See `docs/agents/testing.md`.
