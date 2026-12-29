# Inkforge Reusable Gameplay Behaviors (`behaviors:shared`)

License-independent, freely exportable pack containing 7 reusable Lua gameplay behavior scripts with explicit flat scalar `defaults` for Studio Inspector authoring:

- `behaviors:scripts/container` — openable, lockable, lootable, persistent container (native glTF hold animations or `fullChild`/`emptyChild` swap).
- `behaviors:scripts/door` — stateful door, gate, or shutter (`swing` yaw rotation + `colliderChild` toggle, or `swap` child meshes).
- `behaviors:scripts/pickup` — collectible, stackable pickup with persistence and optional respawn.
- `behaviors:scripts/destructible` — 2- or 3-state damageable & salvageable object (`Vitals` combat damage + interaction break/salvage/repair).
- `behaviors:scripts/workstation` — configurable crafting station (registered `Crafting` recipe or direct scalar input → output craft).
- `behaviors:scripts/light_fixture` — toggleable environmental light (`light` color property, persistent, signals `lit`/`extinguished`).
- `behaviors:scripts/npc_actor` — configurable NPC interaction & semantic animation state (`PlayAnimationState`, optional facing/dialogue/greeting).

See [docs/content/functional-packs.md](../../../docs/content/functional-packs.md) for full configuration contracts, lifecycle semantics, and pack dependency architecture.
