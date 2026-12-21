import { socketURL, version, check } from '@inkforge/shared/protocol';
import type { AccessUpdate, Command, Result } from '@inkforge/shared/deployment';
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
      const { id, result, error, stop: closing, update } = JSON.parse(data as string);
      if (update) {
        updateAccess(update);
        return;
      }
      if (closing) {
        stop(false);
        return;
      }
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (error) p.reject(Error(error));
      else p.resolve(result);
    };
  }
  async ready(zones: string[]) {
    await new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(Error('Registration failed'));
    });
    await this.call({ op: 'ready', version, zones });
    this.last = performance.now();
    this.pulse = setInterval(() => {
      if (!this.live) {
        this.ws.close();
        return;
      }
      const sent = performance.now();
      void this.call({ op: 'pulse' }).then(
        () => (this.last = sent),
        () => this.ws.close(),
      );
    }, 1500);
  }
  get live() {
    return performance.now() - this.last < 6500 && this.ws.readyState === 1;
  }
  call(command: Command) {
    return new Promise<Result>((resolve, reject) => {
      check(this.ws.readyState === 1 && this.pending.size < 4096);
      const id = ++this.serial;
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(Error('Gateway timeout'));
        this.ws.close();
      }, 5000);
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
