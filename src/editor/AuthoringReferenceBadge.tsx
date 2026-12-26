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
  onOpenGateway,
}: {
  s: Session;
  id: string | undefined;
  kind: string;
  onOpenGateway?: () => void;
}) {
  const [detail, setDetail] = useState<ContentResourceDetail>();
  const gateway = s.gatewayContent;
  const pinned = id
    ? s.zone.resourceRefs?.find((entry) => entry.id === id)
    : undefined;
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
        Gateway {detail?.kind ?? kind} · {detail?.owner.kind}:{detail?.owner.id}
        {pinned ? ` · pinned r${pinned.revision}` : ' · not pinned'}
        {latest && pinned && latest !== pinned.revision ? ` · latest r${latest}` : ''}
      </small>
      <div className="row">
        {updatable && (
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
        {pinned && (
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
