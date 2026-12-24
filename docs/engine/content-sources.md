# Independent content sources, revisions and scopes

R1 generalizes the existing `Catalog`, `Collection`, `Ref`, `Descriptor`, `Resources`, publication, pack and download-cache infrastructure. It does not add a parallel resource system. The key boundary is that **content is published once by a publisher/source; realms and zones consume it by reference**.

## Architectural invariants

- **Identity**: `namespace:path` (`pubdemo:models/hero.gltf`). `engine://models/hero.gltf` remains a creator-facing alias for `engine:models/hero.gltf`.
- **Publisher authority**: a catalog may declare `publisher`, but the trusted source configuration is what proves that identity. A self-declared publisher or matching namespace is not authentication.
- **Integrity**: size and SHA-256 verify bytes. They do not prove publisher identity, usage rights or execution permission.
- **Immutable revisions**: collection revision and resource digest pin a snapshot. Multiple revisions can be resolved simultaneously by separate scoped resolvers.
- **Availability is not activation**: discovering a collection reads index/catalog metadata only. Resolving a scope builds descriptors and dependency plans without downloading payloads. Only `read()`/`decode()` or a renderer/model cache fetches bytes.
- **Access is not execution**: readable public content does not grant script or active-definition execution. Execution requires both source trust (`allowExecution`) and an explicit scope policy (`allowExecution`).
- **Deployment is not ownership**: a realm selects sources/scopes; it does not republish or rename content it consumes.

## Collection metadata

`Catalog` adds optional publisher, descriptive and access metadata. `Descriptor` optionally carries format-neutral headless capabilities. Revisions are always explicit externally supplied snapshots, while capabilities are bound to descriptor `sha256`/`size` and the catalog revision.

```json
{
  "format": 1,
  "id": "pubdemo:characters",
  "revision": "r1",
  "publisher": "publisher.example",
  "title": "Independent character publisher",
  "description": "Reusable skeletal character assets",
  "access": {
    "visibility": "public"
  },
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
        {
          "id": "pubdemo:models/hero.bin",
          "revision": "1",
          "sha256": "…64 lowercase hex…"
        }
      ],
      "capabilities": {
        "format": "gltf",
        "mediaType": "model/gltf+json",
        "gltf": {
          "version": 2,
          "counts": { "meshes": 1, "skins": 1, "animations": 0 },
          "capabilities": {
            "renderable": true,
            "animationOnly": false,
            "skinned": true,
            "static": false,
            "clipCount": 0,
            "jointCount": 65
          },
          "clips": [],
          "skeletons": [["Armature", "root", "pelvis"]],
          "skeletonParents": [[null, "Armature", "root"]],
          "bounds": { "min": [-0.93, -0.01, -0.16], "max": [0.93, 1.81, 0.13] },
          "embedded": { "buffers": 0, "images": 0 }
        }
      }
    }
  ]
}
```

`access.visibility` is `public`, `restricted` or `private`:

| Visibility | Discovery | Read/use |
| --- | --- | --- |
| `public` | Listed when policy allows | Allowed when policy allows |
| `restricted` | Listed only for matching account/realm/deployment subjects | Requires matching subject or explicit `grantedCollections` |
| `private` | Not listed; use its collection ref directly | Requires matching subject or explicit `grantedCollections` |

`accounts`, `realms` and `deployments` constrain restricted/private collections. These are collection-access subjects, not cross-realm account federation.

### Capability metadata

`inspectEngineContent()` from `src/resources/engineContent.ts` is the shared headless parser for all publishers. `src/resources/capabilities.ts` strips namespaces, inspects glTF/GLB bytes and returns the same `ResourceCapabilities` shape for any resource ID. It extracts:

- format/media type
- renderable/static/skinned/animation-only classification
- clip names, durations and channel counts
- skeleton joint names, skeleton parent names and geometry bounds
- declared external dependency paths (resolved into descriptor dependencies by pack/engine tooling)

Payloads are never inspected merely because a catalog was listed. `publish()` computes and binds capabilities automatically. `Resources.capabilities(ref, { verify: true })` recomputes from the fetched bytes and rejects forged metadata. Trusted metadata-only engine content is the only special trust shortcut because its index revision commits to every descriptor/capability digest; servers still reject payload reads explicitly.

### Reusable structured definitions (R1 contract)

R1 does not migrate authoring schemas, but establishes the contract those schemas must use:

- Structured reusable definitions live in immutable collections, not inherently inside a zone, realm, `GameLibrary` or RPG catalog.
- Every definition descriptor names its exact resource `revision`/`sha256` and lists all referenced resources in `dependencies` and any needed collections in `Catalog.requires`. Typed validation belongs at publication/load time for that kind (for example existing prefab/material/script validators).
- Audience remains explicit: client-runnable definitions and server-authoritative definitions are separated; server-only resources are excluded from client closures.
- Existing kinds already cover prefabs (`prefab`), materials (`material`), scripts (`script`), textures (`texture`), models (`model`), binary dependencies (`binary`), opaque structured/text data (`content`), zones (`zone`) and gameplay compositions (`library`).
- R2/R3 will introduce the standalone character-representation resource schema (JSON `ModelRepresentation` with model/part dependencies) and C4 the animation binding profile schema, without creating appearance-specific or animation-specific transport. Collections and dependencies are the only sharing mechanism; `GameLibrary` remains an optional gameplay composition, not a prerequisite for consuming a model, prefab or representation.

