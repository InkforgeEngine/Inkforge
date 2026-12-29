import type { UiAnchorName } from '../../ui/declarative/catalog';
import { isUiAnchor } from '../../ui/declarative/catalog';
import {
  FORBIDDEN_UI_KEYS,
  UI_BUDGETS,
  isPlainRecord,
  utf8ByteLength,
  validateUiActionPayload,
  type UiActionContract,
  type UiActionRequest,
  type UiControlMessage,
  type UiProximityPolicy,
} from '../../ui/declarative/contracts';

export interface UiOpenParams {
  ownerKey: string;
  ownerEntityId?: string;
  docRef: string;
  name?: string;
  mode: 'hud' | 'modal';
  anchor?: UiAnchorName;
  dismissible?: boolean;
  passive?: boolean;
  order?: number;
  target: 'all' | string;
  joinSync?: boolean;
  entityId?: string;
  proximityPolicy?: UiProximityPolicy;
  state?: Record<string, unknown>;
  authoritative: boolean;
}

export interface UiManagerCallbacks {
  onControl?: (target: 'all' | string, message: UiControlMessage) => void;
  resolveActions?: (docRef: string) => Readonly<Record<string, UiActionContract>> | undefined;
  checkProximity?: (actorId: string, entityId: string) => boolean;
  onClientClose?: (ownerKey: string, handle: string, actorId: string) => void;
}

export interface ManagedUiInstance {
  readonly instanceId: string;
  readonly generation: number;
  readonly handle: string;
  readonly ownerKey: string;
  readonly ownerEntityId?: string;
  readonly docRef: string;
  readonly mode: 'hud' | 'modal';
  readonly anchor?: UiAnchorName;
  readonly dismissible: boolean;
  readonly passive: boolean;
  readonly order: number;
  readonly target: 'all' | string;
  readonly recipients: Set<string>;
  readonly joinSync: boolean;
  readonly entityId?: string;
  readonly proximityPolicy: UiProximityPolicy;
  readonly authoritative: boolean;
  state: Record<string, unknown>;
  pendingPatch?: Record<string, unknown>;
  lastFlushAt: number;
}

const COALESCE_INTERVAL_MS = Math.floor(1000 / UI_BUDGETS.PATCH_COALESCE_HZ);
const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

function sanitizeStateObject(
  input: unknown,
  maxBytes: number,
  label: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (input === undefined || input === null) return { ok: true, value: {} };
  if (!isPlainRecord(input)) {
    return { ok: false, error: `${label} must be a plain object` };
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input)) {
    if (FORBIDDEN_UI_KEYS.has(key)) {
      return { ok: false, error: `${label} contains forbidden key '${key}'` };
    }
    out[key] = val;
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(out);
  } catch {
    return { ok: false, error: `${label} must be JSON-serializable` };
  }
  if (utf8ByteLength(encoded) > maxBytes) {
    return { ok: false, error: `${label} exceeds ${maxBytes} bytes` };
  }
  return { ok: true, value: out };
}

export function formatUiHandle(instanceId: string, generation: number): string {
  return `${instanceId}#${generation}`;
}

export function parseUiHandle(handle: string): { instanceId: string; generation: number } | undefined {
  if (typeof handle !== 'string') return undefined;
  const idx = handle.lastIndexOf('#');
  if (idx <= 0 || idx === handle.length - 1) return undefined;
  const instanceId = handle.slice(0, idx);
  const gen = Number(handle.slice(idx + 1));
  if (!Number.isInteger(gen) || gen <= 0) return undefined;
  return { instanceId, generation: gen };
}

export class UiManager {
  private readonly instances = new Map<string, ManagedUiInstance>();
  private generationSeq = 0;
  private autoSeq = 0;

  constructor(private readonly callbacks: UiManagerCallbacks = {}) {}

  private emit(target: 'all' | string, message: UiControlMessage) {
    this.callbacks.onControl?.(target, message);
  }

  private countForRecipient(target: string, excludeInstanceId?: string): number {
    let count = 0;
    for (const inst of this.instances.values()) {
      if (excludeInstanceId && inst.instanceId === excludeInstanceId) continue;
      if (inst.target === 'all' || inst.recipients.has(target)) {
        count += 1;
      }
    }
    return count;
  }

