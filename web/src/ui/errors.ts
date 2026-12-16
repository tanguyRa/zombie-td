// Refusals and errors in the player's language, from the stable tags that
// travel with them: a simulation refusal's `error` tag and fields (its
// English `message` is not read, sim-core is never changed for a
// language), a placement reason matched from sim-core's English text, a
// profile or server error's `code`. A tag, code or reason the catalogue
// doesn't know shows the English message as sent.

import cardsJson from "../../../cards.json";
import { language, translate, type Key, type Language } from "../i18n";
import { en } from "../i18n/en";
import { ProfileError } from "../profile/store";
import type { DeckProblem } from "../profile/types";
import type { ActionError } from "../protocol";
import { cardText, type CardDef } from "./cardface";

const CARDS = (cardsJson as unknown as { cards: CardDef[] }).cards;
const BY_ID = new Map(CARDS.map((c) => [c.id, c]));
const BY_NAME = new Map(CARDS.map((c) => [c.name, c]));

const isKey = (k: string): k is Key => Object.hasOwn(en, k);

/** A card's name in `lang` from its id (some refusals name a card by id). */
const nameOfId = (id: string, lang: Language) => {
  const def = BY_ID.get(id);
  return def ? cardText(def, "name", lang)! : id;
};
/** A card's name in `lang` from its English name (placement reasons name it so). */
const nameOfName = (name: string, lang: Language) => {
  const def = BY_NAME.get(name);
  return def ? cardText(def, "name", lang)! : name;
};

/** A sim-core refusal in `lang`, from its tag and fields. Numbers stay as
 *  the core writes them (no grouping). */
export function actionErrorText(e: ActionError, lang: Language = language): string {
  if (e.error === "placement" && typeof e.reason === "string") return placementText(e.reason, lang);
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(e)) if (typeof v === "string" || typeof v === "number") vars[k] = String(v);
  // Every word field must be one the catalogue knows, or the message stays as sent.
  const words: [field: string, prefix: string][] = [
    ["action", "refusal.action."],
    ["phase", "refusal.phase."],
    ["kind", "refusal.kind."],
    ["expected", "refusal.target."],
  ];
  for (const [field, prefix] of words) {
    if (vars[field] === undefined) continue;
    const k = prefix + vars[field];
    if (!isKey(k)) return e.message;
    vars[field] = translate(k, {}, lang);
  }
  if (vars.card !== undefined) vars.card = nameOfId(vars.card, lang);
  // The count a plural form is picked by.
  vars.n = vars.max ?? vars.cards ?? "";
  const key = e.error === "card_wrong_phase" ? `refusal.card_wrong_phase.${e.kind === "tactical" ? "wave" : "prep"}` : `refusal.${e.error}`;
  return isKey(key) ? translate(key, vars, lang) : e.message;
}

/** sim-core's placement reasons (`ActionError::Placement`, and the fence
 *  length query's), by their English text: the groups fill the key's
 *  placeholders (a `card` is a card's English name, a `what` a
 *  `placement.what.*` word). */