## Trusted sources and namespace authority

A `ContentSource` is a thin provider over a collection: `discover()` (refs only), `catalog()` (metadata only) and `read()`. Sources are created from operator/application configuration using `createContentSource()` or `parseContentSourceConfigs()`.

```yaml
# Application/operator configuration (never authored entity data)
- id: engine
  kind: engine
- id: publisher-http
  kind: http
  baseUrl: https://publisher.example/content/
  trust:
    publisher: publisher.example
    namespaces: [pubdemo]
    collections: [pubdemo:characters]   # optional exact allowlist
    allowServerResources: false
    allowExecution: false
- id: local-pack
  kind: local
  path: ./content/local-pack
  trust:
    publisher: local.publisher
    namespaces: [localpack]
```

Rules enforced before a source contributes to a scope:

- `trust.publisher` must match the catalog's declared `publisher` when present; HTTP publishers must declare it.
- Collection and resource namespaces must be in `trust.namespaces`.
- `trust.collections` can restrict a source to exact collection IDs.
- `trust.allowedKinds` can restrict resource kinds.
- Server-audience resources require `allowServerResources: true` in trust.
- Namespace authority cannot overlap between different trusted publishers in one scope (`validateTrustedSources`).
- `engine` namespace is reserved for publisher `inkforge`.

### Local and portable sources

`localPackSource()` wraps a loose `pack.yaml` directory or a portable `.zip` (`manifest.json`) using the existing pack adapters. `pack.yaml` and manifests now preserve `publisher`, `title`, `description` and `access`, and `.zip` manifests preserve descriptor capabilities. `writePack()` verifies capabilities when exporting.

`collectionSource()` adapts any existing `Collection` for hosts or tests. `engineSource()` exposes the generated `engine:content` runtime through the same provider contract. Explicitly trusted local unpublished collections (for example an in-progress authoring collection without immutable size/digest fields) are supported with `allowEditable: true`; HTTP and pack sources remain published-only.

## Static HTTP publisher layout

An independent publisher only needs a static file server; no Inkforge gateway is required. `writeStaticPublisher()` generates this layout:

```text
<baseUrl>/
  index.json
    {
      "schema": 1,
      "publisher": "publisher.example",
      "collections": [
        {
          "id": "pubdemo:characters",
          "revision": "r1",
          "catalog": "catalogs/<hex-id>/<hex-revision>.json",
          "catalogSha256": "…64 lowercase hex…"
        }
      ]
    }
  catalogs/<hex-id>/<hex-revision>.json   # catalog with publisher + capabilities
  resources/<sha256>                      # digest-addressed verified bytes
```

```ts
import { writeStaticPublisher } from '../src/resources/staticPublisher'

await writeStaticPublisher('public/publishers/demo', {
  publisher: 'publisher.example',
  collections: [collection],
})
```

Rules for `httpPublisherSource()`:

- Base URL must be `http:`/`https:` without credentials, query or fragment.
- Index and catalog sizes are bounded (1 MiB index, 4 MiB catalog); resource reads are bounded by `maxResourceBytes` (default 32 MiB, max 256 MiB) and time out (`timeoutMs`, default 15 s, max 120 s). Parsed catalog metadata is LRU-bounded by `maxCachedCatalogs` (default 64, max 1024); caller cancellation is honored even for cached metadata.
- Catalog/redirect/resource paths are relative to the configured base URL; traversal, absolute URLs, encoded `..`, query/fragment suffixes and paths escaping the base path/origin are rejected.
- Redirects are denied by default. `allowSameOriginRedirects` permits at most three redirects within the same origin and base path.
- The index publisher must equal trusted publisher; catalog publisher must equal it too; every namespace must be authorized. `catalogSha256` is required so a collection revision binds an immutable catalog document as well as immutable resource digests.
- Reads verify `Content-Length` and streamed byte length, SHA-256 and declared capabilities.
- Published static files are public by design; `writeStaticPublisher` rejects non-public collections and server-audience resources. Restricted/private content belongs behind an authorized source/cache, not an unauthenticated static directory.

## Authorized content scopes

`ContentScope` combines trusted sources, an optional consumer (`account`, `realm`, `deployment`), audience (`client` or `server`) and operator policy.

