import { useEffect, useId, useRef, useState } from 'react';
import { GatewayModelPreview, formatBytes } from './GatewayModelPreview';
import {
  Copy,
  Download,
  Eye,
  LogOut,
  RefreshCw,
  Share2,
  Upload,
  X,
} from 'lucide-react';
import type { Session } from '../engine/session';
import { RealmLogin } from '../multiplayer/RealmLogin';
import type { RealmSession } from '../multiplayer/client';
import type { GatewayContentSession } from '../resources/gatewayContent';
import type {
  ContentGrant,
  ContentGrantLevel,
  ContentGrantSubjectKind,
  ContentResourceDetail,
  ContentResourceSummary,
  ContentRevisionSummary,
  ContentVisibility,
} from '../../Server/packages/shared/content';
import { payloadRequiredReferences } from '../resources/authoringSchemas';
import {
  describePublicationPlan,
  executePublicationPlan,
  planMaterialFromTextures,
  planProjectGameplayPublication,
  planProjectMaterialPublication,
  planProjectModelPublication,
  planProjectPrefabPublication,
  planGatewayPrefabPublication,
  planProjectScriptPublication,
  planRepresentationPublication,
  type PublicationPlan,
} from '../resources/authoringPublish';
import { exportPortableResourcePack } from '../resources/authoringExport';
import { prefabSourceFor } from '../engine/prefab';
import { reference, type Ref } from '../resources/catalog';
import { formatExportBlocker } from '../resources/restrictions';

function exportPolicyRestrictions(allowExport: boolean): Array<'export'> {
  return allowExport ? [] : ['export'];
}

function latestRevision(
  detail: ContentResourceDetail,
  state: 'draft' | 'published',
): ContentRevisionSummary | undefined {
  const revision = state === 'published' ? detail.publishedRevision : detail.draftRevision;
  if (revision) return detail.revisions.find((entry) => entry.revision === revision);
  const matches = detail.revisions.filter((entry) => entry.state === state);
  return matches[matches.length - 1];
}

function canEditDetail(session: GatewayContentSession, detail: ContentResourceDetail | undefined) {
  if (!detail) return false;
  if (detail.grants !== undefined) return true;
  if (detail.owner.kind === 'account' && detail.owner.id === session.account.toLowerCase()) return true;
  return session.can('content.manage');
}

function canShareDetail(session: GatewayContentSession, detail: ContentResourceDetail | undefined) {
  if (!detail || !session.canPublish()) return false;
  if (session.can('content.manage')) return true;
  return detail.owner.kind === 'account' && detail.owner.id === session.account.toLowerCase();
}

type ProjectKind = 'prefab' | 'material' | 'model' | 'script' | 'rpg' | 'ai';

const projectKindLabel: Record<ProjectKind, string> = {
  prefab: 'Prefab',
  material: 'Material',
  model: 'Model (Yam)',
  script: 'Lua script',
  rpg: 'RPG / narrative package',
  ai: 'AI behaviour package',
};

const EDITABLE_KINDS = ['script', 'representation', 'model-regions', 'animation-profile', 'rpg', 'ai', 'prefab'] as const;

