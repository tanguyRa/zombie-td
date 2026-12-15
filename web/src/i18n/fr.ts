// The French catalogue, keyed like en.ts. A key missing here shows the
// English text.
import type { Catalogue } from ".";

export const fr: Catalogue = {
  language: "Langue",

  "tier.recruit": "Recrue",
  "tier.veteran": "Vétéran",
  "tier.elite": "Élite",
  "tier.nightmare": "Cauchemar",

  "screen.deck": "Construction du deck",
  "screen.collection": "Collection",
  "screen.crates": "Caisses",
  "screen.history": "Historique des parties",
  "screen.progress": "Progression",
  "screen.close": "Fermer",

  "progress.tiers": "Niveaux de difficulté",
  "progress.tierUnlocked": "{tier} : débloqué · population ×{k}",
  "progress.tierLocked": "{tier} : verrouillé · population ×{k}",
  "progress.tierSoon": " (foyers ×{outbreak}, fatigue ×{fatigue} : bientôt)",
  "progress.cities": "Villes",
  "progress.provisional": "provisoire",
  "progress.provisionalTip": "La superficie de la ville n'est pas encore connue : {area} km² est une valeur provisoire",
  "progress.nothingDefended": "rien de défendu pour l'instant",
  "progress.area": "sur {area} km²",
  "progress.cleared": " · libérée : {tiers}",
  "progress.achievements": "Succès",
  "progress.achievement": "{city} libérée ({tier})",
  "progress.noAchievement": "Aucun pour l'instant : défendez 75 % de la superficie d'une ville pour la libérer.",

  "account.title": "Compte",
  "account.intro": "Votre code de récupération déplace ce compte vers un autre navigateur ou appareil. Gardez-le secret : quiconque l'a peut jouer à votre place.",
  "account.code": "Code de récupération",
  "account.copy": "Copier",
  "account.copied": "Code de récupération copié.",
  "account.copyByHand": "Copiez-le à la main : il est sélectionné.",
  "account.useHint": "Utiliser un autre compte : collez son code de récupération.",
  "account.other": "Code de récupération d'un autre compte",
  "account.use": "Utiliser ce compte",
  "account.same": "C'est déjà le compte de ce navigateur.",
  "account.checkFailed": "Le compte n'a pas pu être vérifié : {error}",
  "account.confirmSwitch": "Passer ce navigateur sur l'autre compte ? Le compte actuel est perdu, sauf si vous avez gardé son code de récupération.",
  "account.badCode": "Ce n'est pas un code de récupération : il fait 43 lettres, chiffres, - et _.",
  "account.unknown": "Aucun compte n'a ce code de récupération.",
  "account.signOut": "Se déconnecter",
  "account.signOutAll": "Se déconnecter partout",
  "account.confirmSignOut": "Se déconnecter de ce compte ? Vous êtes invité : son code de récupération cesse de fonctionner, sa progression est donc perdue et ce navigateur démarre un nouvel invité.",
  "account.confirmSignOutAll": "Se déconnecter de ce compte sur tous les navigateurs ? Vous êtes invité : son code de récupération cesse de fonctionner, sa progression est donc perdue et ce navigateur démarre un nouvel invité.",
  "account.signOutFailed": "Déconnexion impossible : {error}",
};
