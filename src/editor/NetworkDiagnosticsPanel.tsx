import { useEffect, useRef, useState } from 'react';
import { Activity, X } from 'lucide-react';
import type { Session } from '../engine/session';
import type { Multiplayer } from '../multiplayer/client';
import { inputArbiter } from '../ui/inputArbiter';
import './networkDiagnostics.css';

type NetSample = {
  at: number;
  incoming: number;
  outgoing: number;
};

type NetworkSnapshot = Multiplayer['networkDiagnostics'];

export function formatRate(bytes?: number): string {
  if (!Number.isFinite(bytes)) return '—';
  const n = Math.max(0, bytes!);
  if (n < 1024) return `${n.toFixed(0)} B/s`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB/s`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB/s`;
}

export function networkRatePolyline(
  samples: readonly NetSample[],
  key: 'incoming' | 'outgoing',
  width = 280,
  height = 56,
) {
  if (!samples.length) return '';
  const peak = Math.max(1, ...samples.flatMap((sample) => [sample.incoming, sample.outgoing]));
  const denom = Math.max(1, samples.length - 1);
  return samples
    .map(
      (sample, index) =>
        `${(index / denom) * width},${height - (Math.max(0, sample[key]) / peak) * (height - 5)}`,
    )
    .join(' ');
}

function Metric({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="net-diag-metric">
      <span>{label}</span>
      <strong>{value}</strong>
      {detail && <small>{detail}</small>}
    </div>
  );
}

