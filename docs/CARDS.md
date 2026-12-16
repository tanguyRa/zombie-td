# Card design: families and rules

Agreed in a design discussion on 2026-12-05. Target design; `cards.json`
holds what is implemented today (fences, garrisons, garrison buffs,
safe houses, evacuation corridors, broadcast stations, megaphones,
engineers, looting depots, training centers, strikes, units, troops, the
evac bus, traps, lures). Match rules (deck size, hand, supply,
phases) live in `docs/GAMEPLAY.md`.

## Principles

- **Saved means alive at the end of the wave.** Sheltering civilians and
  eradicating zombies are both valid strategies.
- **Several zombie types** (for example swimmers, heavy) give each kill card a
  distinct job.
- **Played cards go to the discard**; the structure stays on the map. A card
  is never tied to its structure.
- **The discard is reshuffled** into the deck when a draw finds the deck
  empty.
- **Planning first.** About 4–5 planning cards (prep phase) for each tactical
  card. Tactical cards are played during the wave, like spells in a tower
  defence: a few for variety, while the core game is fortifications and
  map and resource management.
- **Consumable** (keyword): the card is exiled instead of discarded after it
  resolves.

## Building cards

Every card placed on a building (safe house, garrison, buff, and so on):

- **One card per building.** A buff for a garrison goes on a nearby building.
- **Scales with building size.** The effect (safe house capacity, garrison
  range, ...) is proportional to the building's size, so the player decides
  what the big buildings are for and what goes in the smaller ones around
  them.
- **Size bands.** Ground area puts each building in one of 4 bands: small,
  medium, large, landmark.
- **Has HP.** Zombies break the doors down and overrun it.
- **Overrun.** Half of the people inside run out through every wall except
  the breached one. A few seconds later the other half comes out as zombies,
  spread evenly around the building.

## Safe zones

A safe zone is a building with a card that takes people in (safe house,
training center, ...) or an area fully enclosed by fences. The broadcast
station and the evac bus send civilians to the nearest one.

## Buffs don't stack

A target gets only the strongest buff of each type: garrison range
(observation post), garrison fire rate (ammo depot) and repair (engineer
corps). Two observation posts apply like one; an observation post and an
ammo depot both apply.

## Zones don't stack

A zombie inside several zones of one type (gas traps, napalm, fuel ditches,
spike strips) takes only the strongest one's damage. Zones of different
types still combine: gas plus napalm both hurt.

## Human units

Every human unit (troops, militia, evacuees on the move) can be bitten and
turn into a zombie.

## Families

### Kill zombies

| Type | What it is |
|---|---|
| **Trap** | Fixed on the map, active in an area or street. Two kinds: used up on trigger (a mine) and permanent (spikes). |
| **Garrison** | Weapons and soldiers in a building, effective within a range around it. |
| **Troop** | Soldiers or vehicles with their own equipment. They stay the whole wave and move through the map. Units differ in speed and behaviour (assault, guard an area, protect civilians); the card decides the behaviour, not the player. |

### Safe areas

| Card | What it does |
|---|---|
| **Safe house** | Civilians take refuge inside a building. |
| **Fence** | Segments with HP that can be destroyed. They make obstacles and safe areas on open ground (not buildings). |
| **Checkpoint** | A small section in a fence that civilians pass through and zombies don't. A door: it can be destroyed too. |
| **Quarantine zone** | Cordons off an area like a fence, but has no HP and never wears out: it is difficult terrain (junk across a street). Everyone crosses it slowly; zombies go around it when they can. |

### Move civilians

| Card | What it does |
|---|---|
| **Broadcast station** | Wakes civilians within a radius; they head to the closest safe zone. |
| **Evacuation corridor** | A route civilians follow to safety. |
| **Evac bus** | A fast unit that drives to civilians until it is full, then takes them to the nearest safe area. |

### Buffs

| Card | What it does |
|---|---|
| **Ammo depot** | Garrisons nearby fire faster. |
| **Engineer corps** | Fences and buildings nearby slowly repair themselves. |
| **Observation post** | Garrisons nearby get more range. |
| **Looting depot** | Economy: more supply every following wave. Worth less the later it is played, and never worth it if the wave is lost for lack of defences. |
| **Training center** | Civilians inside slowly become armed militia, who leave the building and roam the map hunting zombies. |

### Tactical

Played during the wave. Strikes (grenades, napalm, airstrike) and short-lived
actions such as the car alarm.

### Lure zombies

| Card | What it does |
|---|---|
| **Bait** | A lasting lure that pulls zombies toward it. |
| **Car alarm** | Tactical: a short pull during the wave. |

### Logistics

