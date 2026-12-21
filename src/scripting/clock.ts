export interface EngineTimerEntry {
  id: number;
  intervalSec: number;
  remainingSec: number;
  repeat: boolean;
  callback: () => unknown;
}

export function createClock() {
  const timers = new Map<number, EngineTimerEntry>();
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

  /** Cancel a pending engine timer. */
  function cancelTimer(timerId: number): boolean {
    return timers.delete(timerId);
  }

  /** Advance script timers by the elapsed engine time in seconds. */
  function tickClock(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    elapsedSec += dt;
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

  /** Clear pending engine timers and reset the elapsed clock. */
  function clearClock(): void {
    timers.clear();
    elapsedSec = 0;
  }

  function getClockTime(): number {
    return elapsedSec;
  }
  return { scheduleTimer, cancelTimer, getClockTime, tickClock, clearClock, setClockErrorReporter };
}
export const localClock = createClock();
export const { scheduleTimer, cancelTimer, getClockTime, tickClock, clearClock, setClockErrorReporter } =
  localClock;
