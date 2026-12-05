# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues on `tanguyRa/zombie-td`. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --comments`, filtering comments by `jq` and also fetching labels.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`. If its body has a `## Parent` section, fetch the parent issue the same way: it is the spec.

## Blocking edges

`/to-tickets` records "ticket A is blocked by ticket B" with GitHub's **native issue dependencies**; tickets written without them carry a `## Blocked by` section listing `#<n>` references. Read both:

- Native: `gh api repos/tanguyRa/zombie-td/issues/<n>/dependencies/blocked_by --jq '[.[] | {number, state, state_reason}]'`.
- Body: every `#<n>` under the `## Blocked by` heading ("None" means no blockers).

A blocker counts as done when it is closed with `state_reason` `completed`. A blocker closed `not_planned` leaves the ticket blocked: report it to the user rather than guessing.

## Ticket operations (used by `/implement-tickets`)

- **Ticket id**: `issue-<n>`. Branch `ticket/issue-<n>`, worktree `.worktrees/issue-<n>`.
- **Specs are not tickets**: a spec (written by `/to-spec`) is labelled `ready-for-agent` too, so it can be split by `/to-tickets`. An issue is a spec when its body has a `## User Stories` heading and no `## Parent` heading (the `/to-spec` template), or when another issue names it under `## Parent`. Leave specs out of the frontier; close a spec once all its tickets are closed.
- **Frontier**: `gh issue list --state open --label ready-for-agent --json number,title,body,assignees --limit 200`, keeping issues that are not specs, have no assignee and have every blocker done. Lowest number first.
- **Claim**: `gh issue edit <n> --add-assignee @me`, then comment `Claimed by /implement-tickets on branch ticket/issue-<n>.` Do this before any work on the ticket.
- **Hand back**: comment the reason (question or outstanding findings), then `gh issue edit <n> --remove-label ready-for-agent --add-label ready-for-human --remove-assignee @me`.
- **Close**: `gh issue close <n> --reason completed --comment "<message>"`, the message naming the target branch, the merged commit range, and whether it is pushed.
- Commits for a ticket reference it with a `Refs #<n>` trailer line, so GitHub links them once pushed. Only the coordinator closes issues: commits never say `Closes #<n>`.
