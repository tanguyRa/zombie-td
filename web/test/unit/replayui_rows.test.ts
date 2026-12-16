// The replay panel's check rows (src/ui/replayui.ts `checkRows`): which row,
// or the final one, a `diverged` error from the Replayer turns red; and its
// verdicts in words (`rejectionText`), in English and French.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { ReplayCheck, VerifyErrorJson } from "../../src/protocol";
import type { RecordView } from "../../src/replay";
import { attemptResultText, checkRows, rejectionText } from "../../src/ui/replayui";
import { REPO } from "./fixtures";

const GOLDEN = JSON.parse(readFileSync(`${REPO}crates/sim-core/tests/fixtures/run_record_golden.json`, "utf8")) as RecordView;
const withEnd = (phase: string): RecordView => ({ ...GOLDEN, end: { ...GOLDEN.end, phase } });
const diverged = (attempt: number, what: string): VerifyErrorJson => ({ error: "diverged", message: "x", attempt, wave: 8, tick: 1, what, record: "a", replay: "b" });
const noChecks: ReplayCheck[] = [];

describe("replay panel check rows", () => {
  const n = GOLDEN.attempts.length;

  for (const phase of ["wave_won", "wave_lost", "match_won"])
    for (const what of ["start_tick", "prep_hash", "end_hash"])
      it(`a ${what} divergence at attempt n marks the final row on a record ending in ${phase}`, () => {
        const { rows, final } = checkRows(withEnd(phase), noChecks, diverged(n, what));
        expect(rows).toHaveLength(n);
        expect(rows.every((r) => r.prep !== "bad" && r.end !== "bad")).toBe(true);
        expect(final).toBe("bad");
      });

  for (const phase of ["prep", "running"])
    it(`a prep divergence at attempt n marks the open attempt's prep on a record ending in ${phase}`, () => {
      const { rows, final } = checkRows(withEnd(phase), noChecks, diverged(n, "prep_hash"));
      expect(rows).toHaveLength(n + 1);
      expect(rows[n].prep).toBe("bad");
      expect(final).toBe("pending");
    });

  it("a divergence inside the record marks its attempt's row, not the final one", () => {
    const { rows, final } = checkRows(GOLDEN, noChecks, diverged(2, "prep_hash"));
    expect(rows[2].prep).toBe("bad");
    expect(final).toBe("pending");
    const e = checkRows(GOLDEN, noChecks, diverged(3, "end_hash"));
    expect(e.rows[3].end).toBe("bad");
    expect(e.final).toBe("pending");
  });

  it("a final hash divergence and a non-divergence error mark the final row", () => {
    expect(checkRows(GOLDEN, noChecks, diverged(n, "final_hash")).final).toBe("bad");
    expect(checkRows(GOLDEN, noChecks, { error: "bad_record", message: "x" }).final).toBe("bad");
    expect(checkRows(GOLDEN, [{ attempt: n, wave: 8, tick: 1, what: "final", hash: "h" }], null).final).toBe("ok");
  });
});

