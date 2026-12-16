// Refusals and errors in the player's language (ui/errors.ts): every
// sim-core ActionError from its tag and fields, its placement reasons, the
// profile and server error codes, and the English message as sent for
// anything the catalogue doesn't know.
import { describe, expect, it } from "vitest";
import { ProfileError, type ProfileErrorCode } from "../../src/profile/store";
import type { ActionError } from "../../src/protocol";
import { translate } from "../../src/i18n";
import { actionErrorText, deckProblemText, errorText, placementText } from "../../src/ui/errors";

/** Each ActionError variant as sim-wasm throws it (tag, fields and
 *  sim-core's Display message), with its French text. */
const REFUSALS: [ActionError, string][] = [
  [{ error: "wrong_phase", action: "pull_down", phase: "running", message: "pull down is not allowed during a wave in progress" }, "Démolir : impossible pendant une vague en cours"],
  [{ error: "ring_not_loaded", wave: 3, message: "the district of wave 3 is still loading" }, "le quartier de la vague 3 est encore en chargement"],
  [{ error: "not_revealed", building: 12, message: "that building is not in the revealed area" }, "ce bâtiment n'est pas dans la zone révélée"],
  [{ error: "no_such_card", hand_index: 9, message: "that card is no longer in the hand" }, "cette carte n'est plus dans la main"],
  [
    { error: "card_wrong_phase", card: "grenades", kind: "tactical", phase: "prep", message: "grenades is a tactical card: it can only be played during a wave, not during prep" },
    "Grenades est une carte tactique : elle ne se joue que pendant une vague, pas pendant la préparation",
  ],
  [
    { error: "card_wrong_phase", card: "light_fence", kind: "fortification", phase: "running", message: "light_fence is a fortification card: it can only be played during prep, not during a wave in progress" },
    "Clôture légère est une carte de fortification : elle ne se joue que pendant la préparation, pas pendant une vague en cours",
  ],
  [{ error: "not_enough_supply", need: 5, have: 2, message: "needs 5 supply, you have 2" }, "il faut 5 de ravitaillement, vous en avez 2"],
  [{ error: "wrong_target", card: "rifles", expected: "buildings", message: "rifles must target buildings" }, "Fusils doit cibler des bâtiments"],
  [{ error: "too_many_buildings", card: "rifles", max: 3, message: "rifles equips at most 3 buildings" }, "Fusils équipe 3 bâtiments au plus"],
  [{ error: "building_has_card", building: 4, message: "that building already holds a card" }, "ce bâtiment porte déjà une carte"],
  [{ error: "outside_revealed", message: "the target is outside the revealed area" }, "la cible est hors de la zone révélée"],
  [{ error: "mulligan_used", message: "only one mulligan per wave" }, "un seul mulligan par vague"],
  [{ error: "mulligan_after_play", message: "mulligan only before playing a card" }, "le mulligan se fait avant de jouer une carte"],
  [{ error: "empty_hand", message: "the hand is empty" }, "la main est vide"],
  [{ error: "too_many_kept", max: 1, message: "keep at most 1 cards" }, "gardez 1 carte au plus"],
  [{ error: "duplicate_index", hand_index: 0, message: "the same card is listed twice" }, "la même carte est citée deux fois"],
  [{ error: "no_such_structure", placement_id: 7, message: "that structure is gone" }, "cette structure n'existe plus"],
  [{ error: "no_such_fence", fence_id: 7, message: "that fence is gone" }, "cette clôture n'existe plus"],
  [{ error: "nothing_to_repair", fence_id: 7, message: "that structure is not damaged" }, "cette structure n'est pas endommagée"],
  [
    { error: "bad_order", card: "logistics_officer", cards: 3, message: "logistics_officer must put back the top 3 cards of the deck, each once" },
    "Officier logistique doit remettre les 3 cartes du dessus du deck, chacune une fois",
  ],
  [{ error: "not_in_discard", index: 2, message: "that card is not in the discard" }, "cette carte n'est pas dans la défausse"],
  [{ error: "placement", reason: "fence is 420 m, Light fence allows 400 m", message: "fence is 420 m, Light fence allows 400 m" }, "la clôture fait 420 m : Clôture légère en permet 400 m"],
];

/** English: sim-core's wording with the card ids as names. */
const named = (m: string) => m.replace(/^grenades /, "Grenades ").replace(/^light_fence /, "Light fence ").replace(/^rifles /, "Rifles ").replace(/^logistics_officer /, "Logistics officer ");

