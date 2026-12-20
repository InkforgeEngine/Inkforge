import { parseModel, validateAsset } from './read'
import { sample, poses } from './tween'
import { members, type Clip, type Group, type Track, type Vec } from './rig'
import type { Asset, Layer } from './model'

/** Shallow readonly input passed to a project's mesh builder for one layer or group. */
export interface VoxelMeshData {
  /** Stable group ID, or undefined for the complete model or ungrouped remainder. */
  readonly groupId?: string
  /** The layers represented in this mesh. */
  readonly layers: readonly Layer[]
  /** Base X/Z extent in voxel units. */
  readonly gridSize: readonly [number, number]
  /** Material specifications keyed by brush ID. */
  readonly brushes: ReadonlyMap<number, string>
}

/** Load LunarRay voxel YAML and adapt its data to a project's mesh type. */
export abstract class VoxelAsset<TMesh> {
  /** Parse and validate YAML using the receiving subclass as the mesh adapter. */
  static fromYaml<T extends VoxelAsset<unknown>>(this: new (data: Asset) => T, yaml: string): T {
    return new this(parseModel(yaml))
  }

  /** Read and parse a YAML file with Bun. */
  static async load<T extends VoxelAsset<unknown>>(
    this: new (data: Asset) => T,
    path: string,
  ): Promise<T> {
    return new this(parseModel(await Bun.file(path).text()))
  }

  constructor(private readonly data: Asset) {}

  /** Base grid dimensions in X and Z units. */
  get gridSize(): readonly [number, number] {
    return [...this.data.base]
  }
  /** Material brush ID to LunarRay brush specification. */
  get brushes(): ReadonlyMap<number, string> {
    return this.data.brushes
  }
  /** Ordered voxel layers, from bottom to top. */
  get layers(): readonly Layer[] {
    return this.data.layers
  }
  /** Named geometry groups and organizational collections. */
  get groups(): ReadonlyMap<string, Group> {
    return this.data.rig?.groups ?? new Map()
  }
  /** Named animation clips. */
  get animations(): ReadonlyMap<string, Clip> {
    return this.data.rig?.animations ?? new Map()
  }

  /** Build one mesh for the complete model. Override this for your rendering engine. */
  protected abstract createMesh(data: VoxelMeshData): TMesh

  /** Convert the full model to the project's mesh representation. */
  toMesh(): TMesh {
    return this.createMesh(this.meshData())
  }

  /** Build a mesh containing cells without a geometry-group owner. */
  toUngroupedMesh(): TMesh | undefined {
    const owned = new Set<string>()
    for (const group of this.groups.values())
      if (group.kind === 'geometry') for (const cell of group.cells) owned.add(cell)
    const layers = this.data.layers.map((layer) => ({
      ...layer,
      rows: layer.rows.map((row, z) =>
        row.map((v, x) => (owned.has([layer.id, x, z].join(',')) ? 0 : v)),
      ),
      geometry:
        layer.geometry &&
        new Map(
          [...layer.geometry].filter(([key]) => {
            const [x, z] = key.split(',').map(Number)
            return !owned.has([layer.id, x, z].join(','))
          }),
        ),
    }))
    if (!layers.some((layer) => layer.rows.some((row) => row.some(Boolean)))) return undefined
    return this.createMesh({ ...this.meshData(), layers })
  }

  /** Build independently renderable meshes for each geometry group. */
  toMeshes(): ReadonlyMap<string, TMesh> {
    const result = new Map<string, TMesh>()
    for (const [id, group] of this.groups) {
      if (group.kind !== 'geometry') continue
      const layers = this.data.layers.map((layer) => ({
        ...layer,
        rows: layer.rows.map((row, z) =>
          row.map((value, x) => (group.cells.has([layer.id, x, z].join(',')) ? value : 0)),
        ),
        geometry:
          layer.geometry &&
          new Map(
            [...layer.geometry].filter(([key]) => {
              const [x, z] = key.split(',').map(Number)
              return group.cells.has([layer.id, x, z].join(','))
            }),
          ),
      }))
      result.set(id, this.createMesh({ ...this.meshData(), groupId: id, layers }))
    }
    return result
  }

  /** Find a group by ID, returning undefined when it does not exist. */
  getGroup(id: string): Group | undefined {
    return this.groups.get(id)
  }
  /** Resolve a collection recursively to its member IDs. */
  getMembers(id: string): ReadonlySet<string> {
    if (!this.data.rig || !this.groups.has(id)) return new Set<string>()
    return members(this.data.rig, id)
  }
  /** Sample one track at a time in seconds, including easing and delayed starts. */
  sampleTrack(track: Track, time: number): Vec {
    return sample(track, time)
  }
  /** Resolve animated group transforms at a clip time in seconds. */
  getPose(clipName: string, time: number) {
    const rig = this.data.rig
    if (!rig) throw Error('This model has no groups or animations')
    const clip = rig.animations.get(clipName)
    if (!clip) throw Error('Unknown animation ' + clipName)
    return poses(rig, clip, time)
  }
  /** Validate mutable data after project-side extensions or transformations. */
  validate(): void {
    validateAsset(this.data)
  }

  private meshData(): VoxelMeshData {
    return { layers: this.data.layers, gridSize: this.data.base, brushes: this.data.brushes }
  }
}