| Card / keyword | What it does |
|---|---|
| **Radio HQ** | Draw cards. |
| **Quartermaster** | Draw the top fortification (safe-area) card of your deck (not a free search). Draws nothing if there is none. |
| **Scavenge** | Take a card from the discard back to hand. |
| **Logistics officer** | Look at the top cards of the deck and reorder them. |
| **Surplus** (keyword) | If discarded unplayed at the end of a wave, gain supply. |

## Zombie types

| Type | Trait | First wave |
|---|---|---|
| **Walker** | The baseline zombie. | 1 |
| **Runner** | Fast, low HP. A newly turned zombie is sometimes a runner. | 3 |
| **Heavy** | High HP, breaks fences and doors fast. | 5 |
| **Swimmer** | Crosses water (rivers, canals). | 6 |

Waves 1–2 have walkers only.

- **Rolled when a civilian turns.** Each newly turned zombie gets a type from
  the current wave's odds; the rest are walkers.
- **No water, no swimmers.** On a map without water the swimmer share stays
  walkers.
- **Odds live in the config** and the difficulty tier modifies them.
  Starting point: runners 10% at wave 3 rising to 30% by wave 8; heavies 5%
  at wave 5 rising to 15%; swimmers a fixed share from wave 6 on maps with
  water.

Later candidates, once traps and lures exist:
crawler (slips under fences), bloater (explodes on death), screamer (pulls
zombies and panics civilians).

## Card list (draft)

First pass, numbers to tune in play. *Existing* marks cards already in
`cards.json`. Phase: **P** prep, **W** wave.

### Reference values

**Size bands.** A building card scales one stat (named per card) by its
building's band:

| Band | Small | Medium | Large | Landmark |
|---|---|---|---|---|
| Multiplier | ×0.75 | ×1 | ×1.25 | ×1.5 |
| Building HP | 1500 | 3000 | 6000 | 12000 |

**Zombies.**

| Type | HP | Speed | Damage to structures |
|---|---|---|---|
| Walker | 100 | 7.5 m/s | 10/s |
| Runner | 60 | 11 m/s | 10/s |
| Heavy | 400 | 5 m/s | 30/s |
| Swimmer | 100 | 7.5 m/s, 3 m/s in water | 10/s |

### Kill: traps (P)

| Card | Rarity | Cost | Effect |
|---|---|---|---|
| Spike strip *(existing)* | common | 1 | Permanent. 30 m line across a street: 20 damage to each zombie crossing, slows it for 2 s. |
| Landmines *(existing)* | common | 2 | 3 mines. Each bursts on the first zombie: 150 damage within 8 m. Hurts humans too. |
| Gas trap *(existing)* | uncommon | 3 | Permanent. 15 m area: 15 damage/s to everyone inside. |
| Fuel ditch *(existing)* | rare | 4 | 60 m line; the first zombie to reach it ignites it: 25 damage/s for 10 s along the line. |

### Kill: garrisons (P, building; range scales)

Range is measured from the building's walls, not its centre (a mortar's dead zone too).

| Card | Rarity | Cost | Buildings | Range | Damage | Shots/s | Notes |
|---|---|---|---|---|---|---|---|
| Militia *(existing)* | common | 2 | 4 | 25 m | 34 | 1 | |
| Hunting rifles *(existing)* | common | 2 | 2 | 55 m | 50 | 1 | |
| Rifles *(existing)* | common | 3 | 3 | 40 m | 34 | 2 | |
| Machine-gun nest *(existing)* | uncommon | 3 | 1 | 35 m | 25 | 8 | |
| Mortar *(existing)* | uncommon | 4 | 2 | 20–90 m | 60 | 0.5 | 8 m splash |
| Anti-tank team *(existing)* | uncommon | 3 | 1 | 50 m | 200 | 0.5 | Aims at the toughest zombie in range |
| Sniper nest *(existing)* | rare | 3 | 1 | 120 m | 100 | 0.67 | Aims at the farthest zombie in range |

### Kill: troops (P, stay the whole wave)

| Card | Rarity | Cost | Unit | Behaviour |
|---|---|---|---|---|
| Police patrol *(existing)* | common | 2 | 2 officers, pistols (25 m, 34, 1/s) | **Guard**: stays within 30 m of its point. |
| Infantry squad *(existing)* | uncommon | 4 | 4 soldiers, rifles (40 m, 34, 2/s) | **Hunt**: goes after the nearest zombie. |
| Escort team *(existing)* | uncommon | 3 | 3 soldiers, rifles | **Protect**: follows the fleeing civilians within 60 m. |
| River patrol *(existing)* | rare | 4 | Boat, machine gun (35 m, 25, 8/s) | **Guard** a stretch of water. Water maps only. |
| Armored patrol *(existing, was Armored convoy)* | legendary | 6 | Armored car, 1000 HP, heavy machine gun (40 m, 34, 8/s) | Loops a drawn route at 5 m/s. Can't be bitten; zombies can wreck it. |