describe("actionErrorText", () => {
  it("has a French message for every variant, from its tag and fields", () => {
    for (const [e, fr] of REFUSALS) expect(actionErrorText(e, "fr"), e.error).toBe(fr);
  });
  it("says in English what sim-core says, naming the card", () => {
    for (const [e] of REFUSALS) expect(actionErrorText(e, "en"), e.error).toBe(named(e.message));
  });
  it("picks the French plural from the count", () => {
    expect(actionErrorText({ error: "too_many_kept", max: 2, message: "" }, "fr")).toBe("gardez 2 cartes au plus");
    expect(actionErrorText({ error: "too_many_buildings", card: "rifles", max: 1, message: "" }, "fr")).toBe("Fusils équipe 1 bâtiment au plus");
  });
  it("shows the English message as sent for an unknown tag or word", () => {
    expect(actionErrorText({ error: "brand_new", message: "something new" }, "fr")).toBe("something new");
    expect(actionErrorText({ error: "wrong_phase", action: "fly", phase: "prep", message: "fly is not allowed during prep" }, "fr")).toBe("fly is not allowed during prep");
    expect(actionErrorText({ error: "card_wrong_phase", card: "grenades", kind: "tactical", phase: "teatime", message: "as sent" }, "fr")).toBe("as sent");
  });
  it("keeps an unknown card's id", () => {
    expect(actionErrorText({ error: "wrong_target", card: "mystery", expected: "point", message: "" }, "fr")).toBe("mystery doit cibler un point");
  });
});

describe("placementText", () => {
  // sim-core's reasons (match_.rs and sim.rs fence_preview), English and French.
  const REASONS: [string, string][] = [
    ["zone is 160 m, Quarantine zone allows 150 m", "la zone fait 160 m : Zone de quarantaine en permet 150 m"],
    ["corridor is 310 m, Evacuation corridor allows 300 m", "le couloir fait 310 m : Couloir d'évacuation en permet 300 m"],
    ["spike strip is 31 m, Spike strip allows 30 m", "la herse fait 31 m : Herse en permet 30 m"],
    ["fuel ditch is 61 m, Fuel ditch allows 60 m", "la tranchée de carburant fait 61 m : Tranchée de carburant en permet 60 m"],
    ["a spike strip goes on open ground", "la herse se pose en terrain dégagé"],
    ["a fuel ditch goes on open ground", "la tranchée de carburant se pose en terrain dégagé"],
    ["choose at least one point on a fence", "choisissez au moins un point sur une clôture"],
    ["Checkpoint places at most 2 gates", "Poste de contrôle place 2 portes au plus"],
    ["a gate goes on a fence", "une porte se place sur une clôture"],
    ["no room for another soldier", "plus de place pour un autre soldat"],
    ["no room for more soldiers", "plus de place pour d'autres soldats"],
    ["River patrol goes on water", "Patrouille fluviale se place sur l'eau"],
    ["Armored patrol can't stand on a fence, hedge or tree row", "Patrouille blindée ne peut pas se placer sur une clôture, une haie ou une rangée d'arbres"],
    ["Armored patrol can't drive across a wall, fence, hedge or tree row", "Patrouille blindée ne peut pas traverser un mur, une clôture, une haie ou une rangée d'arbres"],
    ["a corridor needs at least two points", "un couloir demande au moins deux points"],
    ["a corridor ends on a safe zone", "un couloir se termine sur une zone sûre"],
    ["a corridor runs on open ground to its safe zone", "un couloir passe en terrain dégagé jusqu'à sa zone sûre"],
    ["no open ground near this point", "aucun terrain dégagé près de ce point"],
    ["choose at least one building", "choisissez au moins un bâtiment"],
    ["the same building is chosen twice", "le même bâtiment est choisi deux fois"],
    ["a fence needs at least two points", "une clôture demande au moins deux points"],
    ["fence points must be finite", "les points de la clôture doivent être finis"],
    ["fence points must be on the map", "les points de la clôture doivent être sur la carte"],
    ["a fence line can be at most 10000 m long as drawn", "une clôture tracée fait 10000 m au plus"],
    ["fences cannot cross water", "une clôture ne peut pas traverser l'eau"],
    ["fences cannot be placed on buildings or the map edge", "une clôture ne se place pas sur les bâtiments ni au bord de la carte"],
  ];
  it("translates every reason sim-core gives, and says it unchanged in English", () => {
    for (const [reason, fr] of REASONS) {
      expect(placementText(reason, "fr")).toBe(fr);
      expect(placementText(reason, "en")).toBe(reason);
    }
  });
  it("shows an unknown reason as sent", () => {
    expect(placementText("the moon is in the way", "fr")).toBe("the moon is in the way");
  });
});

