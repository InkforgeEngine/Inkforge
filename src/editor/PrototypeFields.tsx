import { isSpawnerPrefab, type Entity, type Spawner } from '../engine/scene';
import type { Zone } from '../engine/world';
import { Field, Num, type Props } from './fields';

export function PrototypeFields({
  s,
  node,
  npcs,
  items,
  tryEdit,
}: Props & {
  node: Entity;
  npcs: string[];
  items: string[];
  tryEdit: (edit: () => void) => void;
}) {
  const sp = node.spawner;
  const policy = s.zone.respawn;
  const setPolicy = (value: Zone['respawn']) =>
    tryEdit(() => s.change('respawn', value, 'editor.entities'));
  const pools = new Set(s.zone.entities.flatMap((e) => (e.respawnPool ? [e.respawnPool] : [])));
  if (policy) pools.add(policy.pool);
  const update = (patch: Partial<Spawner>) => tryEdit(() => s.edit({ spawner: { ...sp!, ...patch } }));
  return (
    <>
      {node.spawn !== undefined && (
        <>
          <h3>Player respawn</h3>
          <Field
            label="Pool"
            placeholder="Arrival only"
            value={node.respawnPool ?? ''}
            set={(pool) => tryEdit(() => s.edit({ respawnPool: pool.trim() || undefined }))}
          />
          <label>
            Zone respawn
            <select
              value={policy?.pool ?? ''}
              onChange={(event) => {
                const pool = event.target.value;
                setPolicy(pool ? { pool, mode: policy?.mode ?? 'nearest' } : undefined);
              }}
            >
              <option value="">Zone start</option>
              {[...pools].sort().map((pool) => (
                <option key={pool} value={pool}>
                  {pool}
                </option>
              ))}
            </select>
          </label>
          {policy && (
            <label>
              Selection
              <select
                value={policy.mode}
                onChange={(event) =>
                  setPolicy({ ...policy, mode: event.target.value === 'random' ? 'random' : 'nearest' })
                }
              >
                <option value="nearest">Nearest to death</option>
                <option value="random">Random</option>
              </select>
            </label>
          )}
          {node.respawnPool && node.respawnPool !== policy?.pool && (
            <button
              onClick={() => setPolicy({ pool: node.respawnPool!, mode: policy?.mode ?? 'nearest' })}
            >
              Use this pool for zone respawns
            </button>
          )}
          {policy &&
            !s.zone.entities.some((e) => e.respawnPool === policy.pool && s.scene.enabled.has(e.id)) && (
              <p>No enabled points in this pool. Players will return to start.</p>
            )}
        </>
      )}
      {sp && (
        <>
          <h3>{sp.kind === 'npc' ? 'NPC' : 'Loot'} spawner</h3>
          {sp.kind === 'npc' ? (
            <label>
              Source
              <select value={sp.source} onChange={(event) => update({ source: event.target.value })}>
                <option value="">Choose a source…</option>
                {sp.source && !Object.hasOwn(s.zone.prefabs, sp.source) && !npcs.includes(sp.source) && (
                  <option value={sp.source}>Missing · {sp.source}</option>
                )}
                <optgroup label="Prefabs">
                  {Object.entries(s.zone.prefabs)
                    .filter(([, p]) => isSpawnerPrefab(p))
                    .map(([id, prefab]) => (
                      <option key={id} value={id}>
                        {prefab.name}
                      </option>
                    ))}
                </optgroup>
                <optgroup label="NPC archetypes">
                  {npcs
                    .filter((id) => !Object.hasOwn(s.zone.prefabs, id))
                    .map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                </optgroup>
              </select>
            </label>
          ) : (
            <>
              <label>
                Loot source
                <select
                  value={sp.source.startsWith('@item/') ? sp.source : ''}
                  onChange={(event) => update({ source: event.target.value })}
                >
                  <option value="">Registered loot table</option>
                  {items.map((id) => (
                    <option key={id} value={'@item/' + id}>
                      Item · {id}
                    </option>
                  ))}
                </select>
              </label>
              {!sp.source.startsWith('@item/') && (
                <Field
                  label="Loot table ID"
                  value={sp.source}
                  placeholder="Registered table"
                  set={(source) => update({ source: source.trim() })}
                />
              )}
            </>
          )}
          {!sp.source && <p>Choose a source to enable spawning.</p>}
          <Num
            label="Max alive"
            min={1}
            max={256}
            step={1}
            value={sp.maxAlive}
            set={(maxAlive) => update({ maxAlive })}
          />
          <Num label="Radius" min={0} value={sp.radius} set={(radius) => update({ radius })} />
          <Num
            label="Respawn (s)"
            min={0}
            value={sp.respawnSeconds}
            set={(respawnSeconds) => update({ respawnSeconds })}
          />
          <p>Set respawn to 0 for a single wave.</p>
          <button onClick={() => tryEdit(() => s.edit({ spawner: undefined }))}>Remove spawner</button>
        </>
      )}
    </>
  );
}
