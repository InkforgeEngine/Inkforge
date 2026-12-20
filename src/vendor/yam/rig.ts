import { size, type Asset, type Layer } from './model'
import { easings } from './tween'
export type Vec = [number, number, number]
export type Geometry = { kind: 'geometry'; parent?: string; pivot: Vec; cells: Set<string> }
export type Group = Geometry | { kind: 'collection'; members: string[] }
export type Key = { time: number; value: Vec; easing?: string }
export type Track = {
  target: string
  property: 'translation' | 'rotation'
  easing: string
  keyframes: Key[]
}
export type Clip = { duration: number; loop: boolean; tracks: Track[] }
export type Rig = { groups: Map<string, Group>; animations: Map<string, Clip> }
export const emptyRig = (): Rig => ({ groups: new Map(), animations: new Map() })
export const address = (layer: string, x: number, z: number) => [layer, x, z].join(',')
export function unpack(key: string): [string, number, number] {
  const [id, x, z] = key.split(',')
  return [id, +x, +z]
}
export function ownership(rig?: Rig) {
  const owners = new Map<string, string>()
  for (const [id, g] of rig?.groups ?? [])
    if (g.kind === 'geometry')
      for (const k of g.cells) {
        if (owners.has(k)) throw Error('Cell already assigned to ' + owners.get(k))
        owners.set(k, id)
      }
  return owners
}
export function members(rig: Rig, id: string, seen = new Set<string>()) {
  if (seen.has(id)) return seen
  seen.add(id)
  const group = rig.groups.get(id)
  if (group?.kind === 'collection') for (const m of group.members) members(rig, m, seen)
  return seen
}
function connected(layers: Layer[], indices: Map<string, number>, cells: Set<string>) {
  const pending = new Set(cells),
    queue: string[] = []
  function visit(key: string) {
    if (pending.delete(key)) queue.push(key)
  }
  visit(cells.values().next().value!)
  while (queue.length) {
    const [id, x, z] = unpack(queue.pop()!),
      i = indices.get(id)!
    visit(address(id, x + 1, z))
    visit(address(id, x - 1, z))
    visit(address(id, x, z + 1))
    visit(address(id, x, z - 1))
    // Positive footprint overlap, even when adjacent layers have different resolutions.
    const [w, d] = size(layers[i])
    for (const l of [layers[i - 1], layers[i + 1]])
      if (l) {
        const [a, b] = size(l)
        for (let u = Math.floor((x * a) / w); u < Math.ceil(((x + 1) * a) / w); u++)
          for (let v = Math.floor((z * b) / d); v < Math.ceil(((z + 1) * b) / d); v++)
            visit(address(l.id, u, v))
      }
  }
  return !pending.size
}
const finite = (v: number) => Number.isFinite(v) && Number.isFinite(Math.fround(v))
export function validateRig({ layers, rig }: Asset) {
  if (rig === undefined) return
  if (!(rig.groups instanceof Map) || !(rig.animations instanceof Map)) throw Error('Invalid rig')
  const { groups, animations } = rig
  if (groups.size > 512) throw Error('Maximum 512 groups')
  const indices = new Map(layers.map((l, i) => [l.id, i]))
  const visiting = new Set<string>(),
    done = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    if (visiting.has(id)) throw Error('Cycle at ' + id)
    visiting.add(id)
    const g = groups.get(id)
    if (!g || !id.trim() || id !== id.trim()) throw Error('Invalid or missing group ' + id)
    if (g.kind === 'collection') {
      if (!Array.isArray(g.members) || !g.members.length) throw Error('Choose members for ' + id)
      for (const member of g.members) visit(member)
    } else {
      if (g.parent !== undefined) {
        if (groups.get(g.parent)?.kind !== 'geometry') throw Error('Invalid parent for ' + id)
        visit(g.parent)
      }
      if (
        g.kind !== 'geometry' ||
        !(g.cells instanceof Set) ||
        !Array.isArray(g.pivot) ||
        g.pivot.length !== 3 ||
        !Array.from(g.pivot).every(finite)
      )
        throw Error('Invalid pivot for ' + id)
      if (!g.cells.size)
        throw Error('Group ' + id + ' needs cells. Delete the group first to remove all cells.')
      for (const k of g.cells) {
        const [layer, x, z] = unpack(k)
        if (address(layer, x, z) !== k || !layers[indices.get(layer)!]?.rows[z]?.[x])
          throw Error('Missing or empty cell ' + k + ' in ' + id)
      }
      if (!connected(layers, indices, g.cells)) throw Error(id + ' must be face-connected')
    }
    visiting.delete(id)
    done.add(id)
  }
  ownership(rig)
  for (const id of groups.keys()) visit(id)
  const names = new Set<string>()
  for (const [name, clip] of animations) {
    if (!name.trim() || name !== name.trim() || names.has(name.toLowerCase()))
      throw Error('Invalid or duplicate animation ' + name)
    names.add(name.toLowerCase())
    if (
      typeof clip.loop !== 'boolean' ||
      !Array.isArray(clip.tracks) ||
      !finite(clip.duration) ||
      Math.fround(clip.duration) <= 0 ||
      !clip.tracks.length
    )
      throw Error('Set positive duration and add a track to ' + name)
    const channels = new Set<string>()
    for (const t of clip.tracks) {
      const channel = t.target + '.' + t.property
      if (
        !['translation', 'rotation'].includes(t.property) ||
        !Array.isArray(t.keyframes) ||
        groups.get(t.target)?.kind !== 'geometry' ||
        channels.has(channel) ||
        !t.keyframes.length
      )
        throw Error('Invalid or duplicate track ' + channel)
      channels.add(channel)
      let last = -1
      for (const k of t.keyframes) {
        if (!finite(k.time) || k.time < 0 || Math.fround(k.time) <= last || k.time > clip.duration)
          throw Error('Key times must increase within the clip duration')
        if (
          !Array.isArray(k.value) ||
          k.value.length !== 3 ||
          !Array.from(k.value).every(finite) ||
          !easings.includes(t.easing) ||
          (k.easing !== undefined && !easings.includes(k.easing))
        )
          throw Error('Invalid value or easing in ' + channel)
        last = Math.fround(k.time)
      }
    }
  }
}
