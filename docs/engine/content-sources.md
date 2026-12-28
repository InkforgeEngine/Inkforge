# Content sources, revisions and scopes

R1 generalizes the existing `Catalog`, `Collection`, `Ref`, `Descriptor`, `Resources`, publication, pack and download-cache infrastructure. It does not add a parallel resource system. The key boundary is that **content is published once; authorized consumers resolve it by reference**.

The product architecture is gateway-centric: the intended online sources are **engine-bundled content** and **gateway-managed content**. Local projects, drafts and portable packs remain sources for local authoring, import/export and transfers. See [Gateway-managed content architecture](/engine/content-architecture) for the accepted ownership, access, revision and delivery contracts.

## Architectural invariants

- **Identity**: `namespace:path` (`pubdemo:models/hero.gltf`). `engine://models/hero.gltf` remains a creator-facing alias for `engine:models/hero.gltf`.
- **Integrity**: size and SHA-256 verify bytes. They do not prove identity, usage rights or execution permission.
- **Immutable revisions**: a revision/descriptor digest pins a snapshot. A gateway session can hold multiple revisions of the same logical ID; resolved reference and closure identities distinguish them.
- **Availability is not activation**: discovery reads metadata only. Resolving plans descriptors without downloading payloads. Only `read()`/`decode()` or a renderer/model cache fetches bytes.
- **Access is not execution**: readable content does not grant script or active-definition execution. Execution requires explicit authority and runtime context.
- **Deployment is not ownership**: worlds, zones and game servers consume content by reference; they never republish or rename it under location-specific identities.

## Collection metadata

`Catalog` adds optional descriptive and access metadata. `Descriptor` optionally carries format-neutral headless capabilities. Revisions and digests bind capabilities to bytes.

```json
{
  "format": 1,
  "id": "pubdemo:characters",
  "revision": "r1",
  "title": "Reusable character assets",
  "requires": [],
  "resources": [
    {
      "id": "pubdemo:models/hero.gltf",
      "revision": "1",
      "sha256": "…64 lowercase hex…",
      "kind": "model",
      "audience": "client",
      "size": 24633,
      "dependencies": [
        { "id": "pubdemo:models/hero.bin", "revision": "1", "sha256": "…" }
      ],
      "capabilities": {
        "format": "gltf",
        "mediaType": "model/gltf+json",
        "gltf": {
          "version": 2,
          "capabilities": { "renderable": true, "skinned": true },
          "counts": { "meshes": 1, "skins": 1 },
          "clips": [],
          "skeletons": [["Armature", "root", "pelvis"]],
          "embedded": { "buffers": 0, "images": 0 }
        }
      }
    }
  ]
}
```

`access.visibility` is `public`, `restricted` or `private`. These are collection-level projection metadata. Gateway resource ownership, grants and effective access are enforced by the gateway content repository; catalog projection only includes resources the caller may read with a complete client dependency closure.

### Capability metadata

`inspectEngineContent()` from `src/resources/engineContent.ts` is the shared headless parser. `src/resources/capabilities.ts` inspects glTF/GLB bytes and returns the same `ResourceCapabilities` shape for any resource ID. It extracts format/media type, renderable/static/skinned/animation-only classification, clip names/durations, skeleton joints/parents, bounds and declared external dependency paths.

Payloads are never inspected merely because a catalog was listed. `Resources.capabilities(ref, { verify: true })` recomputes metadata from fetched bytes and rejects forged metadata. Trusted metadata-only engine content is the only shortcut because its index revision commits to every descriptor/capability digest; servers still reject payload reads for engine bytes.

### Reusable structured definitions

Structured reusable definitions live in immutable resources, not inherently inside a zone, realm, `GameLibrary` or RPG catalog. Every definition descriptor names exact resource revisions/digests and lists referenced resources in `dependencies`. Typed validation belongs at publication/load time for that kind.

Audience remains explicit: client-runnable definitions and server-authoritative definitions are separated; server-only resources are excluded from client closures. Existing kinds cover prefabs (`prefab`), materials (`material`), scripts (`script`), textures (`texture`), models (`model`), reusable modular representations (`representation`), named model triangle selections (`model-regions`), binary dependencies (`binary`), opaque structured/text data (`content`), zones (`zone`), RPG/AI definitions (`rpg`, `ai`) and gameplay compositions (`library`). `GameLibrary` remains an optional gameplay composition, not a prerequisite for consuming a model, prefab or representation.