describe("errorText", () => {
  const err = (code: string, message = "as sent", details = {}) => new ProfileError(code as ProfileErrorCode, message, undefined, details);
  // Every code the UI can show: the local profile's (ProfileErrorCode) and
  // the server's refusals.
  const CODES = [
    "conflict", "schema_too_new", "bad_import", "bad_summary", "tier_locked", "no_ticket", "unknown_ticket", "bad_ticket", "unknown_match",
    "not_cleared", "hometown_claimed", "unknown_deck", "illegal_deck", "bad_language", "busy", "bad_blocks", "unknown_block", "storage",
    "too_large", "registration_required", "reauth_required", "bad_guest", "no_password", "unknown_passkey", "unknown_method", "bad_name",
    "name_taken", "passkey_refused", "last_method", "bad_email", "bad_password", "email_taken", "password_refused", "wrong_name", "google_refused",
    "code_refused", "two_factor_locked",
  ];
  it("has a French message for every code, apart from the English one", () => {
    for (const code of CODES) {
      const fr = errorText(err(code), "fr");
      expect(fr, code).not.toBe(errorText(err(code), "en"));
      expect(fr, code).not.toBe("as sent");
    }
  });
  it("fills a rate limit's wait and a refused run's verdict", () => {
    expect(errorText(err("rate_limited", "x", { retryAfter: 125 }), "fr")).toBe("Trop de requêtes : réessayez dans 3 min.");
    expect(errorText(err("rate_limited", "x", { retryAfter: 125 }), "en")).toBe("Too many requests: try again in 3 min.");
    expect(errorText(err("run_refused", "x", { verdict: { message: "diverged" } }), "fr")).toBe("Le serveur n'a pas pu vérifier cette partie : elle ne rapporte rien (diverged).");
    expect(errorText(err("run_refused", "x", { verdict: { message: "diverged" } }), "en")).toBe("The server could not verify this run, so it pays nothing (diverged).");
  });
  it("keeps the English details it can't translate", () => {
    expect(errorText(err("storage", "the profile database was closed"), "en")).toBe("the profile database was closed");
    expect(errorText(err("storage", "the profile database was closed"), "fr")).toBe("Le profil n'a pas pu être lu ou enregistré : the profile database was closed");
  });
  it("shows an unknown code, a refusal without its details or any other error as sent", () => {
    expect(errorText(err("brand_new", "something new"), "fr")).toBe("something new");
    expect(errorText(err("rate_limited", "Too many requests: try again in 2 min."), "fr")).toBe("Too many requests: try again in 2 min.");
    expect(errorText(new Error("boom"), "fr")).toBe("boom");
    expect(errorText("plain", "fr")).toBe("plain");
  });
});

describe("deckProblemText", () => {
  const names = new Map([["c1", "Rifles"]]);
  it("says each deck problem in English as before and in French", () => {
    const cases: [Parameters<typeof deckProblemText>[0], string, string][] = [
      [{ error: "wrong_size", size: 19, expected: 20 }, "a deck has exactly 20 cards, this one has 19", "un deck a exactement 20 cartes, celui-ci en a 19"],
      [{ error: "unknown_card", card: "mystery" }, 'unknown card "mystery"', "carte inconnue « mystery »"],
      [{ error: "too_many_copies", card: "armored_patrol", rarity: "legendary", copies: 2, max: 1 }, '2 copies of "Armored patrol": at most 1 of a legendary card', "2 exemplaires de « Patrouille blindée » : 1 au plus pour une carte légendaire"],
      [{ error: "too_many_copies", card: "mortar", rarity: "uncommon", copies: 3, max: 2 }, '3 copies of "Mortar": at most 2 of a uncommon card', "3 exemplaires de « Mortier » : 2 au plus pour une carte peu commune"],
      [{ error: "too_many_legendaries", count: 3, max: 2 }, "3 legendary cards: at most 2 per deck", "3 cartes légendaires : 2 au plus par deck"],
      [{ error: "not_owned", instanceId: "c9" }, "a card that is not in your collection (c9)", "une carte qui n'est pas dans votre collection (c9)"],
      [{ error: "duplicate_instance", instanceId: "c1" }, "the same card twice (Rifles)", "la même carte deux fois (Rifles)"],
    ];
    for (const [p, en, fr] of cases) {
      expect(deckProblemText(p, names, "en")).toBe(en);
      expect(deckProblemText(p, names, "fr")).toBe(fr);
    }
  });
});

describe("the match's own errors", () => {
  it("counts the refused map blocks with the language's plural", () => {
    expect(translate("error.mapRefused", { n: 1 }, "en")).toBe("Map error: the match refused 1 block (see the console)");
    expect(translate("error.mapRefused", { n: 3 }, "en")).toBe("Map error: the match refused 3 blocks (see the console)");
    expect(translate("error.mapRefused", { n: 1 }, "fr")).toBe("Erreur de carte : la partie a refusé 1 bloc (voir la console)");
    expect(translate("error.mapRefused", { n: 3 }, "fr")).toBe("Erreur de carte : la partie a refusé 3 blocs (voir la console)");
  });
  it("tells the simulation stopping in French", () => {
    expect(translate("error.simStopped", { error: "boom" }, "fr")).toBe("La simulation s'est arrêtée : boom");
  });
});
