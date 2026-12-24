// Starter RPG definitions for Amberwind Vale.
export const valeRpg = `player:
  class: warden
  representation:
    base: engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf
    parts:
      - id: hair
        mesh: engine://models/characters/SuperheroBase/Hair_Long.gltf
      - id: brows
        mesh: engine://models/characters/SuperheroBase/Eyebrows_Female.gltf
  items: { duskblade: 1, helm: 1, pilgrim: 1, shield: 1, pendant: 1, boots: 1, ember: 5, tome: 1, shard: 12 }
  equip: [helm, pilgrim, duskblade]
classes:
  warden:
    name: Warden
    stats: { Vitality: 14, Might: 8, Agility: 6, Guard: 2 }
    grants: [resolve, brace]
npcs:
  vale_guard:
    name: Vale Guard
    description: Watchful patrol protecting the crossroads.
    class: warden
    stats: { Guard: 2 }
    grants: [resolve]
    items: { duskblade: 1, helm: 1, shield: 1 }
    equip: [duskblade, helm, shield]
    ai:
      enabled: true
      role: guard
      dialogueRole: guard
      sightRadius: 22
      hearingRadius: 30
      moveSpeed: 3.4
      decisionCooldown: 1.8
      useBuiltInLocomotion: true
      traitBiases: { courage: 20, patience: 10 }
  wandering_merchant:
    name: Wandering Merchant
    description: Traveling trader carrying tonics and curios.
    class: warden
    stats: { Insight: 4 }
    items: { pilgrim: 1, ember: 3 }
    equip: [pilgrim]
    ai:
      enabled: true
      role: merchant
      dialogueRole: merchant
      sightRadius: 16
      hearingRadius: 24
      moveSpeed: 2.8
      decisionCooldown: 2.2
      useBuiltInLocomotion: true
      traitBiases: { greed: 15, teamwork: 15 }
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
    icon: engine:icons/sword
    equipSlot: mainHand
    stats: { Might: 5 }
    rarities: [rare, epic]
    effects: [keen, fleet]
    grants: [step]
  helm:
    name: Warden Helm
    icon: engine:icons/helm
    equipSlot: head
    stats: { Guard: 2 }
  pilgrim:
    name: Pilgrim Coat
    icon: engine:icons/coat
    equipSlot: chest
    stats: { Guard: 3 }
  shield:
    name: Briar Shield
    icon: engine:icons/shield
    equipSlot: offHand
    stats: { Guard: 4 }
  pendant:
    name: Sunstone
    icon: engine:icons/pendant
    equipSlot: neck
    stats: { Vitality: 2 }
    rarities: [rare]
    effects: [keen]
  boots:
    name: Trail Boots
    icon: engine:icons/boots
    equipSlot: feet
    stats: { Agility: 2 }
  ember:
    name: Ember Tonic
    icon: engine:icons/potion
    description: Fortifies your guard for 20 seconds.
    maxStack: 10
    effect: fortified
    duration: 20
    consume: true
  tome:
    name: Book of Runes
    icon: engine:icons/tome
    description: Read to learn the Lorekeeper feat permanently.
    teaches: lore
    consume: true
  shard:
    name: Amber Shard
    icon: engine:icons/shard
    description: A warm crystal used in local crafts.
    model: beacon
    maxStack: 64
`;
