---
name: implement-ticket
description: "Implement one GitHub-issue ticket in its own git worktree and temp dir, and commit it to the ticket branch. Use when handed an issue number (and a worktree, or verifier findings to fix); creates the worktree itself when run alone."
---

# Implement a ticket

Adapted from Matt Pocock's `implement` skill, for one ticket in one worktree, driven by a coordinator.

You are given: a **ticket** (GitHub issue number), a **worktree** path, a **branch**, a **tmpdir**, a **port**, and sometimes **findings** from the verifier and simplicity reviewer or a **rebase** instruction.

Other agents work on other tickets at the same time, each in its own worktree. To never collide with them:

- **Files**: work only inside your worktree. Edit files under it by absolute path. The main checkout and every other `.worktrees/*` belong to someone else: never edit, build, test or run git in them.
- **Shell**: start every command with `cd <worktree> && export TMPDIR=<tmpdir> &&`, so tests and tools that use the system temp dir (Rust's `std::env::temp_dir()`, Node's `os.tmpdir()`, `mktemp`) write to your private folder, not a shared `/tmp`.
- **Scratch files** you write yourself (notes, logs, captured output) go in `<tmpdir>`, never `/tmp` or the worktree.
- **Ports**: use only the port you were given.

## Running alone

If you were given an issue number but no worktree (the user ran `/implement-ticket <n>` directly), make your own before step 1, from the main checkout:

1. `.claude/skills/implement-tickets/scripts/worktree.sh add issue-<n> <cache dirs from testing.md>`. It prints `worktree=`, `tmpdir=`, `branch=` and `base=`. If it says the worktree exists, another agent may own it: stop and ask the user.
2. Take a port that no other worktree is using: the highest slot in [`docs/agents/testing.md`](../../../docs/agents/testing.md)'s range that `lsof -iTCP:<port> -sTCP:LISTEN` shows free.

Then follow the steps. At the end, leave the worktree and branch in place and tell the user how to merge it (`git merge --ff-only ticket/issue-<n>` from the main checkout) and how to clean up afterwards (`worktree.sh remove issue-<n>`).

## Steps

### 1. Orient

- Fetch the ticket and its parent spec as [`docs/agents/issue-tracker.md`](../../../docs/agents/issue-tracker.md) says ("fetch the relevant ticket"), with its comments and anything it links to (prototypes, research notes).
- Read `AGENTS.md`, [`docs/agents/testing.md`](../../../docs/agents/testing.md), and the domain docs as [`docs/agents/domain.md`](../../../docs/agents/domain.md) says: `CONTEXT.md` vocabulary, ADRs and `DECISIONS.md` sections in the area you touch. Name things with the glossary's terms; surface any conflict with an ADR or decision in your report.
- `git -C <worktree> log --oneline -5` and `git status`: confirm you are on the given branch.

Done when: you can state the ticket's acceptance criteria and which seams the change crosses.

If the ticket is ambiguous in a way that changes the design, or a blocker is not actually done, stop here and return `NEEDS_INPUT` with the question.

### 2. Build it test-first

Build the simplest version that meets the criteria (KISS, `AGENTS.md`). Use the `tdd` skill (`mattpocock-skills:tdd`) at the seams the ticket names or the codebase already tests at: a **tracer bullet** through every layer the ticket touches, red then green, then the next behaviour.

- Run the typechecker and the single test file you are working on after every change, not the full suite.
- Keep to the ticket's scope. Work you notice outside it goes in your report, not in the diff.
- Follow the repo rules in `testing.md` (decision log, data files, determinism, whatever it names). A change to a sim hash follows its "Rules version and golden files".

Done when: every acceptance criterion has a test that was red before your change and is green now, or a stated reason it cannot be tested.

### 3. Prove it

Run, in the worktree, with the port you were given (commands and logging in `testing.md`):

- the **headless suite**;
- every e2e spec you added or changed, in all three browsers, serially;
- the **browser suite** too only when you are running alone or your prompt asks for it: the coordinator runs it once per batch.

Every command must pass. A failure you believe is pre-existing still gets reported with its output; check by running it on the base commit before claiming so. A browser timeout goes through `testing.md`'s "Load flakes" check before you call it either way.

Done when: those runs are green, or you return `BLOCKED` with the failing output.

### 4. Commit

Commit to the ticket branch in the worktree, in the repo's style (`git log --oneline -10`): a plain sentence saying what changed; fix rounds start `Review fix <round>: `. The body ends with a `Refs #<n>` line, then any attribution line the session asks for. The coordinator owns the issue and the branch's fate: leave the issue's labels, assignees and comments as they are, and leave the branch where it is (no merge, no push, no branch switch).

Done when: `git status` in the worktree shows no tracked changes and the commits are on the branch.

## Fix rounds

When given **findings**, fix each blocking finding, adding a test that fails without the fix where the finding is a behaviour bug. Find the cause before you change anything: a test that fails every time is a bug in the product or the test, so check the state it expects (headlessly, through sim-core or sim-wasm, where you can) before you touch timeouts or waits. When a fix changes behaviour, update everything that describes it: `DECISIONS.md` bullets, tooltips, glossary text. Then steps 3 and 4. Answer every finding in your report: fixed (how), or disputed (why, with evidence).

## Rebase

When told to rebase, run `git rebase <target>` in the worktree and resolve conflicts with the `resolving-merge-conflicts` skill (`mattpocock-skills:resolving-merge-conflicts`), keeping both the ticket's intent and the target's changes: in `DECISIONS.md` that usually means keeping both sides' bullets. Rules-version and golden conflicts follow `testing.md`. Then step 3, headless suite only unless told otherwise. Never commit a conflict marker.

Your branch may carry other tickets' commits under yours (a stack). Then list every rebased commit in `COMMITS` as `<old sha> -> <new sha> <subject>`, so the coordinator can move the other tickets' branches.

## Report

Return exactly this, nothing longer than needed:

```
STATUS: DONE | NEEDS_INPUT | BLOCKED
BRANCH: <branch> @ <short sha>
COMMITS: <one line each>
TESTS: <each suite command: pass/fail>
NOTES: <deviations from the ticket, decisions logged, follow-ups spotted; or "none">
QUESTION: <only for NEEDS_INPUT / BLOCKED>
```
