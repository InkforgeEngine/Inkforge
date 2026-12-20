import { YAMLSeq, isAlias, isMap, isScalar, isSeq, isNode, parseDocument, type Node } from 'yaml'
export interface Field {
  node: Node
  key: string
  children: Field[]
}
const owned = ['gridsize', 'brushes', 'Layers', 'CornerGeometry', 'groups', 'animations']
function known(path: string[], key: string) {
  if (!path.length) return owned.includes(key)
  switch (path[0]) {
    case 'Layers':
      return (
        path.length === 1 || (path.length === 2 && ['name', 'gridsize', 'content'].includes(key))
      )
    case 'brushes':
      return (
        path.length === 1 &&
        (/^\d+$/.test(key) ||
          !Number.isNaN(Number(key)) ||
          /^[+-]?\.?(inf(inity)?|nan)$/i.test(key))
      )
    case 'CornerGeometry':
      return path.length === 1 || path.length === 2 || (path.length === 3 && key === 'corners')
    default:
      return false
  }
}

// Walk only model fields. Bound traversal of repeated subtrees as well as alias count.
export function tree(text: string) {
  const doc = parseDocument(text, { schema: 'failsafe', uniqueKeys: true })
  if (doc.errors.length) throw doc.errors[0]
  if (!isMap(doc.contents)) throw Error('Expected model mapping')
  let aliases = 0,
    expanded = 0
  const active = new Set<Node>()
  function resolve<T>(input: unknown, fn: (node: Node) => T): T {
    if (!isNode(input)) throw Error('Missing YAML value')
    let node: Node = input
    if (isAlias(node)) {
      if (++aliases > 1000) throw Error('Too many YAML aliases')
      const target = node.resolve(doc)
      if (!target) throw Error('Unknown alias ' + node.source)
      node = target
    }
    if (active.has(node)) throw Error('Circular YAML alias')
    if (active.size > 64 || ++expanded > 1000000) throw Error('YAML expansion limit')
    active.add(node)
    try {
      return fn(node)
    } finally {
      active.delete(node)
    }
  }
  function sequence(node: Node): Node {
    if (!isSeq(node)) return node
    const copy = new YAMLSeq()
    copy.items = node.items.map((v) => resolve(v, sequence))
    return copy
  }
  function value(node: Node): unknown {
    if (isScalar(node)) return node.value
    if (isSeq(node)) return node.items.map((v) => resolve(v, value))
    if (!isMap(node)) throw Error('Invalid rig value')
    const map = new Map()
    for (const pair of node.items) {
      const key = resolve(pair.key, value)
      if (map.has(key)) throw Error('Duplicate rig key')
      map.set(key, resolve(pair.value, value))
    }
    return map
  }
  const rig = new Map<string, unknown>()
  function fields(node: Node, path: string[]): Field[] {
    if (!isMap(node)) return []
    const out: Field[] = [],
      seen = new Set<string>()
    for (const pair of node.items) {
      if (!isScalar(pair.key) && !isAlias(pair.key)) continue
      let key = resolve(pair.key, (n) => {
        if (!isScalar(n)) throw Error('Expected scalar key')
        return String(n.value)
      })
      if (!path.length) key = owned.find((k) => k.toLowerCase() === key.toLowerCase()) ?? key
      if (!known(path, key)) continue
      if (path[0] === 'brushes') {
        if (!/^\d+$/.test(key)) throw Error('Invalid brush ID')
        key = String(Number(key))
      }
      if (path[0] === 'CornerGeometry' && path.length === 2) {
        if (!/^\d+,\d+$/.test(key)) throw Error('Invalid geometry key')
        key = key.split(',').map(Number).join(',')
      }
      if (seen.has(key)) throw Error('Duplicate field ' + key)
      seen.add(key)
      resolve(pair.value, (n) => {
        if (path[0] === 'CornerGeometry' && path.length === 1 && !isMap(n))
          throw Error('Invalid geometry cells')
        if (!path.length && ['groups', 'animations'].includes(key)) {
          rig.set(key, value(n))
          return
        }
        out.push({ key, node: sequence(n), children: fields(n, [...path, key]) })
      })
    }
    return out
  }
  return { fields: fields(doc.contents, []), rig }
}