export function GatewayContentModal({
  s,
  open,
  onClose,
}: {
  s: Session;
  open: boolean;
  onClose: () => void;
}) {
  const [session, setSession] = useState<GatewayContentSession>();
  const [items, setItems] = useState<ContentResourceSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [kindFilter, setKindFilter] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [listLoading, setListLoading] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [selected, setSelected] = useState<ContentResourceDetail>();
  const [preview, setPreview] = useState<{ id: string; revision?: string }>();
  const previewRef = useRef<HTMLDivElement>(null);
  const duplicateHintId = useId();
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<ContentVisibility>('public');
  const [allowExport, setAllowExport] = useState(true);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [textureOptions, setTextureOptions] = useState<ContentResourceSummary[]>([]);
  const [modelOptions, setModelOptions] = useState<ContentResourceSummary[]>([]);
  const [projectKind, setProjectKind] = useState<ProjectKind>('prefab');
  const [projectId, setProjectId] = useState('');
  const [projectPath, setProjectPath] = useState('');
  const [projectTitle, setProjectTitle] = useState('');
  const [plan, setPlan] = useState<PublicationPlan>();
  const [planError, setPlanError] = useState('');
  const [planBusy, setPlanBusy] = useState(false);
  const [materialColor, setMaterialColor] = useState('');
  const [materialNormal, setMaterialNormal] = useState('');
  const [materialEmissive, setMaterialEmissive] = useState('');
  const [materialHeight, setMaterialHeight] = useState('');
  const [representationBase, setRepresentationBase] = useState('');
  const [representationParts, setRepresentationParts] = useState<string[]>([]);
  const [prefabModel, setPrefabModel] = useState('');
  const [prefabMaterial, setPrefabMaterial] = useState('');
  const [materialOptions, setMaterialOptions] = useState<ContentResourceSummary[]>([]);
  const [duplicatePath, setDuplicatePath] = useState('');
  const [shareVisibility, setShareVisibility] = useState<ContentVisibility>('public');
  const [shareGrants, setShareGrants] = useState<ContentGrant[]>([]);
  const [grantKind, setGrantKind] = useState<ContentGrantSubjectKind>('account');
  const [grantId, setGrantId] = useState('');
  const [grantLevel, setGrantLevel] = useState<ContentGrantLevel>('read');
  const [editSource, setEditSource] = useState('');
  const [editRevision, setEditRevision] = useState('');
  const [editDirty, setEditDirty] = useState(false);

  const zone = s.zone;
  const projectOptions = (() => {
    if (projectKind === 'prefab') return Object.keys(zone.prefabs);
    if (projectKind === 'material') return zone.library.surfaces.map((surface) => surface.id);
    if (projectKind === 'model')
      return Object.entries(zone.assets)
        .filter(([, asset]) => asset.kind === 'yam')
        .map(([id]) => id);
    if (projectKind === 'script') return Object.keys(zone.scripts);
    return [];
  })();
  const selectedDescriptor = selected
    ? session?.catalog?.resources.find(
        (entry) =>
          entry.id === selected.id && entry.revision === selected.publishedRevision,
      )
    : undefined;
  const editableSelected =
    !!selected &&
    (EDITABLE_KINDS as readonly string[]).includes(selected.kind) &&
    !!session &&
    canEditDetail(session, selected);
  const canDuplicate =
    !!selected &&
    !!session &&
    session.canAuthor() &&
    (Boolean(selected.publishedRevision) || canEditDetail(session, selected));
  const canShare = !!session && canShareDetail(session, selected);
  const selectedPolicyRevision = selected
    ? latestRevision(selected, selected.draftRevision ? 'draft' : 'published') ??
      selected.revisions[selected.revisions.length - 1]
    : undefined;
  const publishedPolicy = selected ? latestRevision(selected, 'published') : undefined;
  const selectedPolicyBlockers = selectedPolicyRevision?.restrictionBlockers ?? [];
  const publishedPolicyBlockers = publishedPolicy?.restrictionBlockers ?? [];
  const selectedPolicyBlocked =
    selectedPolicyRevision?.effectiveRestrictions?.includes('export') ?? false;
  const publishedPolicyBlocked =
    publishedPolicy?.effectiveRestrictions?.includes('export') ?? false;
  const selectedPolicyLocked = selectedPolicyBlockers.some(
    (blocker) => blocker.inherited || blocker.authority !== 'creator',
  );
  const canChangeExportPolicy =
    !!session &&
    !!selected &&
    !!selectedPolicyRevision &&
    ((selected.owner.kind === 'account' &&
      selected.owner.id === session.account.toLowerCase()) ||
      session.can('content.manage')) &&
    (selected.draftRevision ? session.canAuthor() : session.canPublish());
  const rawDuplicateBlocked =
    selectedPolicyBlocked &&
    !!selected &&
    ['model', 'texture', 'binary', 'content', 'script'].includes(selected.kind);
  const duplicateDisabledReason = rawDuplicateBlocked
    ? selectedPolicyBlockers.length > 0
      ? `Cannot duplicate: ${formatExportBlocker(selectedPolicyBlockers[0])}`
      : 'Raw export-restricted content cannot be duplicated into another independent resource.'
    : !session?.canAuthor()
      ? 'This account lacks content authoring permission.'
      : undefined;

  useEffect(() => {
    if (preview) {
      previewRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [preview]);

  const loadOptions = async (active: GatewayContentSession) => {
    const [textures, models] = await Promise.all([
      active.list({ kind: 'texture', limit: 100 }),
      active.list({ kind: 'model', limit: 100 }),
    ]);
    const materials = await active.list({ kind: 'material', limit: 100 });
    if (s.gatewayContent !== active) return;
    setTextureOptions(textures.resources);
    setModelOptions(models.resources);
    setMaterialOptions(materials.resources);
    if (!materialColor && textures.resources[0]) setMaterialColor(textures.resources[0].id);
    if (!representationBase && models.resources[0]) setRepresentationBase(models.resources[0].id);
    if (!prefabModel && models.resources[0]) setPrefabModel(models.resources[0].id);
    if (!prefabMaterial && materials.resources[0]) setPrefabMaterial(materials.resources[0].id);
  };

  useEffect(() => {
    if (!open) return;
    setError('');
    const existing = s.gatewayContent;
    if (existing) {
      setSession(existing);
      void (async () => {
        try {
          await existing.list({ limit: 1 });
          if (!existing.catalog) await existing.refreshCatalog();
          await loadOptions(existing);
          if (s.gatewayContent === existing) setRefreshTick((value) => value + 1);
        } catch (err) {
          if (s.gatewayContent === existing) setError((err as Error).message);
        }
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || !session || !s.gatewayContent || s.gatewayContent !== session) return;
    let active = true;
    const timer = setTimeout(() => {
      setListLoading(true);
      void session
        .list({
          passive: !!s.remoteAuthor?.space?.pocket,
          ...(kindFilter ? { kind: kindFilter as ContentResourceSummary['kind'] } : {}),
          ...(search.trim() ? { q: search.trim() } : {}),
          includeDrafts: true,
          limit: 50,
          offset: page * 50,
        })
        .then((result) => {
          if (!active || s.gatewayContent !== session) return;
          setItems(result.resources);
          setTotal(result.total);
          if (page > 0 && result.resources.length === 0 && result.total > 0) {
            setPage(Math.max(0, Math.ceil(result.total / 50) - 1));
          }
        })
        .catch((err) => {
          if (!active || s.gatewayContent !== session) return;
          setItems([]);
          setTotal(0);
          setError((err as Error).message);
        })
        .finally(() => {
          if (active) setListLoading(false);
        });
    }, 120);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, session, kindFilter, search, page, refreshTick, s.gatewayContent]);

  useEffect(() => {
    if (!session) return;
    const off = session.onInvalidate((reason) => {
      setSession(undefined);
      setItems([]);
      setTotal(0);
      setSelected(undefined);
      setPreview(undefined);
      setPlan(undefined);
      setPlanError('');
      setEditSource('');
      setEditRevision('');
      setEditDirty(false);
      setTextureOptions([]);
      setModelOptions([]);
      setMaterialOptions([]);
      setError(reason);
      s.notify();
    });
    return () => {
      off();
    };
  }, [session, s]);

  useEffect(() => {
    if (!selected || !session) {
      setEditSource('');
      setEditRevision('');
      setEditDirty(false);
      return;
    }
    setShareVisibility(selected.visibility);
    setShareGrants(
      (selected.grants ?? []).map((grant) => ({
        subjectKind: grant.subjectKind,
        subjectId: grant.subjectId,
        level: grant.level,
      })),
    );
    setDuplicatePath('');
    setPreview(undefined);
    if (
      !(EDITABLE_KINDS as readonly string[]).includes(selected.kind) ||
      !canEditDetail(session, selected)
    ) {
      setEditSource('');
      setEditRevision('');
      setEditDirty(false);
      return;
    }
    const revision = latestRevision(
      selected,
      selected.publishedRevision ? 'published' : 'draft',
    );
    if (!revision) {
      setEditSource('');
      return;
    }
    let active = true;
    void session
      .fetchBlob(selected.id, revision.revision)
      .then((blob) => blob.text())
      .then((text) => {
        if (active) {
          setEditSource(text);
          setEditRevision(revision.revision);
          setEditDirty(false);
        }
      })
      .catch(() => {
        if (active) {
          setEditSource('');
          setEditRevision(revision.revision);
          setEditDirty(false);
        }
      });
    return () => {
      active = false;
    };
  }, [session, selected?.id, selected?.publishedRevision, selected?.draftRevision, selected?.grants]);

  if (!open) return null;

  const connect = async (realm: RealmSession) => {
    setBusy(true);
    setError('');
    try {
      const connection = s.attachGatewayContent(realm);
      await connection.list({ limit: 1 });
      await connection.refreshCatalog();
      setSession(connection);
      await loadOptions(connection);
      setRefreshTick((value) => value + 1);
      void s.syncAuthoringResources({ force: true }).catch(() => undefined);
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = () => {
    if (session) s.signOutGatewayContent(session);
    else s.gatewayContent = undefined;
    setSession(undefined);
    setItems([]);
    setTotal(0);
    setSearch('');
    setKindFilter('');
    setPage(0);
    setSelected(undefined);
    setPreview(undefined);
    setFiles([]);
    setPlan(undefined);
    setEditSource('');
    setTextureOptions([]);
    setModelOptions([]);
    setMaterialOptions([]);
    s.notify();
  };

  const selectItem = async (active: GatewayContentSession, id: string) => {
    setError('');
    setBusy(true);
    try {
      const detail = await active.detail(id);
      if (s.gatewayContent !== active) return;
      setSelected(detail);
      setEditSource('');
      setEditRevision('');
      setEditDirty(false);
      setPreview(undefined);
      setPlan(undefined);
      setPlanError('');
    } catch (err) {
      if (s.gatewayContent === active) setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const refreshSelected = async (active: GatewayContentSession, id: string) => {
    const detail = await active.detail(id);
    if (s.gatewayContent !== active) return;
    if (selected?.id !== id) {
      setEditSource('');
      setEditRevision('');
      setEditDirty(false);
    }
    setSelected(detail);
    setRefreshTick((value) => value + 1);
    await loadOptions(active).catch(() => undefined);
  };

  const importModel = async (publish: boolean) => {
    if (!session || !files.length) return;
    setBusy(true);
    setError('');
    try {
      const detail = await session.importModel(files, {
        publish,
        title: title.trim() || undefined,
        description: description.trim() || undefined,
        visibility,
        restrictions: exportPolicyRestrictions(allowExport),
      });
      await refreshSelected(session, detail.id);
      setPreview(detail.kind === 'model' ? { id: detail.id } : undefined);
      setTitle('');
      setDescription('');
      setFiles([]);
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const publishDraft = async () => {
    if (!session || !selected) return;
    const draft = latestRevision(selected, 'draft');
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      const detail = await session.publish(selected.id, draft.revision);
      await refreshSelected(session, detail.id);
      setSelected(detail);
      s.toast(`Published ${detail.id} r${draft.revision}`);
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const reviewProjectPlan = async () => {
    if (!session) return;
    setPlanBusy(true);
    setPlanError('');
    setPlan(undefined);
    try {
      if (!session.canAuthor()) throw Error('This account lacks content authoring permission');
      if (!projectOptions.length && projectKind !== 'rpg' && projectKind !== 'ai') {
        throw Error(`The project has no ${projectKind} content to publish`);
      }
      if (projectKind !== 'rpg' && projectKind !== 'ai' && !projectId) {
        throw Error(`Choose a project ${projectKind}`);
      }
      const request = {
        ...(projectPath.trim() ? { path: projectPath.trim() } : {}),
        ...(projectTitle.trim() ? { title: projectTitle.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        visibility,
        restrictions: exportPolicyRestrictions(allowExport),
        publish: false,
      };
      const nextPlan =
        projectKind === 'prefab'
          ? await planProjectPrefabPublication(session, zone, projectId, request)
          : projectKind === 'material'
            ? await planProjectMaterialPublication(session, zone, projectId, request)
            : projectKind === 'model'
              ? await planProjectModelPublication(session, zone, projectId, request)
              : projectKind === 'script'
                ? await planProjectScriptPublication(session, zone, projectId, request)
                : await planProjectGameplayPublication(session, zone, projectKind, request);
      setPlan(nextPlan);
    } catch (err) {
      setPlanError((err as Error).message);
    } finally {
      setPlanBusy(false);
    }
  };

  const reviewMaterialPlan = async () => {
    if (!session) return;
    setPlanBusy(true);
    setPlanError('');
    setPlan(undefined);
    try {
      if (!materialColor) throw Error('Choose a base colour texture');
      const nextPlan = await planMaterialFromTextures(session, {
        ...(projectPath.trim() ? { path: projectPath.trim() } : {}),
        ...(projectTitle.trim() ? { title: projectTitle.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        visibility,
        restrictions: exportPolicyRestrictions(allowExport),
        publish: false,
        textures: {
          color: materialColor,
          ...(materialNormal ? { normal: materialNormal } : {}),
          ...(materialEmissive ? { emissive: materialEmissive } : {}),
          ...(materialHeight ? { height: materialHeight } : {}),
        },
      });
      setPlan(nextPlan);
    } catch (err) {
      setPlanError((err as Error).message);
    } finally {
      setPlanBusy(false);
    }
  };

  const migrateAppearances = async () => {
    if (!session || !confirm(
      `Publish this zone’s local region sets and representations as ${visibility} resources and replace local assignments with pinned gateway revisions?`,
    )) return;
    setPlan(undefined);
    setPlanBusy(true);
    setPlanError('');
    try {
      await s.migrateLocalAppearances(visibility);
      setRefreshTick((tick) => tick + 1);
    } catch (err) {
      setPlanError((err as Error).message);
    } finally {
      setPlanBusy(false);
    }
  };

  const reviewRepresentationPlan = async () => {
    if (!session) return;
    setPlanBusy(true);
    setPlanError('');
    setPlan(undefined);
    try {
      if (!representationBase) throw Error('Choose a base model');
      const nextPlan = await planRepresentationPublication(session, {
        ...(projectPath.trim() ? { path: projectPath.trim() } : {}),
        ...(projectTitle.trim() ? { title: projectTitle.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        visibility,
        restrictions: exportPolicyRestrictions(allowExport),
        publish: false,
        base: representationBase,
        parts: representationParts.map((mesh) => ({ mesh })),
      }, zone);
      setPlan(nextPlan);
    } catch (err) {
      setPlanError((err as Error).message);
    } finally {
      setPlanBusy(false);
    }
  };

  const reviewGatewayPrefabPlan = async () => {
    if (!session) return;
    setPlanBusy(true);
    setPlanError('');
    setPlan(undefined);
    try {
      if (!prefabModel) throw Error('Choose a gateway model');
      const nextPlan = await planGatewayPrefabPublication(session, {
        ...(projectPath.trim() ? { path: projectPath.trim() } : {}),
        ...(projectTitle.trim() ? { title: projectTitle.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        visibility,
        restrictions: exportPolicyRestrictions(allowExport),
        publish: false,
        model: prefabModel,
        ...(prefabMaterial ? { material: prefabMaterial } : {}),
      });
      setPlan(nextPlan);
    } catch (err) {
      setPlanError((err as Error).message);
    } finally {
      setPlanBusy(false);
    }
  };

  const executePlan = async (publishNow: boolean) => {
    if (!session || !plan) return;
    setPlanBusy(true);
    setPlanError('');
    try {
      if (publishNow && !session.canPublish()) {
        throw Error('This account lacks content publishing permission');
      }
      const result = await executePublicationPlan(session, plan, publishNow);
      if (s.gatewayContent !== session) return;
      if (selected?.id !== result.root.id) {
        setEditSource('');
        setEditRevision('');
        setEditDirty(false);
      }
      setSelected(result.root);
      setPlan(undefined);
      setPlanError('');
      setRefreshTick((value) => value + 1);
      await loadOptions(session).catch(() => undefined);
      if (result.root.kind === 'model') setPreview({ id: result.root.id });
      s.toast(
        `${publishNow ? 'Published' : 'Saved draft'} ${result.root.id}` +
          (result.committed.size > 1 ? ` with ${result.committed.size} resources` : ''),
      );
      s.notify();
    } catch (err) {
      setPlanError((err as Error).message);
    } finally {
      setPlanBusy(false);
    }
  };

  const duplicateSelected = async () => {
    if (!session || !selected) return;
    setBusy(true);
    setError('');
    try {
      const detail = await session.duplicate(selected.id, {
        ...(duplicatePath.trim() ? { path: duplicatePath.trim() } : {}),
        visibility: selected.visibility,
        publish: false,
      });
      setEditSource('');
      setEditRevision('');
      setEditDirty(false);
      await refreshSelected(session, detail.id);
      s.toast(`Duplicated ${selected.id} as ${detail.id}`);
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addGrant = () => {
    const subjectId = grantId.trim();
    if (!subjectId) return;
    setShareGrants((current) => {
      const rest = current.filter(
        (grant) => !(grant.subjectKind === grantKind && grant.subjectId === subjectId),
      );
      return [...rest, { subjectKind: grantKind, subjectId, level: grantLevel }];
    });
    setGrantId('');
  };

  const applySharing = async () => {
    if (!session || !selected) return;
    setBusy(true);
    setError('');
    try {
      const detail = await session.updateAccess(selected.id, {
        visibility: shareVisibility,
        grants: shareGrants,
      });
      setSelected(detail);
      setRefreshTick((value) => value + 1);
      s.toast(`Updated sharing for ${detail.id}`);
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const resolveEditedDependencies = async (
    active: GatewayContentSession,
    bytes: Uint8Array<ArrayBuffer>,
    previous: ContentRevisionSummary | undefined,
  ): Promise<Ref[]> => {
    if (!selected) return [];
    const required = payloadRequiredReferences(selected.kind, selected.id, bytes);
    if (!required.length) {
      return previous?.dependencies ?? [];
    }
    const deps: Ref[] = [];
    for (const requirement of required) {
      const existing = previous?.dependencies.find((dep) => dep.id === requirement.id);
      if (existing) {
        deps.push(existing);
        continue;
      }
      if (requirement.id.startsWith('engine:')) {
        const bundled = s.resources.describe(requirement.id);
        deps.push(
          reference({
            id: bundled.id,
            revision: bundled.revision,
            ...(bundled.sha256 ? { sha256: bundled.sha256 } : {}),
          }),
        );
        continue;
      }
      const descriptor = active.catalog?.resources.find(
        (entry) => entry.id === requirement.id && entry.kind === requirement.kind,
      );
      if (descriptor) {
        deps.push(
          reference({
            id: descriptor.id,
            revision: descriptor.revision,
            ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
          }),
        );
        continue;
      }
      const detail = await active.detail(requirement.id);
      const revision = detail.revisions.find(
        (entry) => entry.revision === detail.publishedRevision && entry.kind === requirement.kind,
      );
      if (!revision) {
        throw Error(
          `Edited definition references ${requirement.kind} ${requirement.id}, which is not published or authorized`,
        );
      }
      deps.push(
        reference({
          id: revision.id,
          revision: revision.revision,
          ...(revision.sha256 ? { sha256: revision.sha256 } : {}),
        }),
      );
    }
    return deps;
  };

  const saveEditedSource = async (publishNow: boolean) => {
    if (!session || !selected || !editSource.trim()) return;
    setBusy(true);
    setError('');
    try {
      if (!session.canAuthor()) throw Error('This account lacks content authoring permission');
      if (publishNow && !session.canPublish()) {
        throw Error('This account lacks content publishing permission');
      }
      const bytes = new TextEncoder().encode(editSource) as Uint8Array<ArrayBuffer>;
      const previous = selected.revisions.find((entry) => entry.revision === editRevision);
      const dependencies = await resolveEditedDependencies(session, bytes, previous);
      const uploaded = await session.uploadBlob(new Blob([bytes]));
      const committed = await session.commit(
        {
          id: selected.id,
          kind: selected.kind,
          audience: selected.audience,
          visibility: selected.visibility,
          ...(selected.title ? { title: selected.title } : {}),
          ...(selected.description ? { description: selected.description } : {}),
          sha256: uploaded.sha256,
          dependencies,
          publish: false,
        },
        false,
      );
      let detail = committed;
      if (publishNow) {
        detail = await session.publish(selected.id, undefined, false);
      }
      await session.refreshCatalog().catch(() => undefined);
      await refreshSelected(session, selected.id);
      setEditDirty(false);
      setSelected(detail);
      s.toast(
        `${publishNow ? 'Published' : 'Saved draft'} ${detail.id} ${publishNow ? 'r' + detail.publishedRevision : 'draft'}`,
      );
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const placeSelectedReference = async () => {
    if (!session || !selected || !selectedDescriptor) return;
    setBusy(true);
    setError('');
    try {
      const pinned = await s.ensureAuthoringResource(selectedDescriptor);
      if (pinned.kind === 'prefab') {
        const source = prefabSourceFor(s.zone, pinned.id, pinned);
        if (!source) throw Error(`Prefab source ${pinned.id} is unavailable`);
        s.placement = {
          prefab: source.prefab,
          ref: pinned.id,
          pin: reference(pinned),
        };
        s.scale = source.prefab.nodes[0]?.transform.scale ?? 1;
        s.rotation = source.prefab.nodes[0]?.transform.yaw ?? 0;
        s.shelf = 'Scene';
        onClose();
      } else if (pinned.kind === 'model') {
        s.placement = {
          prefab: { name: pinned.id, nodes: [] },
        };
        // Models are placed directly as entities; use a tiny temporary prefab
        // through the canonical entity shape.
        const { entity } = await import('../engine/scene');
        s.placement = {
          prefab: {
            name: pinned.id,
            nodes: [{ ...entity(pinned.id, {}, pinned.id), meshRef: reference(pinned) }],
          },
        };
        s.shelf = 'Scene';
        onClose();
      } else if (pinned.kind === 'script') {
        const target = s.current;
        if (target) s.edit({ scripts: [...target.scripts, { script: pinned.id, props: {} }] });
      } else if (pinned.kind === 'material') {
        const target = s.current;
        if (target?.solid)
          s.edit({ solid: { ...target.solid, material: pinned.id }, materialRef: reference(pinned) });
      }
      s.toast(`Pinned ${pinned.id} rev ${pinned.revision} in this environment`);
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const changeSelectedExport = async (allow: boolean) => {
    if (!session || !selected || !selectedPolicyRevision || policyBusy || selectedPolicyLocked) return;
    setPolicyBusy(true);
    setError('');
    try {
      const blob = await session.fetchBlob(selected.id, selectedPolicyRevision.revision);
      const uploaded = await session.uploadBlob(blob);
      const publish = !selected.draftRevision && !!selected.publishedRevision;
      await session.commit(
        {
          id: selected.id,
          kind: selected.kind,
          audience: selected.audience,
          visibility: selected.visibility,
          ...(selected.title ? { title: selected.title } : {}),
          ...(selected.description ? { description: selected.description } : {}),
          sha256: uploaded.sha256,
          dependencies: selectedPolicyRevision.dependencies,
          restrictions: allow ? [] : ['export'],
          publish,
        },
        false,
      );
      await session.refreshCatalog().catch(() => undefined);
      await refreshSelected(session, selected.id);
      const refreshed = await session.detail(selected.id);
      setSelected(refreshed);
      s.toast(
        allow
          ? `Allowed portable export for ${selected.id}`
          : `Restricted portable export for ${selected.id}`,
      );
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPolicyBusy(false);
    }
  };

  const changeOperatorExport = async (restricted: boolean) => {
    if (!session || !selected || policyBusy) return;
    setPolicyBusy(true);
    setError('');
    try {
      await session.setOperatorRestrictions(selected.id, restricted ? ['export'] : []);
      await refreshSelected(session, selected.id);
      const refreshed = await session.detail(selected.id);
      setSelected(refreshed);
      s.toast(
        restricted
          ? `Operator export restriction applied to ${selected.id}`
          : `Operator export restriction cleared for ${selected.id}`,
      );
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPolicyBusy(false);
    }
  };

  const exportPack = async () => {
    if (!session || !selected?.publishedRevision) return;
    setBusy(true);
    setError('');
    try {
      const pack = await exportPortableResourcePack(
        session,
        selected.id,
        selected.publishedRevision,
      );
      const url = URL.createObjectURL(pack.blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = pack.fileName;
      anchor.click();
      URL.revokeObjectURL(url);
      s.toast(
        `Exported ${pack.fileName} (${pack.included.length} resources${pack.engine.length ? `, ${pack.engine.length} engine refs` : ''})`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const draft = selected ? latestRevision(selected, 'draft') : undefined;
  const currentPublished = selected ? latestRevision(selected, 'published') : undefined;

  return (
    <div
      className="pal-modal-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pal-modal gateway-content-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Gateway content"
      >
        <div className="pal-modal-head">
          <div>
            <h3>Gateway content</h3>
            <small>
              {session
                ? `${session.gateway.name || session.gateway.url} · ${session.account} · namespace ${session.namespace} · ${formatBytes(session.quota.usedBytes)} committed + ${formatBytes(session.quota.pendingBytes ?? 0)} pending / ${formatBytes(session.quota.limitBytes)}`
                : 'Connect Studio to a gateway to author, publish, discover and share reusable content'}
            </small>
          </div>
          <button type="button" onClick={onClose} aria-label="Close gateway content">
            <X size={15} />
          </button>
        </div>

        <div className="pal-modal-body gateway-content-body">
          {error && (
            <div className="remote-error" role="alert">
              <strong>{error}</strong>
            </div>
          )}
          {planError && (
            <div className="remote-error" role="alert">
              <strong>{planError}</strong>
            </div>
          )}

          {!session ? (
            <div className="gateway-login">
              <RealmLogin onLogin={async (realm) => connect(realm)} />
            </div>
          ) : (
            <>
              <section className="pal-section gateway-publish-project">
                <h4>Publish project content</h4>
                <p className="field-hint">
                  Publish a reusable definition from the current project. Dependencies are identified for
                  review and existing gateway resources are referenced without uploading copies. Local
                  project files are never modified.
                </p>
                <div className="row gateway-import-row">
                  <label>
                    Content type
                    <select
                      aria-label="Project content type"
                      value={projectKind}
                      disabled={planBusy}
                      onChange={(e) => {
                        const next = e.target.value as ProjectKind;
                        setProjectKind(next);
                        setProjectId('');
                        setPlan(undefined);
                        setPlanError('');
                      }}
                    >
                      {(Object.keys(projectKindLabel) as ProjectKind[])
                        .filter(
                          (kind) =>
                            !s.remoteAuthor?.space?.pocket ||
                            ['material', 'prefab', 'model'].includes(kind),
                        )
                        .map((kind) => (
                          <option key={kind} value={kind}>
                            {projectKindLabel[kind]}
                          </option>
                        ))}
                    </select>
                  </label>
                  {projectKind !== 'rpg' && projectKind !== 'ai' && (
                    <label>
                      Project {projectKind}
                      <select
                        aria-label="Project resource"
                        value={projectId}
                        disabled={planBusy}
                        onChange={(e) => {
                          setProjectId(e.target.value);
                          setPlan(undefined);
                        }}
                      >
                        <option value="">Choose…</option>
                        {projectOptions.map((id) => (
                          <option key={id} value={id}>
                            {id}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label>
                    Gateway path
                    <input
                      type="text"
                      aria-label="Gateway resource path"
                      value={projectPath}
                      placeholder={
                        projectKind === 'prefab' ? 'prefabs/chair.json (automatic)' : 'automatic path'
                      }
                      disabled={planBusy}
                      onChange={(e) => setProjectPath(e.target.value)}
                    />
                  </label>
                </div>
                <div className="row gateway-import-row">
                  <label>
                    Title
                    <input
                      type="text"
                      aria-label="Project content title"
                      value={projectTitle}
                      placeholder="Optional display title"
                      disabled={planBusy}
                      onChange={(e) => setProjectTitle(e.target.value)}
                    />
                  </label>
                  <label>
                    Description
                    <input
                      type="text"
                      value={description}
                      placeholder="Optional description"
                      disabled={planBusy}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </label>
                  <label>
                    Visibility
                    <select
                      aria-label="New content visibility"
                      value={visibility}
                      disabled={planBusy}
                      onChange={(e) => setVisibility(e.target.value as ContentVisibility)}
                    >
                      <option value="public">Public</option>
                      <option value="restricted">Restricted</option>
                      <option value="private">Private</option>
                    </select>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={allowExport}
                      disabled={planBusy}
                      onChange={(e) => setAllowExport(e.target.checked)}
                    />{' '}
                    Allow portable content export
                  </label>
                  <button
                    type="button"
                    disabled={planBusy || busy || !session.canAuthor()}
                    onClick={() => void reviewProjectPlan()}
                  >
                    Review publication
                  </button>
                  {!s.remoteAuthor && !!(zone.representationResources?.length || zone.modelRegionResources?.length) && (
                    <button
                      type="button"
                      disabled={planBusy || busy || !session.canAuthor() || !session.canPublish()}
                      onClick={() => void migrateAppearances()}
                    >
                      Publish local appearances and replace assignments
                    </button>
                  )}
                </div>
              </section>

              <details className="pal-section gateway-publish-material">
                <summary>Create material from gateway textures</summary>
                <div className="row gateway-import-row">
                  <label>
                    Base texture
                    <select
                      aria-label="Base texture"
                      value={materialColor}
                      disabled={planBusy}
                      onChange={(e) => setMaterialColor(e.target.value)}
                    >
                      <option value="">Choose texture…</option>
                      {textureOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Normal
                    <select
                      aria-label="Normal texture"
                      value={materialNormal}
                      disabled={planBusy}
                      onChange={(e) => setMaterialNormal(e.target.value)}
                    >
                      <option value="">None</option>
                      {textureOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Emissive
                    <select
                      aria-label="Emissive texture"
                      value={materialEmissive}
                      disabled={planBusy}
                      onChange={(e) => setMaterialEmissive(e.target.value)}
                    >
                      <option value="">None</option>
                      {textureOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Height
                    <select
                      aria-label="Height texture"
                      value={materialHeight}
                      disabled={planBusy}
                      onChange={(e) => setMaterialHeight(e.target.value)}
                    >
                      <option value="">None</option>
                      {textureOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="row gateway-import-row">
                  <label>
                    Material path
                    <input
                      type="text"
                      aria-label="Material resource path"
                      value={projectPath}
                      placeholder="materials/material.yaml (automatic)"
                      disabled={planBusy}
                      onChange={(e) => setProjectPath(e.target.value)}
                    />
                  </label>
                  <label>
                    Title
                    <input
                      type="text"
                      aria-label="Material title"
                      value={projectTitle}
                      placeholder="Optional material title"
                      disabled={planBusy}
                      onChange={(e) => setProjectTitle(e.target.value)}
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={allowExport}
                      disabled={planBusy}
                      onChange={(e) => setAllowExport(e.target.checked)}
                    />{' '}
                    Allow portable content export
                  </label>
                  <button
                    type="button"
                    disabled={planBusy || busy || !session.canAuthor() || !materialColor}
                    onClick={() => void reviewMaterialPlan()}
                  >
                    Review material publication
                  </button>
                </div>
              </details>

              <details className="pal-section gateway-publish-prefab">
                <summary>Create prefab from gateway model and material</summary>
                <div className="row gateway-import-row">
                  <label>
                    Prefab model
                    <select
                      aria-label="Prefab model"
                      value={prefabModel}
                      disabled={planBusy}
                      onChange={(e) => setPrefabModel(e.target.value)}
                    >
                      <option value="">Choose model…</option>
                      {modelOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Prefab material
                    <select
                      aria-label="Prefab material"
                      value={prefabMaterial}
                      disabled={planBusy}
                      onChange={(e) => setPrefabMaterial(e.target.value)}
                    >
                      <option value="">None</option>
                      {materialOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Prefab path
                    <input
                      type="text"
                      aria-label="Prefab resource path"
                      value={projectPath}
                      placeholder="prefabs/furniture.json (automatic)"
                      disabled={planBusy}
                      onChange={(e) => setProjectPath(e.target.value)}
                    />
                  </label>
                  <label>
                    Title
                    <input
                      type="text"
                      aria-label="Prefab title"
                      value={projectTitle}
                      placeholder="Optional prefab title"
                      disabled={planBusy}
                      onChange={(e) => setProjectTitle(e.target.value)}
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={allowExport}
                      disabled={planBusy}
                      onChange={(e) => setAllowExport(e.target.checked)}
                    />{' '}
                    Allow portable content export
                  </label>
                  <button
                    type="button"
                    disabled={planBusy || busy || !session.canAuthor() || !prefabModel}
                    onClick={() => void reviewGatewayPrefabPlan()}
                  >
                    Review prefab publication
                  </button>
                </div>
              </details>

              <details className="pal-section gateway-publish-representation">
                <summary>Create modular representation</summary>
                <div className="row gateway-import-row">
                  <label>
                    Base model
                    <select
                      aria-label="Representation base model"
                      value={representationBase}
                      disabled={planBusy}
                      onChange={(e) => setRepresentationBase(e.target.value)}
                    >
                      <option value="">Choose model…</option>
                      {modelOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Modular parts
                    <select
                      aria-label="Representation parts"
                      multiple
                      value={representationParts}
                      disabled={planBusy}
                      onChange={(e) =>
                        setRepresentationParts(Array.from(e.target.selectedOptions, (o) => o.value))
                      }
                    >
                      {modelOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title || item.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Representation path
                    <input
                      type="text"
                      aria-label="Representation resource path"
                      value={projectPath}
                      placeholder="representations/character.json (automatic)"
                      disabled={planBusy}
                      onChange={(e) => setProjectPath(e.target.value)}
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={allowExport}
                      disabled={planBusy}
                      onChange={(e) => setAllowExport(e.target.checked)}
                    />{' '}
                    Allow portable content export
                  </label>
                  <button
                    type="button"
                    disabled={planBusy || busy || !session.canAuthor() || !representationBase}
                    onClick={() => void reviewRepresentationPlan()}
                  >
                    Review representation publication
                  </button>
                </div>
              </details>

              {plan && (
                <section className="pal-section gateway-publication-plan" aria-label="Publication plan">
                  <h4>Publication plan · {plan.steps.length} resource(s)</h4>
                  <ul>
                    {describePublicationPlan(plan).map((line, index) => (
                      <li key={index}>{line}</li>
                    ))}
                  </ul>
                  <div className="row">
                    <button
                      type="button"
                      disabled={planBusy || busy || !session.canAuthor()}
                      onClick={() => void executePlan(false)}
                    >
                      Save drafts
                    </button>
                    <button
                      type="button"
                      className="primary"
                      data-action="publish-plan"
                      disabled={planBusy || busy || !session.canPublish()}
                      onClick={() => void executePlan(true)}
                    >
                      Publish {plan.steps.length} resource(s)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPlan(undefined);
                        setPlanError('');
                      }}
                    >
                      Cancel plan
                    </button>
                  </div>
                </section>
              )}

              <section className="pal-section gateway-import">
                <h4>Import a model into the gateway</h4>
                <p className="field-hint">
                  Select one .gltf or .glb file and any companion buffers/images. Files become
                  gateway-hosted resources; nothing is copied into the current zone.
                </p>
                <div className="row gateway-import-row">
                  <label className="gateway-file-label">
                    <Upload size={13} />
                    <span>
                      {files.length ? files.map((file) => file.name).join(', ') : 'Choose model files'}
                    </span>
                    <input
                      type="file"
                      multiple
                      accept=".gltf,.glb,.bin,.png,.jpg,.jpeg,.webp"
                      disabled={busy}
                      onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
                    />
                  </label>
                  <label>
                    Visibility
                    <select
                      value={visibility}
                      disabled={busy}
                      onChange={(e) => setVisibility(e.target.value as ContentVisibility)}
                    >
                      <option value="public">Public</option>
                      <option value="restricted">Restricted</option>
                      <option value="private">Private</option>
                    </select>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={allowExport}
                      disabled={busy}
                      onChange={(e) => setAllowExport(e.target.checked)}
                    />{' '}
                    Allow portable content export
                  </label>
                </div>
                <div className="row gateway-import-row">
                  <label>
                    Title
                    <input
                      type="text"
                      value={title}
                      placeholder="Optional display title"
                      disabled={busy}
                      onChange={(e) => setTitle(e.target.value)}
                    />
                  </label>
                  <label>
                    Description
                    <input
                      type="text"
                      value={description}
                      placeholder="Optional description"
                      disabled={busy}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </label>
                </div>
                <div className="row gateway-import-actions">
                  <button
                    type="button"
                    disabled={busy || !files.length || !session.canAuthor()}
                    onClick={() => void importModel(false)}
                  >
                    Save draft
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !files.length || !session.canAuthor() || !session.canPublish()}
                    onClick={() => void importModel(true)}
                  >
                    Publish model
                  </button>
                  {!session.canAuthor() && (
                    <small>This account lacks content authoring permission.</small>
                  )}
                </div>
              </section>

              <div className="gateway-content-split">
                <section className="pal-section gateway-content-list">
                  <div className="row gateway-list-head">
                    <h4>Available content ({total})</h4>
                    <button
                      type="button"
                      title="Refresh catalog"
                      disabled={busy || listLoading}
                      onClick={() =>
                        void (async () => {
                          setBusy(true);
                          setError('');
                          try {
                            await session.refreshCatalog();
                            await loadOptions(session);
                            setRefreshTick((value) => value + 1);
                            s.notify();
                          } catch (err) {
                            setError((err as Error).message);
                          } finally {
                            setBusy(false);
                          }
                        })()
                      }
                    >
                      <RefreshCw size={12} /> Refresh
                    </button>
                  </div>
                  <div className="row gateway-list-filters">
                    <input
                      type="search"
                      aria-label="Search gateway content"
                      placeholder="Search gateway content…"
                      value={search}
                      onChange={(e) => {
                        setSearch(e.target.value);
                        setPage(0);
                      }}
                    />
                    <select
                      aria-label="Gateway resource kind"
                      value={kindFilter}
                      onChange={(e) => {
                        setKindFilter(e.target.value);
                        setPage(0);
                      }}
                    >
                      <option value="">All kinds</option>
                      {[
                        'model',
                        'texture',
                        'material',
                        'prefab',
                        'script',
                        'library',
                        'representation',
                        'model-regions',
                        'animation-profile',
                        'ai',
                        'rpg',
                      ]
                        .filter(
                          (kind) =>
                            !s.remoteAuthor?.space?.pocket ||
                            !['ai', 'rpg', 'library', 'script'].includes(kind),
                        )
                        .map((kind) => (
                          <option key={kind} value={kind}>
                            {kind}
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      disabled={page <= 0 || listLoading}
                      onClick={() => setPage((value) => Math.max(0, value - 1))}
                    >
                      Previous
                    </button>
                    <span>
                      {page + 1} / {Math.max(1, Math.ceil(total / 50))}
                    </span>
                    <button
                      type="button"
                      disabled={(page + 1) * 50 >= total || listLoading}
                      onClick={() => setPage((value) => value + 1)}
                    >
                      Next
                    </button>
                  </div>
                  {listLoading && <p className="pal-empty">Loading gateway metadata…</p>}
                  {!listLoading && items.length
                    ? items.map((item) => (
                        <button
                          key={item.id + ':' + (item.publishedRevision ?? 'draft')}
                          type="button"
                          className={'gateway-resource' + (selected?.id === item.id ? ' chosen' : '')}
                          data-resource-id={item.id}
                          data-kind={item.kind}
                          data-published-revision={item.publishedRevision ?? ''}
                          data-draft-revision={item.draftRevision ?? ''}
                          disabled={busy}
                          onClick={() => void selectItem(session, item.id)}
                        >
                          <strong>{item.title || item.id}</strong>
                          <small>
                            {item.title && item.title !== item.id ? `${item.id} · ` : ''}
                            {item.kind} · {item.owner.kind}:{item.owner.id} ·{' '}
                            {item.publishedRevision ? `published r${item.publishedRevision}` : 'draft'}
                            {item.draftRevision ? ` · draft r${item.draftRevision}` : ''}
                          </small>
                        </button>
                      ))
                    : !listLoading && (
                        <p className="pal-empty">
                          No gateway resources match this account and filter. Publish project content or
                          import a model.
                        </p>
                      )}
                </section>

                <section
                  className="pal-section gateway-content-detail"
                  data-resource-id={selected?.id ?? ''}
                  data-published-revision={selected?.publishedRevision ?? ''}
                >
                  {selected ? (
                    <>
                      <div className="row gateway-detail-head">
                        <div>
                          <h4>{selected.title || selected.id}</h4>
                          <small>
                            {selected.title && selected.title !== selected.id ? `${selected.id} · ` : ''}
                            {selected.kind} · owned by {selected.owner.kind}:
                            {selected.owner.id} · {selected.visibility}
                          </small>
                        </div>
                      </div>
                      {selected.description && <p>{selected.description}</p>}
                      <dl className="gateway-detail-meta">
                        <div>
                          <dt>Published</dt>
                          <dd>
                            {currentPublished
                              ? `r${currentPublished.revision} · ${formatBytes(currentPublished.size)}`
                              : 'none'}
                          </dd>
                        </div>
                        <div>
                          <dt>Draft</dt>
                          <dd>{draft ? `r${draft.revision} · ${formatBytes(draft.size)}` : 'none'}</dd>
                        </div>
                        <div>
                          <dt>Dependencies</dt>
                          <dd>
                            {(draft ?? currentPublished)?.dependencies
                              .map((dep) => `${dep.id}@${dep.revision}`)
                              .join(', ') || 'none'}
                          </dd>
                        </div>
                      </dl>
                      <div className="row gateway-detail-actions">
                        {(selected.kind === 'model' || selected.kind === 'representation') && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              setPreview({
                                id: selected.id,
                                revision: (draft ?? currentPublished)?.revision,
                              })
                            }
                          >
                            <Eye size={13} /> Preview
                          </button>
                        )}
                        {draft && session.canPublish() && (
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            onClick={() => void publishDraft()}
                          >
                            Publish draft r{draft.revision}
                          </button>
                        )}
                        {selectedDescriptor && session.canAuthor() && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void placeSelectedReference()}
                          >
                            Use by reference
                          </button>
                        )}
                        {selected.publishedRevision && !publishedPolicyBlocked && (
                          <button type="button" disabled={busy} onClick={() => void exportPack()}>
                            <Download size={13} /> Export portable pack
                          </button>
                        )}
                      </div>
                      {preview && (
                        <div ref={previewRef}>
                          <GatewayModelPreview
                            session={session}
                            id={preview.id}
                            revision={preview.revision}
                          />
                        </div>
                      )}
                      {publishedPolicyBlocked && (
                        <div className="remote-error gateway-export-blocked" role="status">
                          <strong>Portable export unavailable for this content.</strong>
                          <ul>
                            {publishedPolicyBlockers.map((blocker, index) => (
                              <li key={index}>{formatExportBlocker(blocker)}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {canDuplicate && (
                        <div className="gateway-duplicate">
                          <h5>Duplicate into independent resource</h5>
                          <div className="row">
                            <input
                              type="text"
                              aria-label="Duplicate resource path"
                              placeholder="Optional new path (automatic)"
                              value={duplicatePath}
                              onChange={(e) => setDuplicatePath(e.target.value)}
                            />
                            <button
                              type="button"
                              disabled={busy || policyBusy || !session.canAuthor() || rawDuplicateBlocked}
                              title={duplicateDisabledReason}
                              aria-describedby={duplicateHintId}
                              onClick={() => void duplicateSelected()}
                            >
                              <Copy size={13} /> Duplicate resource
                            </button>
                          </div>
                          <small id={duplicateHintId}>
                            {duplicateDisabledReason ??
                              'Creates a new independently editable draft; shared dependencies are referenced rather than duplicated.'}
                          </small>
                        </div>
                      )}

                      {selected && (
                        <div className="gateway-sharing gateway-export-policy">
                          <h5>Content export policy</h5>
                          <label>
                            <input
                              type="checkbox"
                              aria-label="Allow portable content export"
                              checked={!selectedPolicyBlocked}
                              disabled={
                                policyBusy ||
                                !selectedPolicyRevision ||
                                !canChangeExportPolicy ||
                                selectedPolicyLocked
                              }
                              onChange={(event) =>
                                void changeSelectedExport(event.target.checked)
                              }
                            />{' '}
                            Allow portable content export
                          </label>
                          <small>
                            {selectedPolicyLocked
                              ? 'An inherited, pack/source, or operator restriction keeps portable export disabled.'
                              : selectedPolicyBlocked
                                ? 'Portable and raw content exports are blocked for authorized users.'
                                : 'Authorized users may use and export this resource and its dependency closure.'}
                          </small>
                          {selectedPolicyBlockers.length > 0 && (
                            <ul className="gateway-policy-blockers">
                              {selectedPolicyBlockers.map((blocker, index) => (
                                <li key={index}>{formatExportBlocker(blocker)}</li>
                              ))}
                            </ul>
                          )}
                          {session.can('content.manage') && (
                            <div className="row">
                              <button
                                type="button"
                                disabled={busy || policyBusy}
                                onClick={() =>
                                  void changeOperatorExport(
                                    !(selected.operatorRestrictions ?? []).includes('export'),
                                  )
                                }
                              >
                                {`${(selected.operatorRestrictions ?? []).includes('export') ? 'Clear' : 'Apply'} operator export restriction`}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {canShare && (
                        <div className="gateway-sharing">
                          <h5>
                            <Share2 size={13} /> Sharing and access
                          </h5>
                          <label>
                            Visibility
                            <select
                              aria-label="Resource visibility"
                              value={shareVisibility}
                              onChange={(e) => setShareVisibility(e.target.value as ContentVisibility)}
                            >
                              <option value="public">Public</option>
                              <option value="restricted">Restricted</option>
                              <option value="private">Private</option>
                            </select>
                          </label>
                          <ul>
                            {shareGrants.map((grant, index) => (
                              <li key={grant.subjectKind + ':' + grant.subjectId}>
                                {grant.subjectKind}:{grant.subjectId} · {grant.level}{' '}
                                <button
                                  type="button"
                                  onClick={() =>
                                    setShareGrants((current) => current.filter((_, i) => i !== index))
                                  }
                                >
                                  Remove
                                </button>
                              </li>
                            ))}
                          </ul>
                          <div className="row">
                            <select
                              aria-label="Grant subject kind"
                              value={grantKind}
                              onChange={(e) => setGrantKind(e.target.value as ContentGrantSubjectKind)}
                            >
                              <option value="account">Account</option>
                              <option value="collective">Collective / role</option>
                            </select>
                            <input
                              type="text"
                              aria-label="Grant subject"
                              placeholder="Account name or collective"
                              value={grantId}
                              onChange={(e) => setGrantId(e.target.value)}
                            />
                            <select
                              aria-label="Grant level"
                              value={grantLevel}
                              onChange={(e) => setGrantLevel(e.target.value as ContentGrantLevel)}
                            >
                              <option value="read">Read / consume</option>
                              <option value="edit">Edit</option>
                            </select>
                            <button type="button" onClick={addGrant}>
                              Add grant
                            </button>
                          </div>
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            onClick={() => void applySharing()}
                          >
                            Apply sharing
                          </button>
                        </div>
                      )}

                      {editableSelected && editSource && (
                        <div className="gateway-source-editor">
                          <h5>Edit definition source (r{editRevision || '?'})</h5>
                          <textarea
                            aria-label="Gateway definition source"
                            rows={8}
                            value={editSource}
                            disabled={busy}
                            onChange={(e) => {
                              setEditSource(e.target.value);
                              setEditDirty(true);
                            }}
                          />
                          <div className="row">
                            <button
                              type="button"
                              data-action="save-draft-revision"
                              disabled={busy || !editDirty || !session.canAuthor()}
                              onClick={() => void saveEditedSource(false)}
                            >
                              Save draft revision
                            </button>
                            <button
                              type="button"
                              className="primary"
                              data-action="publish-new-revision"
                              disabled={
                                busy || !editDirty || !session.canAuthor() || !session.canPublish()
                              }
                              onClick={() => void saveEditedSource(true)}
                            >
                              Publish new revision
                            </button>
                          </div>
                          <small>
                            Publishing a new revision does not change environments pinned to older
                            revisions until you explicitly update their reference.
                          </small>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="pal-empty">Select a resource to inspect and preview it.</p>
                  )}
                </section>
              </div>
            </>
          )}
        </div>

        <div className="pal-modal-foot">
          {session && (
            <button type="button" onClick={disconnect}>
              <LogOut size={13} /> Sign out
            </button>
          )}
          <button type="button" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
