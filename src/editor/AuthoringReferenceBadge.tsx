import { useEffect, useState } from 'react';
import type { Session } from '../engine/session';
import type { ContentResourceDetail } from '../../Server/packages/shared/content';

/**
 * Shows source/revision information for a gateway-backed field and offers an
 * explicit update to a newer published revision. Never updates implicitly.
 */
export function AuthoringReferenceBadge({
  s,
  id,
  kind,
  instance,
  onOpenGateway,
}: {
  s: Session;
  id: string | undefined;
  kind: string;
  instance?: import('../engine/scene').Entity;
  onOpenGateway?: () => void;
}) {
  const [detail, setDetail] = useState<ContentResourceDetail>();
  const gateway = s.gatewayContent;
  const field = kind === 'model' ? 'meshRef' : kind === 'material' ? 'materialRef' : undefined;
  const pinned =
    (field ? instance?.[field] : instance?.prefabRef) ??
    s.zone.resourceRefs?.find((entry) => entry.id === id);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!gateway || !id || !id.includes(':') || id.startsWith('engine:') || id.startsWith('project:')) {
      setDetail(undefined);
      return;
    }
    let active = true;
    void gateway
      .detail(id)
      .then((value) => {
        if (active && s.gatewayContent === gateway) setDetail(value);
      })
      .catch(() => {
        if (active) setDetail(undefined);
      });
    return () => {
      active = false;
    };
  }, [gateway, id, s.version, s.zone.resourceRefs]);
  if (!id || !id.includes(':') || id.startsWith('engine:') || id.startsWith('project:')) {
    return null;
  }
  if (!gateway && !pinned) return null;
  const latest = detail?.publishedRevision;
  const latestRevisionInfo = detail?.revisions.find((entry) => entry.revision === latest);
  const updatable = !!pinned && !!latest && latest !== pinned.revision && !!latestRevisionInfo;
  return (
    <div className="authoring-ref" data-kind={kind} data-resource-id={id}>
      <small>
        Gateway {detail?.kind ?? kind}
        {detail?.owner ? ` · ${detail.owner.kind}:${detail.owner.id}` : !gateway ? ' · sign in to inspect' : ''}
        {pinned ? ` · pinned r${pinned.revision}` : ' · not pinned'}
        {latest && pinned && latest !== pinned.revision ? ` · latest r${latest}` : ''}
      </small>
      <div className="row">
        {instance && pinned && detail?.id === id && (
          <select
            aria-label={`Instance ${kind} revision`}
            disabled={busy || !s.access.can('editor.entities')}
            value={pinned.revision}
            onChange={(event) => {
              const revision = detail.revisions.find((r) => r.revision === event.target.value);
              if (!revision) return;
              setBusy(true);
              const next = { id: revision.id, revision: revision.revision, sha256: revision.sha256 };
              void (field ? s.repinDirect(instance, next, field) : s.repinPrefab(instance, next))
                .catch(s.error)
                .finally(() => setBusy(false));
            }}
          >
            {detail.revisions
              .filter((r) => r.state === 'published')
              .map((r) => (
                <option key={r.revision} value={r.revision}>
                  {r.revision}
                </option>
              ))}
          </select>
        )}
        {!instance && updatable && (
          <button
            type="button"
            disabled={busy}
            aria-label={`Update ${kind} reference to r${latest}`}
            onClick={() => {
              if (!latestRevisionInfo) return;
              setBusy(true);
              void s
                .updateAuthoringResourceReference(id, {
                  id: latestRevisionInfo.id,
                  revision: latestRevisionInfo.revision,
                  sha256: latestRevisionInfo.sha256,
                })
                .then(() => {
                  s.toast(`Updated ${id} to r${latestRevisionInfo.revision}`);
                })
                .catch(s.error)
                .finally(() => setBusy(false));
            }}
          >
            Update to r{latest}
          </button>
        )}
        {!instance && pinned && (
          <button
            type="button"
            disabled={busy || !s.access.can('editor.entities')}
            aria-label={`Detach ${kind} reference ${id}`}
            onClick={() => {
              setBusy(true);
              void s
                .detachAuthoringResource(id)
                .then(() => s.toast(`Detached pin for ${id}`))
                .catch(s.error)
                .finally(() => setBusy(false));
            }}
          >
            Detach pin
          </button>
        )}
        {onOpenGateway && (
          <button type="button" onClick={onOpenGateway}>
            Source &amp; sharing
          </button>
        )}
      </div>
    </div>
  );
}