describe("replay verdicts in words", () => {
  const k = 2;
  const e: VerifyErrorJson = { error: "diverged", message: "x", attempt: k, wave: 3, tick: 12345, what: "end_hash", record: "aa", replay: "bb" };

  it("names the attempt (1-based) and what diverged, in English and French", () => {
    expect(rejectionText(e, GOLDEN, "en")).toBe("Diverged at attempt 3 (wave 3), tick 12345: the end hash is bb in the replay, aa in the record.");
    expect(rejectionText(e, GOLDEN, "fr")).toBe("Divergence à la tentative 3 (vague 3), tick 12345 : l'empreinte de fin vaut bb dans la relecture, aa dans l'enregistrement.");
  });
  it("names the end of the record past the last attempt", () => {
    const end = { ...e, attempt: GOLDEN.attempts.length, wave: 8, what: "final_hash" };
    expect(rejectionText(end, GOLDEN, "fr")).toMatch(/^Divergence à la fin de l'enregistrement \(vague 8\), tick 12345 : l'empreinte finale vaut/);
  });
  it("words a rejection from the verifier's tag and fields", () => {
    // The versions are numbers in the verifier's JSON.
    const sim = { error: "sim_version", record: 30, verifier: 31, message: "recorded with sim rules version 30, this verifier runs version 31" } as unknown as VerifyErrorJson;
    expect(rejectionText(sim, GOLDEN, "en")).toBe("Rejected: recorded with sim rules version 30, this verifier runs version 31");
    expect(rejectionText(sim, GOLDEN, "fr")).toBe("Rejetée : enregistrée avec la version 30 des règles, ce vérificateur applique la version 31");
  });
  it("words an illegal action's refusal as the match's refusals do", () => {
    const reason = { error: "card_wrong_phase", card: "grenades", kind: "tactical", phase: "prep" };
    const message = "action 4 (play_card) at tick 120 is illegal: Grenades is a tactical card: it can only be played during a wave, not during prep";
    const ill = { error: "illegal_action", index: 4, tick: 120, action: "play_card", reason, message } as unknown as VerifyErrorJson;
    expect(rejectionText(ill, GOLDEN, "en")).toBe(`Rejected: ${message.replace("play_card", "play card")}`);
    expect(rejectionText(ill, GOLDEN, "fr")).toBe(
      "Rejetée : l'action 4 (jouer une carte) au tick 120 est refusée : Grenades est une carte tactique : elle ne se joue que pendant une vague, pas pendant la préparation",
    );
    // A refusal the catalogue lacks: the verifier's English reason.
    const odd = { ...ill, reason: { error: "something_new" } } as unknown as VerifyErrorJson;
    expect(rejectionText(odd, GOLDEN, "fr")).toBe("Rejetée : l'action 4 (jouer une carte) au tick 120 est refusée : Grenades is a tactical card: it can only be played during a wave, not during prep");
  });
  it("words a stage that ran too long with its phase", () => {
    const e = { error: "too_long", attempt: 0, wave: 1, phase: "prep", ticks: 36001, max: 36000, message: "attempt 0 (wave 1) stayed in prep for 36001 ticks, the limit is 36000" } as unknown as VerifyErrorJson;
    // The attempt numbered from 1, as in a divergence.
    expect(rejectionText(e, GOLDEN, "en")).toBe("Rejected: attempt 1 (wave 1) stayed in prep for 36001 ticks, the limit is 36000");
    expect(rejectionText(e, GOLDEN, "fr")).toBe("Rejetée : la tentative 1 (vague 1) est restée dans la préparation pendant 36001 ticks, la limite est de 36000");
    const run = { ...e, phase: "running", message: "attempt 0 (wave 1) stayed in a wave in progress for 36001 ticks, the limit is 36000" };
    expect(rejectionText(run, GOLDEN, "en")).toBe("Rejected: attempt 1 (wave 1) stayed in a wave in progress for 36001 ticks, the limit is 36000");
  });
  it("words an attempt's result, keeping one the catalogue lacks", () => {
    expect(attemptResultText("won", "fr")).toBe("gagnée");
    expect(attemptResultText("open at the end", "en")).toBe("open at the end");
    // Records are untrusted files: a future or missing result must not throw.
    expect(attemptResultText("timed_out", "fr")).toBe("timed_out");
    expect(attemptResultText(undefined, "fr")).toBe("");
  });
  it("words an unfinished record with its phase", () => {
    const e = { error: "unfinished", phase: "running", wave: 2, message: "the record ends in a wave in progress at wave 2 without being marked abandoned" } as unknown as VerifyErrorJson;
    expect(rejectionText(e, GOLDEN, "en")).toBe(`Rejected: ${e.message}`);
    expect(rejectionText(e, GOLDEN, "fr")).toBe("Rejetée : l'enregistrement se termine pendant une vague en cours à la vague 2 sans être marqué abandonné");
  });
  it("words a limit with what is over it", () => {
    const e = { error: "limit", what: "retries and restarts", value: 65, max: 64, message: "retries and restarts 65 is over the verifier's limit 64" } as unknown as VerifyErrorJson;
    expect(rejectionText(e, GOLDEN, "en")).toBe(`Rejected: ${e.message}`);
    expect(rejectionText(e, GOLDEN, "fr")).toBe("Rejetée : vagues rejouées et parties recommencées : 65, au-delà de la limite du vérificateur (64)");
  });
  it("words an outcome difference, a wave's field and result included", () => {
    const out = (what: string, record: string, replay: string) => ({ error: "outcome", what, record, replay, message: "x" }) as VerifyErrorJson;
    expect(rejectionText(out("wave 3 result", "won", "lost"), GOLDEN, "en")).toBe("Rejected: outcome wave 3 result: record says won, replay gives lost");
    expect(rejectionText(out("wave 3 result", "won", "lost"), GOLDEN, "fr")).toBe("Rejetée : bilan, résultat de la vague 3 : l'enregistrement indique gagnée, la relecture donne perdue");
    expect(rejectionText(out("waves_won", "5", "4"), GOLDEN, "fr")).toBe("Rejetée : bilan, vagues gagnées : l'enregistrement indique 5, la relecture donne 4");
    expect(rejectionText(out("wave number at position 2", "3", "2"), GOLDEN, "fr")).toBe("Rejetée : bilan, numéro de la vague en position 2 : l'enregistrement indique 3, la relecture donne 2");
    expect(rejectionText(out("wave 4 share saved", "0.5", "0.25"), GOLDEN, "fr")).toBe("Rejetée : bilan, part de civils sauvés à la vague 4 : l'enregistrement indique 0.5, la relecture donne 0.25");
    // A what the catalogue lacks stays the verifier's English.
    expect(rejectionText(out("something new", "a", "b"), GOLDEN, "fr")).toBe("Rejetée : bilan, something new : l'enregistrement indique a, la relecture donne b");
  });
  it("shows the verifier's English message for a tag the catalogue lacks", () => {
    const bad: VerifyErrorJson = { error: "bad_record", reason: "abandoned yet won", message: "bad record: abandoned yet won" };
    expect(rejectionText(bad, GOLDEN, "fr")).toBe("Rejetée : bad record: abandoned yet won");
  });
});
