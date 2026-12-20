import type { Clip, Rig, Track, Vec } from './rig'
const curves: Record<string, (t: number) => number> = {
  Quad: (t) => t * t,
  Cubic: (t) => t ** 3,
  Quart: (t) => t ** 4,
  Sine: (t) => 1 - Math.cos((t * Math.PI) / 2),
  Expo: (t) => (t === 0 ? 0 : 2 ** (10 * t - 10)),
  Back: (t) => t * t * (2.70158 * t - 1.70158),
}
export const easings = [
  'linear',
  ...Object.keys(curves).flatMap((k) => ['in' + k, 'out' + k, 'inOut' + k]),
  'step',
  'outBounce',
]
export function easingName(name: string) {
  const key = name.toLowerCase().replace(/[ _-]/g, '').replace(/^ease/, '')
  if (key === 'instant') return 'step'
  if (key === 'bounce') return 'outBounce'
  const match = easings.find(
    (e) =>
      e.toLowerCase() === key || e.replace(/^(inOut|in|out)(.+)$/, '$2$1').toLowerCase() === key,
  )
  if (!match) throw Error('Unknown easing ' + name)
  return match
}
export function ease(name: string, t: number) {
  if (t <= 0 || t >= 1 || name === 'linear') return t
  if (name === 'step') return 0
  if (name === 'outBounce') {
    const x = t * 2.75
    return x < 1
      ? x * x
      : x < 2
        ? (x - 1.5) ** 2 + 0.75
        : x < 2.5
          ? (x - 2.25) ** 2 + 0.9375
          : (x - 2.625) ** 2 + 0.984375
  }
  const family = name.replace(/^(inOut|in|out)/, '')
  const f = curves[family]
  if (!name.startsWith('inOut')) return name.startsWith('out') ? 1 - f(1 - t) : f(t)
  const u = 2 * Math.min(t, 1 - t),
    c = 1.70158 * 1.525
  const y = (family === 'Back' ? u * u * ((c + 1) * u - c) : f(u)) / 2
  return t < 0.5 ? y : 1 - y
}
export function sample(track: Track, time: number): Vec {
  if (!Number.isFinite(time)) throw Error('Animation time must be finite')
  time = Math.max(0, time)
  let start = 0,
    value: Vec = [0, 0, 0]
  for (const k of track.keyframes) {
    if (time < k.time) {
      const t = ease(k.easing ?? track.easing, (time - start) / (k.time - start))
      return value.map((x, i) => x + (k.value[i] - x) * t) as Vec
    }
    start = k.time
    value = k.value
  }
  return [...value]
}
type Transform = (p: number[]) => Vec
/** Resolve a clip at any finite time. Looping clips wrap, other clips clamp. */
export function poses(rig: Rig, clip: Clip, time: number) {
  if (!Number.isFinite(time)) throw Error('Animation time must be finite')
  time = clip.loop
    ? ((time % clip.duration) + clip.duration) % clip.duration
    : Math.max(0, Math.min(clip.duration, time))
  const transforms = new Map<string, Transform>()
  function build(id: string): Transform {
    const existing = transforms.get(id)
    if (existing) return existing
    const g = rig.groups.get(id)
    if (g?.kind !== 'geometry') throw Error('Missing joint ' + id)
    const parent = g.parent ? build(g.parent) : undefined
    let offset: Vec = [0, 0, 0],
      rotation: Vec = [0, 0, 0]
    for (const track of clip.tracks)
      if (track.target === id) {
        if (track.property === 'rotation') rotation = sample(track, time)
        else offset = sample(track, time)
      }
    const [a, b, c] = rotation.map((v) => (v * Math.PI) / 180)
    const cx = Math.cos(a),
      sx = Math.sin(a),
      cy = Math.cos(b),
      sy = Math.sin(b),
      cz = Math.cos(c),
      sz = Math.sin(c)
    const [px, py, pz] = g.pivot
    const transform: Transform = (point) => {
      const x = point[0] - px,
        y = point[1] - py,
        z = point[2] - pz
      const y1 = y * cx - z * sx,
        z1 = y * sx + z * cx
      const x2 = x * cy + z1 * sy,
        z2 = -x * sy + z1 * cy
      const result: Vec = [
        x2 * cz - y1 * sz + px + offset[0],
        x2 * sz + y1 * cz + py + offset[1],
        z2 + pz + offset[2],
      ]
      return parent ? parent(result) : result
    }
    transforms.set(id, transform)
    return transform
  }
  for (const [id, g] of rig.groups) if (g.kind === 'geometry') build(id)
  return transforms
}