  private wouldExceedBudget(target: 'all' | string, excludeInstanceId?: string): boolean {
    if (target !== 'all') {
      return this.countForRecipient(target, excludeInstanceId) >= UI_BUDGETS.MAX_INSTANCES_PER_PLAYER;
    }
    let broadcastCount = 0;
    const actors = new Set<string>();
    for (const inst of this.instances.values()) {
      if (excludeInstanceId && inst.instanceId === excludeInstanceId) continue;
      if (inst.target === 'all') broadcastCount += 1;
      else for (const actor of inst.recipients) actors.add(actor);
    }
    if (broadcastCount >= UI_BUDGETS.MAX_INSTANCES_PER_PLAYER) return true;
    for (const actor of actors) {
      if (this.countForRecipient(actor, excludeInstanceId) >= UI_BUDGETS.MAX_INSTANCES_PER_PLAYER) {
        return true;
      }
    }
    return false;
  }

  private resolveInstanceId(params: UiOpenParams): string {
    const scope = params.authoritative ? params.ownerKey : `local:${params.ownerKey}`;
    if (params.name && NAME_PATTERN.test(params.name)) {
      return `${scope}:${params.name}`;
    }
    this.autoSeq += 1;
    return `${scope}:auto_${this.autoSeq}`;
  }

  open(params: UiOpenParams, nowMs = Date.now()): { ok: true; instance: ManagedUiInstance } | { ok: false; error: string } {
    if (!params.docRef || typeof params.docRef !== 'string') {
      return { ok: false, error: 'docRef is required' };
    }
    if (params.mode === 'hud' && params.anchor && !isUiAnchor(params.anchor)) {
      return { ok: false, error: `Invalid anchor '${params.anchor}'` };
    }

    const sanitized = sanitizeStateObject(params.state, UI_BUDGETS.MAX_STATE_BYTES, 'UI state');
    if (!sanitized.ok) return sanitized;

    const entityId = params.entityId;
    const proximityPolicy: UiProximityPolicy =
      params.proximityPolicy ?? (entityId ? 'open-only' : 'none');

    if (
      params.authoritative &&
      entityId &&
      params.target !== 'all' &&
      proximityPolicy !== 'none' &&
      this.callbacks.checkProximity
    ) {
      if (!this.callbacks.checkProximity(params.target, entityId)) {
        return { ok: false, error: 'Player is too far from the interactive object' };
      }
    }

    const instanceId = this.resolveInstanceId(params);
    const existing = this.instances.get(instanceId);
    const needsBudgetCheck = !existing || existing.target !== params.target;
    if (needsBudgetCheck && this.wouldExceedBudget(params.target, existing?.instanceId)) {
      return {
        ok: false,
        error: `Recipient exceeded max active UI instances (${UI_BUDGETS.MAX_INSTANCES_PER_PLAYER})`,
      };
    }
    if (existing) {
      // Drop any pending patch for the old generation and emit close before reopening.
      existing.pendingPatch = undefined;
      this.instances.delete(instanceId);
      this.emit(existing.target, {
        op: 'close',
        instanceId: existing.instanceId,
        generation: existing.generation,
      });
    }

    this.generationSeq += 1;
    const generation = this.generationSeq;
    const handle = formatUiHandle(instanceId, generation);
    const joinSync =
      params.target === 'all' ? (params.joinSync ?? params.mode === 'hud') : false;
    const recipients = new Set<string>();
    if (params.target !== 'all') recipients.add(params.target);

    const inst: ManagedUiInstance = {
      instanceId,
      generation,
      handle,
      ownerKey: params.ownerKey,
      ownerEntityId: params.ownerEntityId,
      docRef: params.docRef,
      mode: params.mode,
      anchor: params.mode === 'hud' ? (params.anchor ?? 'viewport-top') : undefined,
      dismissible: params.mode === 'modal' ? (params.dismissible ?? true) : false,
      passive: params.mode === 'hud' ? (params.passive ?? false) : false,
      order: typeof params.order === 'number' && Number.isFinite(params.order) ? params.order : 0,
      target: params.target,
      recipients,
      joinSync,
      entityId,
      proximityPolicy,
      authoritative: params.authoritative,
      state: sanitized.value,
      lastFlushAt: nowMs,
    };

    this.instances.set(instanceId, inst);
    this.emit(inst.target, this.toOpenMessage(inst, nowMs));
    return { ok: true, instance: inst };
  }

  private toOpenMessage(
    inst: ManagedUiInstance,
    serverNowMs: number,
  ): Extract<UiControlMessage, { op: 'open' }> {
    return {
      op: 'open',
      instanceId: inst.instanceId,
      generation: inst.generation,
      docRef: inst.docRef,
      mode: inst.mode,
      ...(inst.anchor ? { anchor: inst.anchor } : {}),
      dismissible: inst.dismissible,
      passive: inst.passive,
      order: inst.order,
      state: { ...inst.state },
      serverNowMs,
    };
  }

