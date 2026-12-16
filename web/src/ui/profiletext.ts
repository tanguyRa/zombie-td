// The profile screens' words in a language (the page's by default): card
// and deck names, a card's stamp, crate lore and card order (deck legality
// messages are errors.ts's deckProblemText). Text only, so it is
// unit-tested outside a browser.
import cardsText from "../../../cards.json";
import { DEFAULT_TABLES, STARTER_DECK_ID, placeLabel, type CardInstance, type CrateRecord, type Deck, type Tier } from "../profile";
import { readLore } from "../profile/crates";
import { LANGUAGES, format, language, translate, type Key, type Language } from "../i18n";
import { cardText, starterDeckName } from "./cardface";

interface CardText {
  id: string;
  name: string;
  rarity: string;
  kind: string;
  cost: number;
  text: string;
}
export const CARD = new Map<string, CardText>((cardsText as unknown as { cards: CardText[] }).cards.map((c) => [c.id, c]));
const RARITY_ORDER = ["common", "uncommon", "rare", "legendary"];

export function cardName(id: string | null, lang: Language = language): string {
  const def = id ? CARD.get(id) : undefined;
  return def ? cardText(def, "name", lang)! : (id ?? "");
}

export const STARTER_DECK = `deck-${STARTER_DECK_ID}`;
/** A deck's name: the starter deck's in the page's language. */
export const deckName = (d: Deck, lang: Language = language) => (d.id === STARTER_DECK ? starterDeckName(STARTER_DECK_ID, d.name, lang) : d.name);

/** A tier's name in the language (tierName is the English one). */
export const tierLabel = (t: Tier, lang: Language = language) => translate(`tier.${t}` as Key, {}, lang);

/** A glossary word in lower case, as inside a sentence ("peu commune"). */
export const lowerWord = (id: string, lang: Language = language) => translate(`kw.${id}` as Key, {}, lang).toLowerCase();

/** The provenance stamp, as shown on a card. */
export function stampText(c: CardInstance, lang: Language = language): string {
  const tr = (key: Key, vars: Record<string, string | number> = {}) => translate(key, vars, lang);
  if (!c.stamp) return tr("stamp.starter");
  const s = c.stamp;
  const parts = [
    placeLabel(s.district, s.city),
    tr("stamp.wave", { wave: tr(`wave.${Math.min(8, Math.max(1, s.wave))}` as Key) }),
    tierLabel(s.tier, lang),
    tr("stamp.saved", { n: s.populationSaved }),
    s.mvpCard ? tr("stamp.mvp", { card: cardName(s.mvpCard, lang) }) : null,
    s.date,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** A crate's lore in the language: the stored (English) line read back as
 *  its rewards.json template, then the language's template of the same
 *  source and index filled again; as stored when the language has none. */
export function crateLoreText(c: Pick<CrateRecord, "source" | "lore">, lang: Language = language): string {
  const r = readLore(DEFAULT_TABLES.rewards, c.source, c.lore);
  const template = r && LANGUAGES[lang].cards.lore?.[c.source]?.[r.template];
  if (!r || !template) return c.lore;
  return format(template, { place: r.place, wave: translate(`wave.${r.wave}` as Key, {}, lang), tier: tierLabel(r.tier, lang) }, lang);
}

/** Card ids by rarity, then by name in the language. */
export function compareCards(a: string, b: string, lang: Language = language): number {
  const rank = (id: string) => RARITY_ORDER.indexOf(CARD.get(id)?.rarity ?? "");
  return rank(a) - rank(b) || cardName(a, lang).localeCompare(cardName(b, lang), lang);
}
