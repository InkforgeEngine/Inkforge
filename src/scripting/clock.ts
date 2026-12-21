export interface EngineTimerEntry {
  id: number;
  intervalSec: number;
  remainingSec: number;
  repeat: boolean;
  callback: () => unknown;
}

export function createClock() {
  const timers = new Map<number, EngineTimerEntry>();
  const tickHandlers = new Map<number, (dt: number) => unknown>();
  let nextTimerId = 1;
  let elapsedSec = 0;
  let errorReporter: ((handler: string, error: unknown) => void) | null = null;

  /** Optional hook allowing the runtime to surface timer errors on the bridge event bus. */
  function setClockErrorReporter(reporter: ((handler: string, error: unknown) => void) | null): void {
    errorReporter = reporter;
  }

  /** Schedule a one-shot or repeating engine-time timer. */
  function scheduleTimer(delaySec: number, repeat: boolean, callback: () => unknown): number {
    if (typeof delaySec !== 'number' || !Number.isFinite(delaySec) || delaySec <= 0) {
      throw new Error('Clock timer delay must be a positive finite number');
    }
    if (typeof callback !== 'function') {
      throw new Error('Clock timer callback must be a function');
    }
    const id = nextTimerId++;
    timers.set(id, {
      id,
      intervalSec: delaySec,
      remainingSec: delaySec,
      repeat,
      callback,
    });
    return id;
  }

  /** Register a per-simulation-tick callback receiving `dt` in seconds. */
  function onTick(callback: (dt: number) => unknown): number {
    if (typeof callback !== 'function') {
      throw new Error('Clock tick callback must be a function');
    }
    const id = nextTimerId++;
    tickHandlers.set(id, callback);
    return id;
  }

  /** Cancel a pending engine timer or tick handler. */
  function cancelTimer(timerId: number): boolean {
    return timers.delete(timerId) || tickHandlers.delete(timerId);
  }

  /** Advance script timers and tick handlers by the elapsed engine time in seconds. */
  function tickClock(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    elapsedSec += dt;
    if (tickHandlers.size > 0) {
      for (const [id, fn] of [...tickHandlers.entries()]) {
        if (!tickHandlers.has(id)) continue;
        try {
          fn(dt);
        } catch (err) {
          console.error(`[Clock] Tick #${id} failed:`, err);
          errorReporter?.(`Clock.tick#${id}`, err);
        }
      }
    }
    if (timers.size === 0) return;

    const snapshot = [...timers.values()];
    for (const entry of snapshot) {
      if (!timers.has(entry.id)) continue;
      entry.remainingSec -= dt;
      while (entry.remainingSec <= 0 && timers.has(entry.id)) {
        if (entry.repeat) {
          entry.remainingSec += entry.intervalSec;
        } else {
          timers.delete(entry.id);
        }
        try {
          entry.callback();
        } catch (err) {
          console.error(`[Clock] Timer #${entry.id} failed:`, err);
          errorReporter?.(`Clock.timer#${entry.id}`, err);
        }
      }
    }
  }

  /** Clear pending engine timers, tick handlers, and reset the elapsed clock. */
  function clearClock(): void {
    timers.clear();
    tickHandlers.clear();
    elapsedSec = 0;
  }

  function getClockTime(): number {
    return elapsedSec;
  }
  return { scheduleTimer, onTick, cancelTimer, getClockTime, tickClock, clearClock, setClockErrorReporter };
}
export const localClock = createClock();
export const { scheduleTimer, onTick, cancelTimer, getClockTime, tickClock, clearClock, setClockErrorReporter } =
  localClock;