  private resolveOwned(handle: string, ownerKey: string): ManagedUiInstance | undefined {
    const parsed = parseUiHandle(handle);
    if (!parsed) return undefined;
    const inst = this.instances.get(parsed.instanceId);
    if (!inst) return undefined;
    if (inst.generation !== parsed.generation) return undefined;
    if (inst.ownerKey !== ownerKey) return undefined;
    return inst;
  }

  patch(
    handle: string,
    ownerKey: string,
    delta: unknown,
    nowMs = Date.now(),
  ): { ok: true } | { ok: false; error: string } {
    const inst = this.resolveOwned(handle, ownerKey);
    if (!inst) return { ok: false, error: 'UI instance unavailable or owned by another script' };
    const sanitized = sanitizeStateObject(delta, UI_BUDGETS.MAX_PATCH_BYTES, 'UI patch');
    if (!sanitized.ok) return sanitized;
    if (Object.keys(sanitized.value).length === 0) return { ok: true };

    const nextState = { ...inst.state, ...sanitized.value };
    const stateCheck = sanitizeStateObject(nextState, UI_BUDGETS.MAX_STATE_BYTES, 'UI state');
    if (!stateCheck.ok) return stateCheck;
    inst.state = stateCheck.value;
    const mergedPending = inst.pendingPatch
      ? { ...inst.pendingPatch, ...sanitized.value }
      : { ...sanitized.value };

    if (nowMs - inst.lastFlushAt >= COALESCE_INTERVAL_MS && !inst.pendingPatch) {
      inst.lastFlushAt = nowMs;
      this.emit(inst.target, {
        op: 'patch',
        instanceId: inst.instanceId,
        generation: inst.generation,
        patch: sanitized.value,
      });
    } else {
      const check = sanitizeStateObject(mergedPending, UI_BUDGETS.MAX_PATCH_BYTES, 'UI patch');
      if (!check.ok) {
        // Flush previous pending patch first so we never drop updates or exceed budget.
        this.flushInstance(inst, nowMs);
        inst.pendingPatch = sanitized.value;
      } else {
        inst.pendingPatch = check.value;
      }
    }
    return { ok: true };
  }

  set(
    handle: string,
    ownerKey: string,
    nextState: unknown,
    nowMs = Date.now(),
  ): { ok: true } | { ok: false; error: string } {
    const inst = this.resolveOwned(handle, ownerKey);
    if (!inst) return { ok: false, error: 'UI instance unavailable or owned by another script' };
    const sanitized = sanitizeStateObject(nextState, UI_BUDGETS.MAX_STATE_BYTES, 'UI state');
    if (!sanitized.ok) return sanitized;
    // Discard pending coalesced patches so `set` atomically replaces state without reordering.
    inst.pendingPatch = undefined;
    inst.state = sanitized.value;
    inst.lastFlushAt = nowMs;
    this.emit(inst.target, {
      op: 'set',
      instanceId: inst.instanceId,
      generation: inst.generation,
      state: { ...inst.state },
    });
    return { ok: true };
  }

  private flushInstance(inst: ManagedUiInstance, nowMs: number) {
    if (!inst.pendingPatch) return;
    const patch = inst.pendingPatch;
    inst.pendingPatch = undefined;
    inst.lastFlushAt = nowMs;
    this.emit(inst.target, {
      op: 'patch',
      instanceId: inst.instanceId,
      generation: inst.generation,
      patch,
    });
  }

  tick(nowMs = Date.now()) {
    for (const inst of this.instances.values()) {
      if (inst.pendingPatch && nowMs - inst.lastFlushAt >= COALESCE_INTERVAL_MS) {
        this.flushInstance(inst, nowMs);
      }
    }
  }

  close(handle: string, ownerKey: string): boolean {
    const inst = this.resolveOwned(handle, ownerKey);
    if (!inst) return false;
    inst.pendingPatch = undefined;
    this.instances.delete(inst.instanceId);
    this.emit(inst.target, {
      op: 'close',
      instanceId: inst.instanceId,
      generation: inst.generation,
    });
    return true;
  }

  closeOwnedBy(ownerKey: string): number {
    let closed = 0;
    for (const inst of [...this.instances.values()]) {
      if (inst.ownerKey !== ownerKey) continue;
      inst.pendingPatch = undefined;
      this.instances.delete(inst.instanceId);
      this.emit(inst.target, {
        op: 'close',
        instanceId: inst.instanceId,
        generation: inst.generation,
      });
      closed += 1;
    }
    return closed;
  }