const PLACEMENTS: [RegExp, Key][] = [
  [/^(?<what>fence|zone|corridor|spike strip|fuel ditch) is (?<len>\d+) m, (?<card>.+) allows (?<max>\d+) m$/, "placement.tooLong"],
  [/^a (?<what>spike strip|fuel ditch) goes on open ground$/, "placement.trapGround"],
  [/^choose at least one point on a fence$/, "placement.choosePoint"],
  [/^(?<card>.+) places at most (?<n>\d+) gates$/, "placement.maxGates"],
  [/^a gate goes on a fence$/, "placement.gateOnFence"],
  [/^no room for another soldier$/, "placement.noRoomSoldier"],
  [/^no room for more soldiers$/, "placement.noRoomSoldiers"],
  [/^(?<card>.+) goes on water$/, "placement.onWater"],
  [/^(?<card>.+) can't stand on a fence, hedge or tree row$/, "placement.notOnFence"],
  [/^(?<card>.+) can't drive across a wall, fence, hedge or tree row$/, "placement.cantDrive"],
  [/^a corridor needs at least two points$/, "placement.corridorPoints"],
  [/^a corridor ends on a safe zone$/, "placement.corridorEnd"],
  [/^a corridor runs on open ground to its safe zone$/, "placement.corridorGround"],
  [/^no open ground near this point$/, "placement.noOpenGround"],
  [/^choose at least one building$/, "placement.chooseBuilding"],
  [/^the same building is chosen twice$/, "placement.buildingTwice"],
  [/^a fence needs at least two points$/, "placement.fencePoints"],
  [/^fence points must be finite$/, "placement.fenceFinite"],
  [/^fence points must be on the map$/, "placement.fenceOnMap"],
  [/^a fence line can be at most (?<max>\d+) m long as drawn$/, "placement.fenceDrawn"],
  [/^fences cannot cross water$/, "placement.fenceWater"],
  [/^fences cannot be placed on buildings or the map edge$/, "placement.fenceBuildings"],
];

/** A placement reason in `lang`; one it doesn't know, as sent. */
export function placementText(reason: string, lang: Language = language): string {
  for (const [re, key] of PLACEMENTS) {
    const m = re.exec(reason);
    if (!m) continue;
    const vars = { ...m.groups };
    if (vars.card !== undefined) vars.card = nameOfName(vars.card, lang);
    if (vars.what !== undefined) vars.what = translate(`placement.what.${vars.what.replace(" ", "_")}` as Key, {}, lang);
    return translate(key, vars, lang);
  }
  return reason;
}

/** The catalogue key of each profile or server error code. */
const CODES: Record<string, Key> = {
  conflict: "error.conflict",
  schema_too_new: "error.schema_too_new",
  bad_import: "error.bad_import",
  bad_summary: "error.bad_summary",
  tier_locked: "error.tier_locked",
  no_ticket: "error.no_ticket",
  unknown_ticket: "error.unknown_ticket",
  bad_ticket: "error.bad_ticket",
  unknown_match: "error.unknown_match",
  not_cleared: "error.not_cleared",
  hometown_claimed: "error.hometown_claimed",
  unknown_deck: "error.unknown_deck",
  illegal_deck: "error.illegal_deck",
  bad_language: "error.bad_language",
  run_refused: "error.run_refused",
  busy: "error.busy",
  bad_blocks: "error.bad_blocks",
  unknown_block: "error.unknown_block",
  storage: "error.storage",
  too_large: "error.too_large",
  rate_limited: "error.rate_limited",
  registration_required: "error.registration_required",
  reauth_required: "error.reauth_required",
  bad_guest: "error.bad_guest",
  no_password: "error.no_password",
  unknown_passkey: "error.unknown_passkey",
  unknown_method: "error.unknown_method",
  bad_name: "account.badName",
  name_taken: "account.nameTaken",
  passkey_refused: "account.passkeyRefused",
  last_method: "account.lastMethod",
  bad_email: "account.badEmail",
  bad_password: "account.badPassword",
  email_taken: "account.emailTaken",
  password_refused: "account.passwordRefused",
  wrong_name: "account.wrongName",
  google_refused: "account.googleRefused",
  code_refused: "account.codeRefused",
  two_factor_locked: "account.codeLocked",
};

/** Any error for the player, in `lang`: a profile or server error by its
 *  code, anything else (or a code with no entry) by its message as sent. */
export function errorText(e: unknown, lang: Language = language): string {
  const message = e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
  if (!(e instanceof ProfileError) || !Object.hasOwn(CODES, e.code)) return message;
  const code: string = e.code; // the server's codes too
  const { retryAfter, verdict } = e.details;
  if ((code === "rate_limited" && retryAfter === undefined) || (code === "run_refused" && !verdict?.message)) return message;
  // A rate limit's wait in whole minutes, as the server words it.
  const vars = { error: message, reason: verdict?.message ?? "", n: Math.ceil((retryAfter ?? 0) / 60) };
  return translate(CODES[code], vars, lang);
}

/** A deck problem in `lang`, naming cards in it; `names` are the names of
 *  the deck's card instances. */
export function deckProblemText(p: DeckProblem, names: Map<string, string>, lang: Language = language): string {
  switch (p.error) {
    case "not_owned":
      return translate("deck.not_owned", { id: p.instanceId }, lang);
    case "duplicate_instance":
      return translate("deck.duplicate_instance", { name: names.get(p.instanceId) ?? p.instanceId }, lang);
    case "wrong_size":
      return translate("deck.wrong_size", { expected: String(p.expected), size: String(p.size) }, lang);
    case "unknown_card":
      return translate("deck.unknown_card", { card: p.card }, lang);
    case "too_many_copies":
      return translate("deck.too_many_copies", { copies: String(p.copies), card: nameOfId(p.card, lang), max: String(p.max), rarity: translate(`kw.${p.rarity}`, {}, lang).toLowerCase() }, lang);
    case "too_many_legendaries":
      return translate("deck.too_many_legendaries", { count: String(p.count), max: String(p.max) }, lang);
  }
}
