# Golden games

Full games, played headless, that every change must keep playing. Each
`.zt` file here is one game: a header declaring the setup, then the
commands that play it. A runner plays every game, checks the game's
expectations, then verifies the run record it produced with the anti-cheat
verifier (`sim_core::record::replay_with`, the server's), with the setup
the header declares as the expected run. A regression is a game that no
longer plays, no longer meets its expectations, or no longer verifies.

This folder belongs to no test framework: the runners read it.

```
./test.sh fast                                            # every game, native
cargo run --release -p sim-headless -- golden             # the same
cargo run --release -p sim-headless -- golden --game wave1-lost-then-retried
cargo run --release -p sim-headless -- play --script golden/wave1-lost-then-retried.zt --record run.json
cargo test --release -p sim-headless --test golden        # one test per game
```

`golden` prints one line per game, `pass  <game>  ...` or
`FAIL  <game>  <check>: <why>`, and exits 1 if any game failed. The checks:

| Check | Fails when |
|---|---|
| `manifest` | the game's content is not the one in `MANIFEST`, it is not in `MANIFEST`, or a game of `MANIFEST` is gone |
| `parse` | a line doesn't parse, or `game` is not the file's name |
| `setup` | the match can't be built from the header (unknown level or card) |
| `action` | the match refuses an action, a `play` names a card not in hand, or a `step` / `until` doesn't reach its point within the verifier's limits |
| `expectation` | an `expect` line is false |
| `anti-cheat` | the verifier rejects the game's run record |

Errors name the line: `FAIL  my-game  expectation: line 14 (`expect wave == 2`): wave is 1`.

Headless runners count ticks and never wait on wall time.

## The format

One command per line. `#` starts a comment, to the end of the line. Blank
lines are ignored; words are separated by spaces.

### Header

Every header line is required, once, before the first command, so a game
never depends on a default that may change:

| Line | Meaning |
|---|---|
| `game <name>` | the game's name: the file name without `.zt` (lowercase letters, digits, `-`, `_`) |
| `level <name>` | a level of `levels/`, by name (`paris-marais`) |
| `seed <n>` | the match seed (digits) |
| `deck starter` or `deck <id> <id> ...` | the starter deck of `cards.json`, or card ids in setup order (spaces or commas) |
| `multiplier <k>` | the population multiplier (a plain decimal: `0.3`) |

### Commands

| Command | Effect |
|---|---|
| `play <hand index \| card id> buildings <i>,<j>,...` | play a card on buildings (building indices of the level). A card id plays the first card of the hand with that id |
| `start` | start the wave (prep to running) |
| `next` | the next wave's prep (after a won wave) |
| `retry` | retry the current wave from its prep |
| `step <n>` | advance `n` ticks |
| `until wave_end` | advance until the running wave is won or lost (an error outside a running wave) |
| `until prep` | advance until the match is in prep |
| `until tick <n>` | advance until match tick `n` (an error if it is past) |
| `expect <field> <op> <value>` | check the state; the game fails here if it is false |
| `end` | the game ends here: its run record is taken (marked abandoned unless the match is won). The end of the file is an implicit `end`; nothing may follow `end` |

`expect` fields: `phase` (`prep`, `running`, `wave_won`, `wave_lost`,
`match_won`; `==` or `!=` only), `wave` (the current wave), `waves_won`
(won waves so far) and `saved` (the last ended wave's share of its
starting civilians still civilians, a fraction: `0.95`). Operators: `==`,
`!=`, `<`, `<=`, `>`, `>=`.

A `step` or `until` never runs longer than the verifier lets a wave or a
prep last (30 game minutes), nor past its match bound (4 game hours).

## Immutability

- **A committed game is never edited.** `MANIFEST` holds each game's
  content hash (FNV-1a 64 of the file's bytes); the runner fails a game
  whose content differs from its entry. A new behaviour gets a new game.
- **Adding a game:** write `<name>.zt`, check it with `sim-headless play
  --script`, then `sim-headless golden --add-new` appends its hash to
  `MANIFEST` (it never changes an existing line). Commit both. A game not
  in `MANIFEST` fails.
- **Retiring a game:** a game made unplayable by a deliberate rules change
  is moved, unchanged, to `golden/retired/`, in the same commit as the
  change, with one line in `golden/retired/README.md` giving the game and
  the reason. Its `MANIFEST` line stays; retired games are not played but
  must keep their content. A game is never deleted.