export function NetworkDiagnosticsPanel({ s }: { s: Session }) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<NetworkSnapshot>();
  const [samples, setSamples] = useState<NetSample[]>([]);
  const connectionRef = useRef('');

  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (
        event.repeat ||
        event.defaultPrevented ||
        event.code !== 'F8' ||
        inputArbiter.isTypingTarget(event.target)
      )
        return;
      if (inputArbiter.hasNativeDialog()) return;
      event.preventDefault();
      setOpen((value) => !value);
    };
    window.addEventListener('keydown', toggle);
    return () => window.removeEventListener('keydown', toggle);
  }, []);

  useEffect(() => {
    if (!open) return;
    setSamples([]);
    connectionRef.current = '';
    const poll = () => {
      const remote = s.remote;
      const connected = Boolean(remote?.isReady);
      const signature = `${remote?.zoneId ?? 'offline'}:${connected}`;
      if (connectionRef.current && connectionRef.current !== signature) setSamples([]);
      connectionRef.current = signature;
      const next = remote?.networkDiagnostics;
      setSnapshot(next);
      if (!next) return;
      setSamples((previous) =>
        [
          ...previous,
          {
            at: Date.now(),
            incoming: next.incomingBytesPerSecond ?? 0,
            outgoing: next.outgoingBytesPerSecond ?? 0,
          },
        ].slice(-48),
      );
    };
    poll();
    const timer = window.setInterval(poll, 250);
    return () => window.clearInterval(timer);
  }, [open, s]);

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.code !== 'Escape' || !open || inputArbiter.hasNativeDialog() || inputArbiter.isTypingTarget(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
    };
    window.addEventListener('keydown', close, true);
    return () => window.removeEventListener('keydown', close, true);
  }, [open]);

  const online = Boolean(s.remote?.isReady && snapshot);
  const toggle = () => setOpen((value) => !value);
  return (
    <>
      <button type="button" className="entry net-diag-toggle" aria-expanded={open} onClick={toggle}>
        <Activity size={14} /> Network <kbd>F8</kbd> {open ? 'Close' : 'Monitor'}
      </button>
      {open && (
        <aside
          className="net-diag-panel"
          role="region"
          aria-label="Network diagnostics"
          onPointerDown={(event) => event.stopPropagation()}
          onWheel={(event) => event.stopPropagation()}
        >
          <header className="net-diag-head">
            <div>
              <strong>Network diagnostics</strong>
              <div className="net-diag-status-row">
                <span className={`net-diag-status ${online ? 'online' : 'offline'}`} />
                <span>{online ? 'LIVE CONNECTION' : 'OFFLINE'}</span>
                {online && (
                  <small>
                    {snapshot?.mode ?? 'idle'} · tick {snapshot?.serverTick ?? '—'}
                  </small>
                )}
              </div>
            </div>
            <button
              type="button"
              className="net-diag-close"
              aria-label="Close network diagnostics"
              onClick={toggle}
            >
              <X size={15} />
            </button>
          </header>
          {!online ? (
            <div className="net-diag-empty" role="status">
              <Activity size={22} />
              <strong>No live network session</strong>
              <span>
                Connect to a hosted world or start a multiplayer playtest to see traffic and movement
                data.
              </span>
            </div>
          ) : (
            <div className="net-diag-content">
              <section className="net-diag-traffic" aria-label="Traffic rates">
                <div className="net-diag-section-title">
                  <strong>Traffic</strong>
                  <span>bytes per second · rolling 12 s</span>
                </div>
                <svg viewBox="0 0 280 56" role="img" aria-label="Incoming and outgoing traffic graph">
                  <path className="net-diag-gridline" d="M0 14H280 M0 28H280 M0 42H280" />
                  <polyline
                    className="net-diag-incoming"
                    points={networkRatePolyline(samples, 'incoming')}
                  />
                  <polyline
                    className="net-diag-outgoing"
                    points={networkRatePolyline(samples, 'outgoing')}
                  />
                </svg>
                <div className="net-diag-rate-legend">
                  <span>
                    <i className="net-diag-incoming-dot" /> In{' '}
                    {formatRate(snapshot?.incomingBytesPerSecond)} ·{' '}
                    {snapshot?.incomingPacketsPerSecond?.toFixed(1) ?? '—'} pkt/s
                  </span>
                  <span>
                    <i className="net-diag-outgoing-dot" /> Out{' '}
                    {formatRate(snapshot?.outgoingBytesPerSecond)} ·{' '}
                    {snapshot?.outgoingPacketsPerSecond?.toFixed(1) ?? '—'} pkt/s
                  </span>
                </div>
              </section>
              <div className="net-diag-grid">
                <Metric
                  label="Round trip"
                  value={`${snapshot?.rttMs?.toFixed(0) ?? '—'} ms`}
                  detail={`jitter ${snapshot?.jitterMs?.toFixed(1) ?? '—'} ms`}
                />
                <Metric
                  label="Interpolation buffer"
                  value={`${snapshot?.bufferMs?.toFixed(0) ?? '—'} ms`}
                  detail={`${snapshot?.snapshotCount ?? 0} snapshots`}
                />
                <Metric
                  label="Last packet"
                  value={`${snapshot?.lastPacketAgeMs?.toFixed(0) ?? '—'} ms ago`}
                  detail="incoming age"
                />
                <Metric
                  label="Input queue"
                  value={`${snapshot?.pendingInputs ?? 0}`}
                  detail={`${snapshot?.queuedBytes ?? 0} queued B · seq ${snapshot?.sequence ?? 0} · ack ${snapshot?.acknowledged ?? 0}`}
                />
                <Metric
                  label="Correction"
                  value={`${snapshot?.correctionMeters?.toFixed(3) ?? '—'} m`}
                  detail={`predicted ${snapshot?.predictedSpeed?.toFixed(2) ?? '—'} m/s`}
                />
                <Metric
                  label="Replicated actors"
                  value={`${snapshot?.remotePlayers ?? 0} players`}
                  detail={`${snapshot?.trackedNpcs ?? 0} tracked NPCs`}
                />
              </div>
              <footer className="net-diag-footer">
                Server movement: {snapshot?.authoritativeMoving ? 'moving' : 'stationary'} · refreshed 4
                times/sec
              </footer>
            </div>
          )}
        </aside>
      )}
    </>
  );
}