### Safe areas (P)

| Card | Rarity | Cost | Effect |
|---|---|---|---|
| Barbed wire *(existing)* | common | 1 | 200 m of fence, 120 HP per cell. **Surplus.** |
| Light fence *(existing)* | common | 2 | 400 m of fence, 300 HP per cell. |
| Heavy stockade *(existing)* | uncommon | 3 | 100 m of fence, 2400 HP per cell. |
| Concrete barriers *(existing)* | rare | 4 | 300 m of fence, 1800 HP per cell. |
| Checkpoint | common | 1 | 2 gates placed on fences: civilians pass, zombies don't. 600 HP each. |
| Quarantine zone *(existing)* | uncommon | 2 | 150 m of junk across streets: everyone moves at ×0.4 inside. Never wears out. |
| Safe house *(existing)* | common | 2 | Building: takes in 40 civilians (capacity scales). |
| Fortified shelter *(existing)* | uncommon | 4 | Building: takes in 40 civilians (capacity scales), building HP ×3. |

### Move civilians

| Card | Rarity | Cost | Phase | Effect |
|---|---|---|---|---|
| Evacuation corridor *(existing)* | common | 2 | P | 300 m route ending at a safe zone: civilians on it move ×1.5 and don't tire. |
| Broadcast station *(existing)* | uncommon | 2 | P | Building: while it stands, civilians within 150 m of its walls (scales) wake and head to the nearest safe zone. |
| Evac bus *(existing)* | rare | 4 | P | Bus, 10 m/s, 30 seats: drives to civilians until full, unloads at the nearest safe zone, repeats. Zombies can wreck it. |
| Megaphone *(existing)* | common | 1 | W | Civilians within 60 m head to the nearest safe zone now. |

### Buffs (P, building; radius scales)

A garrison gets a buff when any part of its building is within the radius of the buff building's walls.
Engineer corps repair, from their building's walls, every fence segment (touching fence and gate cells) with any cell within the radius, whole, and every held building with any part within it.

| Card | Rarity | Cost | Effect |
|---|---|---|---|
| Observation post *(existing)* | common | 2 | Garrisons within 60 m: +15% range. |
| Ammo depot *(existing)* | uncommon | 2 | Garrisons within 60 m: +25% fire rate. |
| Engineer corps *(existing)* | uncommon | 3 | Fences and buildings within 80 m repair 5 HP/s. |
| Looting depot *(existing)* | uncommon | 3 | +2 supply at the start of every later wave (scales, rounded down). **Consumable.** |
| Training center *(existing)* | rare | 4 | A safe zone for 10 civilians (scales); one leaves as armed militia every 10 s. |

### Lure zombies

| Card | Rarity | Cost | Phase | Effect |
|---|---|---|---|---|
| Bait | common | 1 | P | A lure zombies within 80 m head for, until they destroy it (300 HP). |
| Car alarm | common | 1 | W | Zombies within 100 m head for a point for 10 s. |

### Tactical: strikes and drops (W)

| Card | Rarity | Cost | Effect |
|---|---|---|---|
| Grenades *(existing)* | common | 1 | After 1 s: 100 damage within 8 m. |
| Paratrooper *(existing)* | uncommon | 2 | After 10 s: a soldier lands near a point and hunts. |
| Napalm *(existing)* | rare | 4 | After 3 s: a 20 m area burns for 12 s, 25 damage/s. |
| Airstrike *(existing)* | legendary | 6 | After 5 s: every zombie within 40 m dies. **Consumable.** |

### Logistics (P)

| Card | Rarity | Cost | Effect |
|---|---|---|---|
| Radio HQ | common | 1 | Draw 2. |
| Quartermaster | common | 1 | Draw the top fortification card of your deck. |
| Logistics officer | common | 1 | Look at the top 3 cards of your deck, put them back in any order. **Surplus.** |
| Scavenge | uncommon | 1 | Return a card from your discard to your hand. |

### Starter deck "Civil Defence Issue" (draft)

16 planning, 4 tactical; commons and uncommons only.

| Card | Copies |
|---|---|
| Light fence | 2 |
| Barbed wire | 2 |
| Checkpoint | 1 |
| Safe house | 2 |
| Evacuation corridor | 1 |
| Rifles | 2 |
| Hunting rifles | 1 |
| Militia | 1 |
| Machine-gun nest | 1 |
| Police patrol | 1 |
| Observation post | 1 |
| Radio HQ | 1 |
| Grenades | 2 |
| Car alarm | 1 |
| Paratrooper | 1 |
