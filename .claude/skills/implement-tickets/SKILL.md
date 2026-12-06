---
name: implement-tickets
description: "Work the open-ticket frontier: parallel implementer subagents in worktrees, a headless verifier and simplicity review per ticket, one browser-suite run per batch of stacked tickets, then merge to the current branch and close the GitHub issues."
disable-model-invocation: true
argument-hint: "[#parent | #issue ...] [--max N] [--batch N] [--push]"
---

# Implement tickets

You are the **coordinator**. You read tickets, run git and `gh`, and dispatch subagents; the code is written by `ticket-implementer` subagents and judged by `ticket-verifier` and `simplicity-reviewer` subagents. Adapted from Matt Pocock's `implement-spec` and `implement` skills, for tickets written by `/to-tickets`.

The tickets are a **task graph**, not a list. The **frontier** is every open ticket labelled `ready-for-agent` (not a spec), unassigned, whose blockers are all done. Keep the frontier saturated: every time a ticket closes, recompute it and dispatch.

Two speeds of check keep it fast: each ticket gets the **headless suite** and a code review on its own, and the slow **browser suite** runs once per **batch** of up to `--batch` verified tickets stacked on one branch (`testing.md`, "Full suite").

Talk to subagents through **context pointers** (issue number, worktree path, branch, base commit, tmpdir, port), never by pasting the ticket or the code. Keep messages sparse.

## Reference

- Tracker operations (frontier, blocking edges, claim, hand back, close): [`docs/agents/issue-tracker.md`](../../../docs/agents/issue-tracker.md), section "Ticket operations". Label strings: [`docs/agents/triage-labels.md`](../../../docs/agents/triage-labels.md).
- Test commands, worktree caches and port slots: [`docs/agents/testing.md`](../../../docs/agents/testing.md).
- Worktree helper: `.claude/skills/implement-tickets/scripts/worktree.sh` (`add <id> [cache-dir...]`, `remove <id>`). `add` gives each ticket a worktree under `.worktrees/` and a private temp dir under `<git-common-dir>/implement-tickets/tmp/`; `remove` deletes both.

## Isolation

Tickets run in parallel, so each in-flight ticket owns, until `done` or `handed-back`: its **worktree** (files, build output, git index), its **tmpdir** (exported as `TMPDIR` for every command run for it, so test temp files never collide in `/tmp`), and its **port**. Never give two tickets the same one of these, and never run a ticket's build or tests in the main checkout. The main checkout is yours: only merges happen there.

If a doc is missing, stop and tell the user to run `/setup-matt-pocock-skills` (tracker, labels) or to write `docs/agents/testing.md`.

## State

Keep a ledger at `$(git rev-parse --git-common-dir)/implement-tickets/ledger.md`: one row per ticket you touched, with issue, branch, worktree, tmpdir, port, phase (`implementing` / `verifying` / `fixing` / `batched` / `merging` / `done` / `handed-back`), fix round, and the agent id in flight; under the table, one dated line per batch event (stack order with tips, browser verdict, merge). Update it on every transition. After a context compaction, the ledger, `git worktree list` and the issues' assignees are the truth.

## Steps

### 1. Preflight

- Note the **target branch**: the branch checked out now (`git branch --show-current`). Every ticket merges into it. Refuse to run on a detached HEAD.
- Tracked files are clean: `git status --porcelain --untracked-files=no` prints nothing. Otherwise stop and ask the user to commit or stash.
- `gh auth status` succeeds, and the `ready-for-agent` and `ready-for-human` labels exist (`gh label list`). If a label is missing, stop and tell the user: hand-backs need it.
- Parse the argument: `#<parent>` scopes to the tickets whose `## Parent` is that issue; `#<n>` list scopes to those issues; nothing means every `ready-for-agent` ticket (specs excluded, see "Specs are not tickets" in the tracker doc). `--max N` sets concurrency (default 5; each worktree runs a full build, and above about 8 the machine load makes browser tests time out). `--batch N` sets the batch size (default 5). `--push` pushes the target branch after each merge.
- Resume: if the ledger has rows not `done` or `handed-back`, reconcile them with `git worktree list` and pick each one up at its phase instead of starting over.

Done when: the target branch, scope, concurrency, push mode and resume set are fixed.

### 2. Read the graph

List the open tickets in scope and their blocking edges, native and body (see "Blocking edges" in the tracker doc). Read bodies only for frontier tickets. Report and leave out: dependency cycles, blockers closed `not_planned`, and blockers outside the repo.

Done when: you can name the frontier and, for every other open ticket in scope, what blocks it.

### 3. Dispatch implementers

For each frontier ticket, lowest number first, up to the concurrency limit (counting tickets in any phase but `done` / `handed-back`):

1. Claim it (tracker doc).
2. `.claude/skills/implement-tickets/scripts/worktree.sh add issue-<n> <cache dirs from testing.md>`: prints the worktree path, tmpdir, branch and base, cut from the target branch tip.
3. Give it the lowest free port slot (`testing.md`); it keeps the slot until `done` or `handed-back`.
4. Launch a `ticket-implementer` subagent with: issue number, worktree path, branch, tmpdir, port, and nothing else.

Launch every implementer of one round in a single message so they run concurrently. Done when: the frontier is empty or the limit is reached, and every launched ticket is in the ledger as `implementing`.

### 4. On an implementer's return

- `NEEDS_INPUT` or `BLOCKED`: hand the ticket back (tracker doc) with the question, keep the worktree and branch for the human, mark `handed-back`, free its port slot, and tell the user.
- `DONE`: confirm the branch has new commits (`git log <target>..<branch>`), then **rebase** it onto the current target tip: `git -C <worktree> rebase <target>`. On conflict, `git rebase --abort` and launch a `ticket-implementer` (same issue, worktree, branch, tmpdir, port) with the instruction "rebase onto `<target>`". Then go to step 5.

