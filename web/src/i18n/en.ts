// The English catalogue: the reference language. Every key the UI uses is
// here; another language's catalogue has the same keys (any it lacks shows
// this text). `{name}` is a placeholder; a { one, other, … } entry is a
// plural, its form picked by the `n` placeholder in the active language.
import type { Template } from ".";

export const en = {
  language: "Language",

  "tier.recruit": "Recruit",
  "tier.veteran": "Veteran",
  "tier.elite": "Elite",
  "tier.nightmare": "Nightmare",

  "screen.deck": "Deck builder",
  "screen.collection": "Collection",
  "screen.crates": "Crates",
  "screen.history": "Match history",
  "screen.progress": "Progress",
  "screen.close": "Close",

  "progress.tiers": "Difficulty tiers",
  "progress.tierUnlocked": "{tier}: unlocked · {k}× population",
  "progress.tierLocked": "{tier}: locked · {k}× population",
  "progress.tierSoon": " (outbreak {outbreak}×, fatigue {fatigue}×: coming soon)",
  "progress.cities": "Cities",
  "progress.provisional": "provisional",
  "progress.provisionalTip": "The city's area is not known yet: {area} km² is a placeholder",
  "progress.nothingDefended": "nothing defended yet",
  "progress.area": "of {area} km²",
  "progress.cleared": " · cleared: {tiers}",
  "progress.achievements": "Achievements",
  "progress.achievement": "{city} cleared ({tier})",
  "progress.noAchievement": "None yet: defend 75% of a city's area to clear it.",

  "account.title": "Account",
  "account.intro": "Your recovery code moves this account to another browser or device. Keep it private: anyone with it can play as you.",
  "account.code": "Recovery code",
  "account.copy": "Copy",
  "account.copied": "Recovery code copied.",
  "account.copyByHand": "Copy it by hand: it is selected.",
  "account.useHint": "Use another account: paste its recovery code.",
  "account.other": "Another account's recovery code",
  "account.use": "Use this account",
  "account.same": "That is already this browser's account.",
  "account.checkFailed": "The account could not be checked: {error}",
  "account.confirmSwitch": "Switch this browser to the other account? The current account is lost unless you have kept its recovery code.",
  "account.badCode": "That is not a recovery code: it is 43 letters, digits, - and _.",
  "account.unknown": "No account has this recovery code.",
  "account.signOut": "Sign out",
  "account.signOutAll": "Sign out everywhere",
  "account.confirmSignOut": "Sign out of this account? You are a guest: its recovery code stops working, so its progress is lost and this browser starts a new guest.",
  "account.confirmSignOutAll": "Sign out of this account on every browser? You are a guest: its recovery code stops working, so its progress is lost and this browser starts a new guest.",
  "account.signOutFailed": "Could not sign out: {error}",
} satisfies Record<string, Template>;
