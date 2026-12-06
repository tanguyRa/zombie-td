---
name: verify-ticket
description: "Verify one GitHub-issue ticket branch: run the headless suite (or, in mode browser, the browser suite over a batch) and a two-axis code review (Spec, Standards) of its diff, and return PASS or FAIL with blocking findings."
---

# Verify a ticket

Independent check of a ticket branch before it merges. Adapted from Matt Pocock's `code-review` skill (two axes) plus a test run. You judge the code, not anyone's account of it: you are given pointers only, and the implementer's claims are not among them.

Inputs: **ticket** (GitHub issue number), **worktree** path, **branch**, **base** commit, **tmpdir**, **port**, **mode** (`full`, `tests` or `browser`). Other tickets are tested at the same time in other worktrees. Work read-only: run commands in the worktree with your temp dir (`cd <worktree> && export TMPDIR=<tmpdir> && ...`), keep any scratch files in `<tmpdir>`, never `/tmp`, change no tracked file, make no commit, and only read the issue (no comments, labels or state changes).

## Steps

### 1. Pin the diff

In the worktree: `git rev-parse <base>` resolves, `git diff --stat <base>...HEAD` is non-empty, `git log --oneline <base>..HEAD` lists the commits, and `git status --porcelain --untracked-files=no` is empty. An empty diff, an unresolvable base, or uncommitted tracked changes is an immediate `FAIL` saying which.

### 2. Run the tests

Commands, logging and the load-flake check are in [`docs/agents/testing.md`](../../../docs/agents/testing.md). In the worktree, with the given port, run:

- modes `full` and `tests`: the **headless suite**, plus every e2e spec the diff adds or changes, in all three browsers, serially;
- mode `browser`: the **browser suite** (the batch run, over several stacked tickets), plus any headless command the prompt names.

Record each as pass or fail with the failing tests' names and the relevant output lines. Put each browser failure through the load-flake check. A real failure is blocking; a load flake is not, but report it with its rerun result. For a real failure in mode `browser`, name the ticket whose commits it likely touches (`git log <base>..HEAD -- <file>`).

In modes `tests` and `browser`, stop here and report.

### 3. Spec axis

Fetch the ticket and its parent spec as [`docs/agents/issue-tracker.md`](../../../docs/agents/issue-tracker.md) says ("fetch the relevant ticket"), with comments. Read the full diff. Report:

- (a) acceptance criteria missing or partial;
- (b) behaviour in the diff the ticket did not ask for (scope creep);
- (c) criteria that look implemented but where the implementation is wrong: walk the code path for each criterion with a concrete input, and name it.

Quote the ticket line for each finding. Check that each criterion has a test that would fail without the change.

### 4. Standards axis

Find the repo's documented standards: `AGENTS.md`, `CONTRIBUTING.md` if present, the repo rules in `testing.md`, and the domain docs [`docs/agents/domain.md`](../../../docs/agents/domain.md) points at (`CONTEXT.md` vocabulary, ADRs and `DECISIONS.md` in the touched area). Report every place the diff breaks one, citing the file and the rule. An unflagged contradiction of an ADR or decision is blocking.

Then hunt **bugs** in the changed code: wrong conditions, off-by-one, unhandled error paths, races, state left inconsistent, resource leaks, security holes (injection, unchecked input at a trust boundary), tests that pass without exercising the change. Each one needs a concrete **failure scenario**: inputs or state that produce the wrong result.

Last, the Fowler smell baseline, always judgement calls and overridden by any documented repo standard: Mysterious Name, Duplicated Code, Feature Envy, Data Clumps, Primitive Obsession, Repeated Switches, Shotgun Surgery, Divergent Change, Message Chains, Refused Bequest. Name the smell and quote the hunk. Over-complexity (speculative generality, needless indirection, a simpler design) is the `review-simplicity` skill's axis, run by a separate reviewer.

Skip what tooling already enforces.

### 5. Classify

**Blocking** (the ticket cannot merge):

- any failing test command;
- a missing or wrong acceptance criterion;
- a bug with a concrete failure scenario;
- a break of a documented hard rule;
- an acceptance criterion with no test;
- commits that do not reference the ticket (`Refs #<n>`).

**Non-blocking**: smells, scope creep that is harmless, style, follow-up ideas.

Before you list a blocking finding, try to disprove it: reread the code around it and the tests covering it. Keep only what survives. `PASS` means zero blocking findings.

Done when: every test command has a result, every acceptance criterion has a verdict, and every changed file has been read in full.

## Report

```
VERDICT: PASS | FAIL
MODE: full | tests | browser
TESTS:
- <command>: pass | fail (<failing tests, key output>; load flakes with their reruns)
LOGS: <tmpdir path of the logs>
SPEC:
- <criterion>: met | partial | missing | wrong (<evidence>)
BLOCKING:
1. <file:line> <what is wrong> | scenario: <input/state -> wrong result> | fix: <direction>
NON-BLOCKING:
- <file:line> <finding>
```

Leave `BLOCKING:` empty on a `PASS`. Keep the whole report under 600 words.
