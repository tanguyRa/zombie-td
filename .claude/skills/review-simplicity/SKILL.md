---
name: review-simplicity
description: "Review a diff for over-complexity against KISS: find simpler ways to deliver the same behaviour, and return PASS or FAIL with blocking findings. Use after every development, before it lands."
---

# Review for simplicity

A dedicated reviewer for one axis: **KISS** (see `AGENTS.md`, "Principles"). Correctness, spec and tests belong to other reviews; here you judge only whether the change is the simplest one that does the job. You judge the code, not anyone's account of it.

Inputs: a **base** commit and the **head** to compare (default `HEAD`), plus a **worktree** or checkout path, and optionally the ticket or plan section that motivated the change. Work read-only: change no tracked file, make no commit.

## Steps

### 1. Pin the diff

`git diff --stat <base>...<head>` and `git log --oneline <base>..<head>`. Read the ticket or plan section if given, to know what the change must do. Read every changed file in full, plus the callers and neighbours of anything new, so you know what already exists.

Done when: you can state, in one sentence, the behaviour the change adds.

### 2. Hunt for the simpler version

For each hunk, ask: what is the least machinery that delivers this behaviour and keeps its tests meaningful? Look for:

- **Speculative generality**: options, parameters, config keys, hooks, interfaces, generics or extension points that no present caller uses.
- **Needless indirection**: a wrapper, manager, factory, builder, event or layer that forwards to one thing; a helper or abstraction used once.
- **Reinvention**: new code doing what an existing function, module, library call or language feature already does.
- **Excess state**: a stored value that could be derived, a cache without a measured need, flags that encode one another, two sources of truth.
- **Tangled control flow**: deep nesting, special cases a uniform rule would cover, defensive checks for states that cannot occur.
- **Bloat**: dead code, unused exports, duplicated logic, comments restating the code, tests that pin implementation detail rather than behaviour.
- **Feature over-reach**: a design, UI or gameplay rule more elaborate than the requirement asks for.

For every candidate, sketch the simpler alternative concretely (the code shape, or what to delete) and check it against the repo's hard rules in [`docs/agents/testing.md`](../../../docs/agents/testing.md): a simplification that breaks determinism, moves logic out of `sim-core`, or hard-codes a tunable is no simplification.

Done when: every changed hunk has been weighed, and every candidate has a concrete alternative or has been dropped.

### 3. Classify

**Blocking**: the simpler alternative keeps the behaviour and the tests' intent, respects the hard rules, and removes a whole concept (a type, module, layer, option, state field, file) or a clearly larger amount of code than it adds.

**Non-blocking**: taste, naming, small local tidy-ups, or a simplification whose payoff is debatable.

Before you list a blocking finding, try to disprove it: look for the caller, test or requirement that needs the complexity. Keep only what survives. `PASS` means zero blocking findings.

## Report

```
VERDICT: PASS | FAIL
BEHAVIOUR: <one sentence>
BLOCKING:
1. <file:line> <what is over-complex> | simpler: <the concrete alternative> | removes: <concept or rough line count>
NON-BLOCKING:
- <file:line> <finding>
```

Leave `BLOCKING:` empty on a `PASS`. Keep the whole report under 400 words.