```ts
import { ContentScope } from '../src/resources/contentScope'
import { httpPublisherSource } from '../src/resources/sources'

const source = httpPublisherSource({
  id: 'publisher-http',
  baseUrl: 'https://publisher.example/content/',
  trust: { publisher: 'publisher.example', namespaces: ['pubdemo'] },
})

const scope = new ContentScope({
  sources: [source],
  consumer: { realm: 'vale', deployment: 'prod-eu' },
  policy: {
    allowedPublishers: ['publisher.example'],
    allowedKinds: ['model', 'texture', 'binary', 'prefab'],
    allowExecution: false,
  },
})

const discovery = await scope.discover() // index + catalogs, no payload downloads
const resolution = await scope.resolve(discovery.collections[0].ref)
const plan = resolution.resources.plan('pubdemo:models/hero.gltf') // descriptors only
const bytes = await resolution.resources.read('pubdemo:models/hero.gltf') // one payload
const all = await resolution.resources.resolve('pubdemo:models/hero.gltf') // closure
resolution.release()
scope.dispose()
```

Policy fields: `allowedPublishers`/`deniedPublishers`, `allowedCollections`/`deniedCollections`, `allowedKinds`/`deniedKinds`, `allowedFormats`/`deniedFormats`, `allowedModelCapabilities`/`deniedModelCapabilities` (`renderable`, `animationOnly`, `skinned`, `static`), `allowExecution`, `grantedCollections`, `maxCollectionsPerSource` (default 1024) and `maxCatalogMetadata` (default 256). Policy denials take precedence for discovery and resolution.

### Revision-aware resolution and cache reuse

Each `research = scope.resolve(collectionRef)` builds a fresh `Resources` resolver over that collection's exact required dependency closure. Two resolutions can therefore use different revisions of the same logical resource ID simultaneously. Collection/resource IDs stay stable; revisions/digests distinguish bytes.

- Verified client bytes are cached by digest in the scope's `DownloadCache` (host-provided or in-memory scoped store). Multiple resolutions and independent consumers sharing that cache do not re-download identical digests.
- `ResourceSharedCache` (optional per scope) retains a bounded amount of verified bytes by digest and coalesces in-flight reads across separate resolvers. Failed loads are never cached.
- `Resources.decode()` caches are per resolver and key by resource ID, while each resolver is revision-scoped. `ModelAssetCache` keys templates by `id@sha256`.
- Access authorization is checked on every `catalog()`, `openCollection()`, `resolve()` and resource read; previously cached bytes do not bypass a denied/revoked scope.
- `ContentScope.dispose()` releases active resolutions, catalog references, shared bytes and owned cache store; `clearCache()` drops discovery metadata/source caches. Catalog metadata entries are bounded (`maxCatalogMetadata`, 8–4096). Zone transitions should keep a long-lived scope/sources/cache and build fresh `ContentResolution` objects rather than discarding the available content universe.

## Server/client resolution parity

`serverScope.validateClientClosure(collectionRef)` creates a client-audience view over the same trusted sources/policy and resolves the collection's client-safe closure:

- Client resources resolve against the same authorized closure the intended consumer can resolve.
- Server-audience resources and scripts are excluded from the client resolver.
- A client resource whose dependency requires a server-private resource fails resolution instead of silently publishing a broken projection.
- An ambient server `assets/` directory does not satisfy this contract unless the corresponding trusted source/collection is available to the client scope.

`Server/packages/server/content.ts` accepts an optional `contentScope` in `PrepareOptions`; when supplied, explicit packs are checked through this closure contract before projection. The existing ambient `sharedAssets` path remains for R1 compatibility and is scheduled for replacement in R2.

## Characteristics and limits

- Catalog metadata and payload bytes are separate lazy reads; static publisher discovery touches only `index.json` and catalog JSON.
- Pack/directory source construction reads only the manifest/index; `pack.yaml` source-layout hashing/inspection happens when that local pack is first opened.
- Shared metadata is bounded by `maxCollectionsPerSource` (default 1024; max 4096), catalog resources remain capped at 4096, and `ResourceSharedCache` bytes by `maxBytes` (default 64 MiB).
- No central content service, marketplace, account federation, persistent character appearance migration or host UI browsing is required or implemented by R1.

## R2 migration paths

R1 intentionally leaves these legacy paths for R2:

1. Zones, bundled libraries and `importContent()` still embed/copy resources into zone documents.
2. `Server/packages/server/content.ts` still discovers ambient `sharedAssets` and projects per-zone `world:libraries/...` resources.
3. `downloadZone()` still mounts a fresh resolver per remote zone from `Welcome.catalogs` rather than a long-lived authorized content scope.
4. Studio model pickers still enumerate bundled engine metadata plus local zone assets; generic `modelEntriesFromDescriptors()` is ready for scope-backed pickers.
5. Shared-library authoring still writes `assets/` files/libraries directly instead of independent immutable collection publication.
6. Player appearance remains zone/RPG-derived (R3); personal-space restrictions and quotas are unchanged.

## C4 integration requirement

C3 per-part skeletal transforms are implemented in cloned part materials after skinning. C4 must keep the same transform convention consistent across shadow/depth materials, selection/raycast bounds, target outline proxies and attachment calculations when the animation controller is introduced. R1 does not implement that controller or change C3 rendering behavior.
