---
name: implement-tickets
description: "Work the open-ticket frontier: parallel implementer subagents in worktrees, a verifier per ticket, then merge to the current branch and close the GitHub issue."
disable-model-invocation: true
argument-hint: "[#parent | #issue ...] [--max N] [--push]"
---

# Implement tickets

You are the **coordinator**. You read tickets, run git and `gh`, and dispatch subagents; the code is written by `ticket-implementer` subagents and judged by `ticket-verifier` and `simplicity-reviewer` subagents. Adapted from Matt Pocock's `implement-spec` and `implement` skills, for tickets written by `/to-tickets`.

The tickets are a **task graph**, not a list. The **frontier** is every open ticket labelled `ready-for-agent` (not a spec), unassigned, whose blockers are all done. Keep the frontier saturated: every time a ticket closes, recompute it and dispatch.

Talk to subagents through **context pointers** (issue number, worktree path, branch, base commit, port), never by pasting the ticket or the code. Keep messages sparse.

## Reference

- Tracker operations (frontier, blocking edges, claim, hand back, close): [`docs/agents/issue-tracker.md`](../../../docs/agents/issue-tracker.md), section "Ticket operations". Label strings: [`docs/agents/triage-labels.md`](../../../docs/agents/triage-labels.md).
- Test commands, worktree caches and port slots: [`docs/agents/testing.md`](../../../docs/agents/testing.md).
- Worktree helper: `.claude/skills/implement-tickets/scripts/worktree.sh` (`add <id> [cache-dir...]`, `remove <id>`).

If a doc is missing, stop and tell the user to run `/setup-matt-pocock-skills` (tracker, labels) or to write `docs/agents/testing.md`.

## State

Keep a ledger at `$(git rev-parse --git-common-dir)/implement-tickets/ledger.md`: one row per ticket you touched, with issue, branch, worktree, port, phase (`implementing` / `verifying` / `fixing` / `merging` / `done` / `handed-back`), fix round, and the agent id in flight. Update it on every transition. After a context compaction, the ledger, `git worktree list` and the issues' assignees are the truth.

## Steps

### 1. Preflight

- Note the **target branch**: the branch checked out now (`git branch --show-current`). Every ticket merges into it. Refuse to run on a detached HEAD.
- Tracked files are clean: `git status --porcelain --untracked-files=no` prints nothing. Otherwise stop and ask the user to commit or stash.
- `gh auth status` succeeds, and the `ready-for-agent` and `ready-for-human` labels exist (`gh label list`). If a label is missing, stop and tell the user: hand-backs need it.
- Parse the argument: `#<parent>` scopes to the tickets whose `## Parent` is that issue; `#<n>` list scopes to those issues; nothing means every `ready-for-agent` ticket (specs excluded, see "Specs are not tickets" in the tracker doc). `--max N` sets concurrency (default 3, since each worktree runs a full build). `--push` pushes the target branch after each merge.
- Resume: if the ledger has rows not `done` or `handed-back`, reconcile them with `git worktree list` and pick each one up at its phase instead of starting over.

Done when: the target branch, scope, concurrency, push mode and resume set are fixed.

### 2. Read the graph

List the open tickets in scope and their blocking edges, native and body (see "Blocking edges" in the tracker doc). Read bodies only for frontier tickets. Report and leave out: dependency cycles, blockers closed `not_planned`, and blockers outside the repo.

Done when: you can name the frontier and, for every other open ticket in scope, what blocks it.

### 3. Dispatch implementers

For each frontier ticket, lowest number first, up to the concurrency limit (counting tickets in any phase but `done` / `handed-back`):

1. Claim it (tracker doc).
2. `.claude/skills/implement-tickets/scripts/worktree.sh add issue-<n> <cache dirs from testing.md>`: prints the worktree path, branch and base, cut from the target branch tip.
3. Give it the lowest free port slot (`testing.md`); it keeps the slot until `done` or `handed-back`.
4. Launch a `ticket-implementer` subagent with: issue number, worktree path, branch, port, and nothing else.

Launch every implementer of one round in a single message so they run concurrently. Done when: the frontier is empty or the limit is reached, and every launched ticket is in the ledger as `implementing`.

### 4. On an implementer's return

- `NEEDS_INPUT` or `BLOCKED`: hand the ticket back (tracker doc) with the question, keep the worktree and branch for the human, mark `handed-back`, free its port slot, and tell the user.
- `DONE`: confirm the branch has new commits (`git log <target>..<branch>`), then **rebase** it onto the current target tip: `git -C <worktree> rebase <target>`. On conflict, `git rebase --abort` and launch a `ticket-implementer` (same issue, worktree, branch, port) with the instruction "rebase onto `<target>`". Then go to step 5.

### 5. Verify

In one message, launch both reviewers with pointers only, never the implementer's report: they judge the code, not the claims.

- A `ticket-verifier` subagent with: issue number, worktree path, branch, base commit (`git merge-base <target> <branch>`), port, mode `full`.
- A `simplicity-reviewer` subagent with: worktree path, base commit, head `HEAD`, issue number.

When both have returned:

- Both `PASS`: go to step 6.
- Either `FAIL`: phase `fixing`, increment the fix round. Launch a **new** `ticket-implementer` (same issue, worktree, branch, port) with both reviewers' blocking findings verbatim. When it returns, rebase as in step 4 and verify again.
- After 3 failed rounds, stop looping: hand the ticket back with the outstanding findings, keep the worktree and branch for the human, mark `handed-back`, free its port slot.

### 6. Merge

Merges are serial: one ticket at a time, never while another merge is half done.

1. Rebase the branch onto the target tip again. If the target moved since the verifier's run, launch a `ticket-verifier` in mode `tests` and wait for `PASS` (a `FAIL` goes back to step 5's fix loop).
2. From the main checkout, on the target branch: `git merge --ff-only <branch>`. A refusal means the target moved: repeat 6.1.
3. With `--push`: `git push origin <target>`. A rejected push (the remote moved) stops the run: report it and leave the ticket open in phase `merging`.

Done when: `git log -1` on the target branch is the ticket branch tip (and, with `--push`, `origin/<target>` is too).

### 7. Close

1. Close the issue (tracker doc). The comment names the target branch, the merged range `<old tip>..<new tip>` with its commit subjects, the fix rounds, and either "pushed" or "merged locally, not pushed yet".
2. `.claude/skills/implement-tickets/scripts/worktree.sh remove issue-<n>`: it deletes the merged branch with `git branch -d`, which refuses an unmerged one; investigate rather than force.
3. Ledger: `done`; free its port slot.
4. Recompute the frontier (step 2) and dispatch (step 3) for every newly unblocked ticket. A blocker merged but not pushed still counts as done here.

### 8. Finish

When no ticket is in flight and the frontier is empty, report to the user:

- Issues closed, each with its commits and fix rounds.
- Issues handed back, each with the reason and its worktree path.
- Open tickets still blocked, and by what.
- Non-blocking findings the verifiers and simplicity reviewers raised, grouped by issue, for the user to triage (for example with `/triage` or as new issues).
- Without `--push`: the target branch is ahead of `origin` and the closed issues point at local commits until the user pushes.