Descriptors may declare `restrictions: ['export']` with optional `restrictionProvenance` entries (`authority`: `operator`, `pack`, `source`, or `creator`; optional `source`). Pack YAML also accepts `no-export: true` at pack or resource level, which imports as pack provenance. Effective restrictions propagate over exact dependency refs and are revalidated at export boundaries; see [content architecture](content-architecture.md#export-restrictions).

## Internal provider and scope adapters

A `ContentSource` is a thin provider over a collection: `discover()` (refs only), `catalog()` (metadata only) and `read()`. Product online sources are engine-bundled content and gateway-managed content; local/portable packs remain authoring/import/export sources. The provider/scope layer in `sources.ts` and `contentScope.ts` remains generic internal infrastructure for those adapters and tests.

Trust checks still apply when internal adapters compose multiple collections: namespaces must not overlap between authorities, collection/kind allowlists are enforced, server-audience resources require explicit trust, and `engine` is reserved for `inkforge`.

### Local and portable sources

`localPackSource()` wraps a loose `pack.yaml` directory or a portable `.zip` (`manifest.json`) using the existing pack adapters. `pack.yaml` and manifests preserve `publisher`, `title`, `description` and `access`, and `.zip` manifests preserve descriptor capabilities. `writePack()` verifies capabilities when exporting.

`collectionSource()` adapts any existing `Collection` for hosts or tests. `engineSource()` exposes the generated `engine:content` runtime through the same provider contract. Explicitly trusted local unpublished collections are supported with `allowEditable: true`.

### Internal test transport utilities

`httpPublisherSource()` and `writeStaticPublisher()` remain generic test/internal utilities for exercising transport validation and content scopes. They are not part of Studio's online workflow, operator configuration or gateway deployment. Gateway-managed content uses the authenticated `/content/*` endpoints; engine content uses the bundled engine-content index.

## Authorized content scopes

`ContentScope` combines trusted sources, an optional consumer (`account`, `realm`, `deployment`), audience (`client` or `server`) and operator policy.

```ts
const scope = new ContentScope({
  sources: [engineOrGatewayOrLocalSource],
  consumer: { realm: 'vale' },
  policy: {
    allowedKinds: ['model', 'texture', 'binary', 'prefab'],
    allowExecution: false,
  },
})
```

Policy fields: `allowedPublishers`/`deniedPublishers`, `allowedCollections`/`deniedCollections`, `allowedKinds`/`deniedKinds`, `allowedFormats`/`deniedFormats`, `allowedModelCapabilities`/`deniedModelCapabilities` (`renderable`, `animationOnly`, `skinned`, `static`), `allowExecution`, `grantedCollections`, `maxCollectionsPerSource` (default 1024) and `maxCatalogMetadata` (default 256). Policy denials take precedence for discovery and resolution.

### Revision-aware resolution and cache reuse

Each resolution builds a fresh `Resources` resolver over that collection's exact required dependency closure. Two resolutions can use different revisions of the same logical resource simultaneously. IDs stay stable; revisions/digests distinguish bytes.

- Verified client bytes are cached by digest in `DownloadCache`. Multiple resolutions and independent consumers sharing that cache do not re-download identical digests.
- `ResourceSharedCache` (optional per scope) retains a bounded amount of verified bytes by digest and coalesces in-flight reads across separate resolvers. Failed loads are never cached.
- `Resources.decode()` entries are keyed by resource identity plus verified digest. `ModelAssetCache` keys templates by `id@sha256`.
- Access authorization is checked on every catalog/resolve/read; previously cached bytes do not bypass a denied/revoked scope.
- `ContentScope.dispose()` releases active resolutions, catalog references, shared bytes and owned cache store; `clearCache()` drops discovery metadata/source caches. Zone transitions keep the available content universe rather than discarding it.

## Server/client resolution parity

`serverScope.validateClientClosure(collectionRef)` creates a client-audience view over the same trusted sources/policy and resolves the collection's client-safe closure:

- Client resources resolve against the same authorized closure the intended consumer can resolve.
- Server-audience resources and scripts are excluded from the client resolver.
- A client resource whose dependency requires a server-private resource fails resolution instead of silently publishing a broken projection.
- An ambient server `assets/` directory does not satisfy this contract unless the corresponding trusted source/collection is available to the client scope.

`Server/packages/server/content.ts` accepts an optional `contentScope` in `PrepareOptions` for legacy/local preparation. Online servers use the gateway's exact `EnvironmentManifest` closure (`Server/packages/server/gatewayContent.ts`); the ambient `sharedAssets` path is now limited to local/offline preparation.

## Characteristics and limits

- Catalog metadata and payload bytes are separate lazy reads; discovery touches only metadata.
- Pack/directory source construction reads only the manifest/index; `pack.yaml` source-layout hashing/inspection happens when that local pack is first opened.
- Shared metadata is bounded by `maxCollectionsPerSource` (default 1024; max 4096), catalog resources remain capped at 4096, and `ResourceSharedCache` bytes by `maxBytes` (default 64 MiB).
- No marketplace or account federation is required. Online content is managed by the gateway; R1 foundation contracts are adapted beneath that authority.

## Remaining migration paths

1. M1 added the gateway content repository and Studio model import/publish/browse/preview workflow; M2 extended the gateway to reusable definition kinds and exact server-side manifests.
2. M2 added gateway-authored world documents, legacy migration, node-scoped delivery and exact manifest hydration. M3 moved client delivery to the gateway, M4 integrated Studio and M6 moved pocket hosts to the same path. Local/offline preparation remains available.
3. Client long-lived gateway sessions, client multi-revision rendering and closure-keyed decoded/model caches, character appearance persistence and player-space references were delivered in M3/M5/M6; local/offline authoring remains supported.

## C4 integration requirement

C3 per-part skeletal transforms are implemented in cloned part materials after skinning. C4 must keep the same transform convention consistent across shadow/depth materials, selection/raycast bounds, target outline proxies and attachment calculations when the animation controller is introduced. R1 does not implement that controller or change C3 rendering behavior.
