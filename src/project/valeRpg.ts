// Starter definitions for Amberwind, including older saves that predate the RPG editor.
export const valeRpg = `player:
  class: warden
  items: { duskblade: 1, helm: 1, pilgrim: 1, shield: 1, pendant: 1, boots: 1, ember: 5, tome: 1, shard: 12 }
  equip: [helm, pilgrim, duskblade]
classes:
  warden:
    name: Warden
    stats: { Vitality: 14, Might: 8, Agility: 6, Guard: 2 }
    grants: [resolve, brace]
npcs: {}
rarities:
  common: { name: Common, color: "#b5bdc7", weight: 60, rolls: 0 }
  rare: { name: Rare, color: "#69bbeb", weight: 30, rolls: 1 }
  epic: { name: Epic, color: "#c5a0ff", weight: 10, rolls: 2 }
effects:
  fortified: { name: Fortified, stats: { Guard: 4 } }
  celerity: { name: Celerity, stats: { Agility: 6 } }
  keen: { name: Keen, ranges: { Might: [2, 6] } }
  fleet: { name: Fleet, ranges: { Agility: [1, 4] } }
powers:
  resolve:
    name: Iron Resolve
    kind: feat
    stats: { Vitality: 3 }
    description: Stand steady in the face of danger.
  brace:
    name: Brace
    kind: skill
    effect: fortified
    duration: 12
    cooldown: 25
    description: Raise your guard for 12 seconds.
  step:
    name: Windstep
    kind: ability
    effect: celerity
    duration: 10
    cooldown: 20
    description: Call the wind to quicken your step.
  lore:
    name: Lorekeeper
    kind: feat
    stats: { Insight: 5 }
    description: Learn to read the inscriptions of the Vale.
items:
  duskblade:
    name: Duskblade
    description: A light, single-edged sword tempered in the west forge.
    icon: /items/sword.svg
    equipSlot: mainHand
    stats: { Might: 5 }
    rarities: [rare, epic]
    affixes: [keen, fleet]
    grants: [step]
  helm:
    name: Warden Helm
    icon: /items/helm.svg
    equipSlot: head
    stats: { Guard: 2 }
  pilgrim:
    name: Pilgrim Coat
    icon: /items/coat.svg
    equipSlot: chest
    stats: { Guard: 3 }
  shield:
    name: Briar Shield
    icon: /items/shield.svg
    equipSlot: offHand
    stats: { Guard: 4 }
  pendant:
    name: Sunstone
    icon: /items/pendant.svg
    equipSlot: neck
    stats: { Vitality: 2 }
    rarities: [rare]
    affixes: [keen]
  boots:
    name: Trail Boots
    icon: /items/boots.svg
    equipSlot: feet
    stats: { Agility: 2 }
  ember:
    name: Ember Tonic
    icon: /items/potion.svg
    description: Fortifies your guard for 20 seconds.
    maxStack: 10
    effect: fortified
    duration: 20
    consume: true
  tome:
    name: Book of Runes
    icon: /items/tome.svg
    description: Read to learn the Lorekeeper feat permanently.
    teaches: lore
    consume: true
  shard:
    name: Amber Shard
    icon: /items/shard.svg
    description: A warm crystal used in local crafts.
    model: beacon
    maxStack: 64
`;
