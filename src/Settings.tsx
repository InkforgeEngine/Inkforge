import { useRef, useState } from 'react';
import { Settings2, X } from 'lucide-react';
import { downloads } from './host';
import { MiB, type CacheStats } from './resources/cache';

export function Settings({ editor = false }: { editor?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [stats, show] = useState<CacheStats>();
  const [limit, change] = useState('');
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  async function update(task: Promise<CacheStats>) {
    wait(true);
    report('');
    try {
      const value = await task;
      show(value);
      change(String(value.limit / MiB));
    } catch {
      report('Could not access download storage. Check available disk space.');
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <button
        className={editor ? '' : 'entry settings-toggle'}
        aria-label="Settings"
        title="Settings"
        onClick={() => {
          dialog.current?.showModal();
          void update(downloads.stats());
        }}
      >
        <Settings2 size={17} />
      </button>
      <dialog ref={dialog} className="cache-dialog" aria-label="Settings">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void update(downloads.resize(Number(limit) * MiB));
          }}
        >
          <div>
            <h2>Settings</h2>
            <button type="button" aria-label="Close settings" onClick={() => dialog.current?.close()}>
              <X size={17} />
            </button>
          </div>
          <h3>Download cache</h3>
          <p>
            Keep remote assets on this device for faster loading. The oldest unused downloads are removed
            first.
          </p>
          {stats && (
            <>
              <progress aria-label="Cache usage" max={stats.limit || 1} value={stats.used} />
              <div>
                <small>
                  {stats.used < 1024
                    ? stats.used + ' B'
                    : stats.used < MiB
                      ? (stats.used / 1024).toFixed(1) + ' KiB'
                      : (stats.used / MiB).toFixed(2) + ' MiB'}{' '}
                  used · {stats.count} {stats.count === 1 ? 'file' : 'files'}
                </small>
                <button
                  type="button"
                  disabled={busy || !stats.count}
                  onClick={() => void update(downloads.clear())}
                >
                  Clear cache
                </button>
              </div>
              <label>
                Limit in MiB{' '}
                <input
                  type="number"
                  min="0"
                  max="16384"
                  required
                  value={limit}
                  onChange={(e) => change(e.target.value)}
                />
              </label>
              <p>Set to 0 to disable caching. Local projects and installed packs are kept separately.</p>
              <button className="confirm" disabled={busy || String(stats.limit / MiB) === limit}>
                Apply limit
              </button>
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </form>
      </dialog>
    </>
  );
}
