import { LuaBinder, LuaBinding, LuaBindings, type BindingContext } from 'webluabridge';
import { cancelTimer, getClockTime, onTick, scheduleTimer } from '../clock';

@LuaBinder({ namespace: 'Clock', readonly: true })
export class ClockBindings extends LuaBindings {
  constructor(ctx: BindingContext) {
    super(ctx);
  }

  @LuaBinding({ name: 'now', description: 'Return elapsed engine time in seconds.', returnType: 'number' })
  static now(): number {
    return getClockTime();
  }

  @LuaBinding({ name: 'after', description: 'Schedule a one-shot callback after a delay in seconds.', args: [{ name: 'delaySec', type: 'number' }, { name: 'callback', type: 'function' }], returnType: 'number' })
  static after(delaySec: number, callback: () => unknown): number {
    return scheduleTimer(delaySec, false, callback);
  }

  @LuaBinding({ name: 'every', description: 'Schedule a repeating callback at an interval in seconds.', args: [{ name: 'intervalSec', type: 'number' }, { name: 'callback', type: 'function' }], returnType: 'number' })
  static every(intervalSec: number, callback: () => unknown): number {
    return scheduleTimer(intervalSec, true, callback);
  }

  @LuaBinding({ name: 'onTick', description: 'Register a per-simulation-tick callback receiving dt in seconds.', args: [{ name: 'callback', type: 'function' }], returnType: 'number' })
  static onTick(callback: (dt: number) => unknown): number {
    return onTick(callback);
  }

  @LuaBinding({ name: 'cancel', description: 'Cancel a pending timer.', args: [{ name: 'timerId', type: 'number' }], returnType: 'boolean' })
  static cancel(timerId: number): boolean {
    return typeof timerId === 'number' && cancelTimer(timerId);
  }
}

export default (ctx: BindingContext): ClockBindings => new ClockBindings(ctx);