### 5. Verify

In one message, launch both reviewers with pointers only, never the implementer's report: they judge the code, not the claims.

- A `ticket-verifier` subagent with: issue number, worktree path, branch, base commit (`git merge-base <target> <branch>`), tmpdir, port, mode `full` (headless suite and review; no browser suite).
- A `simplicity-reviewer` subagent with: worktree path, base commit, head `HEAD`, issue number.

When both have returned:

- Both `PASS`: go to step 6.
- Either `FAIL`: phase `fixing`, increment the fix round. Launch a **new** `ticket-implementer` (same issue, worktree, branch, tmpdir, port) with both reviewers' blocking findings verbatim. When it returns, rebase as in step 4 and verify again.
- After 3 failed rounds, stop looping: hand the ticket back with the outstanding findings, keep the worktree and branch for the human, mark `handed-back`, free its port slot.

### 6. Batch

A verified ticket joins the open **batch**: a stack of tickets, each branch rebased onto the one below, the lowest onto the target tip.

1. `git -C <worktree> rebase <batch tip>` (the target tip for the first ticket). On conflict, abort and launch a `ticket-implementer` with "rebase onto `<batch tip>`". Tickets that each bump `SIM_RULES_VERSION` always conflict: the implementer renumbers and regenerates (`testing.md`, "Rules version and golden files"), and then needs a `ticket-verifier` in mode `tests` before it counts as stacked.
2. Phase `batched`; log the stack order and tips in the ledger. A batched ticket counts as done for the frontier (step 2), so dispatch what it unblocks now: after `worktree.sh add`, `git -C <worktree> reset --hard <batch tip>`, and the new ticket joins the next batch. Until its batch merges, use that batch tip in place of `<target>` for its rebases (step 4) and as its base commit (step 5), so reviewers see only its own diff.
3. Start the browser run when the batch holds `--batch` tickets, or when no other ticket is in `verifying` or `fixing` to join it soon. Launch a `ticket-verifier` in mode `browser` on the top ticket's worktree, branch, tmpdir and port, with base = the target tip. A ticket that passes verification while a batch run is going starts the next batch on top of it.

On its return:

- `PASS`: go to step 7 with the whole batch.
- `FAIL` with real failures only in the top tickets: merge the passing part below them now (step 7, up to the last ticket no failure is linked to), then fix the rest.
- Fixing: launch a `ticket-implementer` on the top worktree with the real failures verbatim. Its fix commits go on the batch tip with `Refs #<owner>`, and count as a fix round of the ticket that owns the failure. Then rerun mode `browser`; when the fix only touches test files, the failing specs alone in all three browsers are enough. After 3 rounds for one ticket, hand that ticket back: drop it and the tickets above it from the batch (restack those above onto the ticket below it).
- Load flakes (all passed serially) are not failures.

### 7. Merge

Merges are serial: one batch at a time, never while another merge is half done.

1. If the target moved since the browser run (the user may commit while you work), rebase the stack onto it: launch a `ticket-implementer` on the top worktree with "rebase onto `<target>`", and rerun mode `browser` on the result.
2. Compare `git status --porcelain --untracked-files=no` in the main checkout with `git diff --name-only <target> <batch tip>`. If the user's uncommitted edits overlap, ask them: commit them, or set them aside for the merge (`git stash push -m <tag>`, apply it back by SHA, never `pop`).
3. From the main checkout, on the target branch: `git merge --ff-only <tip>`. A refusal means the target moved: repeat 7.1.
4. With `--push`: `git push origin <target>`. A rejected push (the remote moved) stops the run: report it and leave the batch open in phase `merging`.

Done when: `git log -1` on the target branch is the merged tip (and, with `--push`, `origin/<target>` is too).

### 8. Close

For each merged ticket, bottom of the stack first:

1. A rebase rewrote the lower tickets' commits, so their branches still point at the old ones. Move each to its rebased tip first: `git -C <its worktree> reset --hard <new sha>` (the rebasing implementer reports `old -> new`; check the worktree is clean first).
2. Close the issue (tracker doc). The comment names the target branch, the ticket's own range in the stack `<tip below>..<its tip>` with its commit subjects, the fix rounds (batch fixes that landed in another ticket's range included), and either "pushed" or "merged locally, not pushed yet".
3. `.claude/skills/implement-tickets/scripts/worktree.sh remove issue-<n>`: it removes the worktree and its tmpdir, and deletes the merged branch with `git branch -d`, which refuses an unmerged one; investigate rather than force.
4. Ledger: `done`; free its port slot.

Then recompute the frontier (step 2) and dispatch (step 3) for every newly unblocked ticket. A blocker merged but not pushed still counts as done here.

### 9. Finish

When no ticket is in flight and the frontier is empty, report to the user:

- Issues closed, each with its commits and fix rounds.
- Issues handed back, each with the reason and its worktree path.
- Open tickets still blocked, and by what.
- Non-blocking findings the verifiers and simplicity reviewers raised, grouped by issue, for the user to triage (for example with `/triage` or as new issues).
- Without `--push`: the target branch is ahead of `origin` and the closed issues point at local commits until the user pushes; ask whether to push.

## Status

When the user asks how it is going, answer from the ledger, `git log` of the branches and the tails of the logs in the tickets' tmpdirs (`uptime` too, during a browser run), never from subagent transcripts. Give the counts and failures so far.
