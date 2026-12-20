import { address, emptyRig, type Vec, type Track } from './rig'
import { easingName } from './tween'
type Mapping = Map<string, unknown>
function map(value: unknown, label: string): Mapping {
  if (!(value instanceof Map)) throw Error('Expected mapping for ' + label)
  return value
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || !value.length) throw Error('Expected nonempty list')
  return value
}
function name(v: unknown) {
  if (typeof v !== 'string' || !v.trim()) throw Error('Expected a name')
  return v.trim()
}
function num(v: unknown) {
  const text = name(v)
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) throw Error('Invalid number ' + text)
  return Number(text)
}
function vec(value: unknown): Vec {
  const v = list(value).map(num)
  if (v.length !== 3) throw Error('Expected XYZ vector')
  return v as Vec
}
function get(m: Mapping, key: string) {
  for (const [k, v] of m) if (name(k).toLowerCase() === key.toLowerCase()) return v
}
export function readRig(root: Mapping) {
  const rig = emptyRig()
  for (const [raw, v] of map(get(root, 'groups'), 'groups')) {
    const id = name(raw),
      g = map(v, id),
      kind = get(g, 'kind') ?? 'geometry'
    if (rig.groups.has(id)) throw Error('Duplicate group ' + id)
    if (kind === 'collection') {
      rig.groups.set(id, { kind, members: list(get(g, 'members')).map(name) })
      continue
    }
    if (kind !== 'geometry') throw Error('Unknown group kind')
    const cells = new Set<string>()
    for (const [layer, pairs] of map(get(g, 'cells'), 'cells'))
      for (const pair of list(pairs)) {
        const coords = list(pair).map(num)
        if (coords.length !== 2 || !coords.every(Number.isInteger))
          throw Error('Expected [x,z] cell')
        const key = address(name(layer), coords[0], coords[1])
        if (cells.has(key)) throw Error('Duplicate cell ' + key)
        cells.add(key)
      }
    const parent = get(g, 'parent'),
      pivot = get(g, 'pivot')
    rig.groups.set(id, {
      kind,
      cells,
      parent: parent === undefined ? undefined : name(parent),
      pivot: pivot === undefined ? [0, 0, 0] : vec(pivot),
    })
  }
  for (const [raw, v] of map(get(root, 'animations') ?? new Map(), 'animations')) {
    const id = name(raw),
      c = map(v, id),
      loop = name(get(c, 'loop') ?? 'false').toLowerCase()
    if (rig.animations.has(id) || !['true', 'false'].includes(loop))
      throw Error('Invalid animation ' + id)
    const tracks = list(get(c, 'tracks')).map((item): Track => {
      const t = map(item, 'track'),
        prop = name(get(t, 'property'))
      if (!['translation', 'rotation', 'position'].includes(prop))
        throw Error('Unsupported channel ' + prop)
      return {
        target: name(get(t, 'target')),
        property: prop === 'rotation' ? prop : 'translation',
        easing: easingName(name(get(t, 'easing') ?? 'linear')),
        keyframes: list(get(t, 'keyframes')).map((frame) => {
          const k = map(frame, 'keyframe'),
            ease = get(k, 'easing')
          return {
            time: num(get(k, 'time')),
            value: vec(get(k, 'value')),
            easing: ease === undefined ? undefined : easingName(name(ease)),
          }
        }),
      }
    })
    rig.animations.set(id, { duration: num(get(c, 'duration')), loop: loop === 'true', tracks })
  }
  return rig
}
