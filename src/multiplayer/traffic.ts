const encoder = new TextEncoder();

/** Ten 100 ms buckets, independent of packet volume. Count WebSocket payload
 * bytes only. No message bodies or account data survive a call to record. */
export class GameplayTraffic {
  private buckets = Array.from({ length: 10 }, () => ({
    slot: -1,
    received: 0,
    sent: 0,
    incoming: 0,
    outgoing: 0,
  }));
  private lastReceived?: number;

  constructor(private readonly clock: () => number = () => performance.now()) {}

  record(direction: 'in' | 'out', packet: string | ArrayBuffer | Uint8Array) {
    const now = this.clock();
    const slot = Math.floor(now / 100);
    const bucket = this.buckets[slot % this.buckets.length];
    if (bucket.slot !== slot) {
      bucket.slot = slot;
      bucket.received = bucket.sent = bucket.incoming = bucket.outgoing = 0;
    }
    const bytes = typeof packet === 'string' ? encoder.encode(packet).byteLength : packet.byteLength;
    if (direction === 'in') {
      this.lastReceived = now;
      bucket.received++;
      bucket.incoming += bytes;
    } else {
      bucket.sent++;
      bucket.outgoing += bytes;
    }
  }

  snapshot() {
    const now = this.clock();
    const slot = Math.floor(now / 100);
    let incomingPacketsPerSecond = 0,
      outgoingPacketsPerSecond = 0;
    let incomingBytesPerSecond = 0,
      outgoingBytesPerSecond = 0;
    for (const bucket of this.buckets) {
      if (slot - bucket.slot >= this.buckets.length) continue;
      incomingPacketsPerSecond += bucket.received;
      outgoingPacketsPerSecond += bucket.sent;
      incomingBytesPerSecond += bucket.incoming;
      outgoingBytesPerSecond += bucket.outgoing;
    }
    return {
      incomingPacketsPerSecond,
      outgoingPacketsPerSecond,
      incomingBytesPerSecond,
      outgoingBytesPerSecond,
      lastPacketAgeMs: this.lastReceived === undefined ? 0 : now - this.lastReceived,
    };
  }
}