  closeOwnedByEntity(entityId: string): number {
    let closed = 0;
    for (const inst of [...this.instances.values()]) {
      if (inst.ownerEntityId !== entityId) continue;
      inst.pendingPatch = undefined;
      this.instances.delete(inst.instanceId);
      this.emit(inst.target, {
        op: 'close',
        instanceId: inst.instanceId,
        generation: inst.generation,
      });
      closed += 1;
    }
    return closed;
  }

  playerLeft(actorId: string): void {
    for (const inst of [...this.instances.values()]) {
      if (inst.target === 'all') continue;
      if (!inst.recipients.delete(actorId)) continue;
      if (inst.recipients.size === 0) {
        inst.pendingPatch = undefined;
        this.instances.delete(inst.instanceId);
      }
    }
  }

  handleClientClose(actorId: string, instanceId: string, generation: number): boolean {
    const inst = this.instances.get(instanceId);
    if (!inst || !inst.authoritative || inst.generation !== generation) return false;
    if (inst.target === 'all') return false;
    if (!inst.recipients.has(actorId)) return false;
    if (!inst.dismissible) return false;
    inst.recipients.delete(actorId);
    if (inst.recipients.size === 0) {
      inst.pendingPatch = undefined;
      this.instances.delete(inst.instanceId);
    }
    this.callbacks.onClientClose?.(inst.ownerKey, inst.handle, actorId);
    return true;
  }

  handleAction(
    actorId: string,
    req: UiActionRequest,
    checkProximity?: (actorId: string, entityId: string) => boolean,
  ):
    | { ok: true; ownerKey: string; handle: string; action: string; payload: Record<string, unknown> }
    | { ok: false; error: string } {
    if (!req || typeof req.instanceId !== 'string' || !Number.isInteger(req.generation)) {
      return { ok: false, error: 'Invalid UI action request' };
    }
    if (typeof req.action !== 'string' || !NAME_PATTERN.test(req.action)) {
      return { ok: false, error: 'Invalid UI action name' };
    }
    const inst = this.instances.get(req.instanceId);
    if (!inst) return { ok: false, error: 'Unknown UI instance' };
    if (!inst.authoritative) return { ok: false, error: 'UI instance is not server-authoritative' };
    if (inst.generation !== req.generation) return { ok: false, error: 'Stale UI instance generation' };
    if (inst.target !== 'all' && !inst.recipients.has(actorId)) {
      return { ok: false, error: 'Actor is not a recipient of this UI instance' };
    }

    const proxFn = checkProximity ?? this.callbacks.checkProximity;
    if (inst.entityId && inst.proximityPolicy === 'continuous' && proxFn) {
      if (!proxFn(actorId, inst.entityId)) {
        return { ok: false, error: 'Player moved out of interaction range' };
      }
    }

    const actions = this.callbacks.resolveActions?.(inst.docRef);
    let payload: Record<string, unknown> = {};
    if (actions && Object.keys(actions).length > 0) {
      const contract = Object.hasOwn(actions, req.action) ? actions[req.action] : undefined;
      if (!contract) {
        return { ok: false, error: `Action '${req.action}' is not declared by '${inst.docRef}'` };
      }
      const checked = validateUiActionPayload(contract, req.payload);
      if (!checked.ok) return checked;
      payload = checked.value;
    } else if (req.payload !== undefined) {
      const sanitized = sanitizeStateObject(
        req.payload,
        UI_BUDGETS.MAX_ACTION_PAYLOAD_BYTES,
        'UI action payload',
      );
      if (!sanitized.ok) return sanitized;
      payload = sanitized.value;
    }

    return { ok: true, ownerKey: inst.ownerKey, handle: inst.handle, action: req.action, payload };
  }

  snapshotForPlayer(actorId: string, serverNowMs = Date.now()): Extract<UiControlMessage, { op: 'open' }>[] {
    const out: Extract<UiControlMessage, { op: 'open' }>[] = [];
    for (const inst of this.instances.values()) {
      if (!inst.authoritative) continue;
      if (inst.target === 'all' && inst.joinSync) {
        out.push(this.toOpenMessage(inst, serverNowMs));
      } else if (inst.target !== 'all' && inst.recipients.has(actorId)) {
        out.push(this.toOpenMessage(inst, serverNowMs));
      }
    }
    return out;
  }

  getInstance(instanceId: string): ManagedUiInstance | undefined {
    return this.instances.get(instanceId);
  }

  list(): readonly ManagedUiInstance[] {
    return [...this.instances.values()];
  }

  dispose(): void {
    for (const inst of this.instances.values()) {
      inst.pendingPatch = undefined;
    }
    this.instances.clear();
  }
}
