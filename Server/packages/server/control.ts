import { socketURL, version, check } from '@inkforge/shared/protocol';
import type {
  AccessUpdate,
  Command,
  NodeAction,
  NodeActionResult,
  Result,
} from '@inkforge/shared/deployment';

export class ControlLink {
  private serial = 0;
  private pending = new Map<number, { resolve: (v: Result) => void; reject: (e: Error) => void }>();
  private ws: WebSocket;
  private pulse?: ReturnType<typeof setInterval>;
  private last = performance.now();
  constructor(
    url: string,
    key: string,
    stop: (lost: boolean) => void,
    updateAccess: (update: AccessUpdate) => void,
    onAction: (action: NodeAction) => Promise<NodeActionResult> = async () => ({ ok: true }),
    private readonly onPulse?: () => void,
  ) {
    // The DOM constructor lacks Bun's authenticated upgrade overload.
    const Socket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;
    this.ws = new Socket(socketURL(url, '/control'), { headers: { authorization: 'Bearer ' + key } });
    this.ws.onclose = () => {
      clearInterval(this.pulse);
      for (const p of this.pending.values()) p.reject(Error('Gateway disconnected'));
      this.pending.clear();
      stop(true);
    };
    this.ws.onmessage = ({ data }) => {
      const { id, result, error, stop: closing, update, callId, action } = JSON.parse(data as string);
      if (update) {
        updateAccess(update);
        return;
      }
      if (closing) {
        stop(false);
        return;
      }
      if (Number.isSafeInteger(callId) && action) {
        void Promise.resolve(onAction(action)).then(
          (res) => {
            if (this.ws.readyState === 1) this.ws.send(JSON.stringify({ replyId: callId, result: res }));
          },
          (err) => {
            if (this.ws.readyState === 1)
              this.ws.send(
                JSON.stringify({
                  replyId: callId,
                  result: { ok: false, error: (err as Error).message, diagnostics: [] },
                }),
              );
          },
        );
        return;
      }
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (error) p.reject(Error(error));
      else p.resolve(result);
    };
  }
  async ready(zones: string[], capacity?: number) {
    await new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(Error('Registration failed'));
    });
    await this.call({ op: 'ready', version, zones, capacity });
    this.last = performance.now();
    this.pulse = setInterval(() => {
      if (!this.live) {
        this.ws.close();
        return;
      }
      const sent = performance.now();
      onPulseTick();
      void this.call({ op: 'pulse' }).then(
        () => (this.last = sent),
        () => this.ws.close(),
      );
    }, 1500);
    const onPulseTick = () => {
      try {
        this.onPulse?.();
      } catch {
        // Ignore telemetry error
      }
    };
  }
  get live() {
    return performance.now() - this.last < 6500 && this.ws.readyState === 1;
  }
  call(command: Command) {
    return new Promise<Result>((resolve, reject) => {
      check(this.ws.readyState === 1 && this.pending.size < 4096);
      const id = ++this.serial;
      const timeout = setTimeout(
        () => {
          this.pending.delete(id);
          reject(Error('Gateway timeout'));
          this.ws.close();
        },
        command.op === 'prepareTravel' || command.op === 'registerEntityAppearance' ? 20000 : 5000,
      );
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timeout);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timeout);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, command }));
    });
  }
  close() {
    this.ws.close();
  }
}
