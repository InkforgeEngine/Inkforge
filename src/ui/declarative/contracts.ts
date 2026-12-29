import type { UiAnchorName } from './catalog';

/**
 * Initial budgets for creator-authored declarative UI definitions and runtime transport.
 *
 * Rationale:
 * - Authored YAML source definitions travel through the resource pipeline (not 8 KiB control
 *   frames), so `MAX_YAML_CHARS` stays generous (512 KiB) while compiled/expanded trees are
 *   bounded (`MAX_HUD_NODES`, `MAX_MODAL_NODES`, `MAX_DEPTH`) to keep rendering predictable.
 * - Per-player runtime instances and patch/state payloads are bounded to protect WebSocket
 *   framing (16 KiB maxPacket) and server memory/bandwidth.
 * - Rapid server state patches coalesce at `PATCH_COALESCE_HZ` within the same instance
 *   generation without reordering lifecycle transitions.
 */
export const UI_BUDGETS = {
  MAX_HUD_NODES: 256,
  MAX_MODAL_NODES: 512,
  MAX_DEPTH: 24,
  MAX_COMPONENTS: 128,
  MAX_ACTIONS: 64,
  MAX_ACTION_FIELDS: 16,
  MAX_YAML_CHARS: 512 * 1024,
  MAX_INSTANCES_PER_PLAYER: 16,
  MAX_PATCH_BYTES: 8192,
  MAX_STATE_BYTES: 16384,
  MAX_ACTION_PAYLOAD_BYTES: 2048,
  PATCH_COALESCE_HZ: 10,
} as const;

export const UI_ACTION_FIELD_TYPES = ['string', 'number', 'integer', 'boolean'] as const;
export type UiActionFieldType = (typeof UI_ACTION_FIELD_TYPES)[number];

export interface UiActionFieldSpec {
  readonly type: UiActionFieldType;
  readonly required?: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly maxLength?: number;
  readonly enum?: readonly (string | number | boolean)[];
}

export interface UiActionContract {
  readonly id: string;
  readonly payload: Readonly<Record<string, UiActionFieldSpec>>;
}

export interface UiDocumentMeta {
  readonly format: 1;
  readonly mode?: 'hud' | 'modal';
  readonly anchor?: UiAnchorName;
  readonly dismissible?: boolean;
  readonly passive?: boolean;
  readonly title?: string;
}

export interface UiInstanceOwner {
  readonly kind: 'entity' | 'script' | 'local';
  readonly entityId?: string;
  readonly scriptSlot?: number;
  readonly scriptId?: string;
}

export type UiProximityPolicy = 'none' | 'open-only' | 'continuous';

export interface UiLifecycleIdentity {
  readonly instanceId: string;
  readonly generation: number;
}

export type UiControlMessage =
  | {
      readonly op: 'open';
      readonly instanceId: string;
      readonly generation: number;
      readonly docRef: string;
      readonly mode: 'hud' | 'modal';
      readonly anchor?: UiAnchorName;
      readonly dismissible: boolean;
      readonly passive: boolean;
      readonly order: number;
      readonly state: Record<string, unknown>;
      readonly serverNowMs: number;
    }
  | {
      readonly op: 'patch';
      readonly instanceId: string;
      readonly generation: number;
      readonly patch: Record<string, unknown>;
    }
  | {
      readonly op: 'set';
      readonly instanceId: string;
      readonly generation: number;
      readonly state: Record<string, unknown>;
    }
  | {
      readonly op: 'close';
      readonly instanceId: string;
      readonly generation: number;
    }
  | {
      readonly op: 'snapshot';
      readonly serverNowMs: number;
      readonly instances: Extract<UiControlMessage, { op: 'open' }>[];
    };

export interface UiActionRequest {
  readonly instanceId: string;
  readonly generation: number;
  readonly action: string;
  readonly payload?: Record<string, unknown>;
}

export const FORBIDDEN_UI_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function isSafeUiImageUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('vbscript:')) return false;
  if (lower.startsWith('http:') || lower.startsWith('https:') || lower.startsWith('//')) return false;
  if (lower.startsWith('data:')) {
    return /^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);/i.test(trimmed);
  }
  if (lower.startsWith('blob:') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
  return !/^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

export function validateUiActionPayload(
  contract: UiActionContract,
  payload: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (payload === undefined || payload === null) {
    for (const [key, spec] of Object.entries(contract.payload)) {
      if (spec.required) {
        return { ok: false, error: `Action '${contract.id}' requires field '${key}'` };
      }
    }
    return { ok: true, value: {} };
  }

  if (!isPlainRecord(payload)) {
    return { ok: false, error: `Action '${contract.id}' payload must be an object` };
  }

  let encoded: string;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    return { ok: false, error: `Action '${contract.id}' payload must be JSON-serializable` };
  }
  if (utf8ByteLength(encoded) > UI_BUDGETS.MAX_ACTION_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `Action '${contract.id}' payload exceeds ${UI_BUDGETS.MAX_ACTION_PAYLOAD_BYTES} bytes`,
    };
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (FORBIDDEN_UI_KEYS.has(key)) {
      return { ok: false, error: `Action '${contract.id}' contains forbidden key '${key}'` };
    }
    if (!Object.hasOwn(contract.payload, key)) {
      return { ok: false, error: `Action '${contract.id}' does not declare field '${key}'` };
    }
    const spec = contract.payload[key];
    switch (spec.type) {
      case 'string': {
        if (typeof value !== 'string') {
          return { ok: false, error: `Field '${key}' must be a string` };
        }
        if (spec.maxLength !== undefined && value.length > spec.maxLength) {
          return { ok: false, error: `Field '${key}' exceeds maxLength ${spec.maxLength}` };
        }
        break;
      }
      case 'number': {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return { ok: false, error: `Field '${key}' must be a finite number` };
        }
        if (spec.min !== undefined && value < spec.min) {
          return { ok: false, error: `Field '${key}' must be >= ${spec.min}` };
        }
        if (spec.max !== undefined && value > spec.max) {
          return { ok: false, error: `Field '${key}' must be <= ${spec.max}` };
        }
        break;
      }
      case 'integer': {
        if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isFinite(value)) {
          return { ok: false, error: `Field '${key}' must be an integer` };
        }
        if (spec.min !== undefined && value < spec.min) {
          return { ok: false, error: `Field '${key}' must be >= ${spec.min}` };
        }
        if (spec.max !== undefined && value > spec.max) {
          return { ok: false, error: `Field '${key}' must be <= ${spec.max}` };
        }
        break;
      }
      case 'boolean': {
        if (typeof value !== 'boolean') {
          return { ok: false, error: `Field '${key}' must be a boolean` };
        }
        break;
      }
    }
    if (spec.enum && !spec.enum.includes(value as string | number | boolean)) {
      return { ok: false, error: `Field '${key}' is not one of the allowed enum values` };
    }
    out[key] = value;
  }

  for (const [key, spec] of Object.entries(contract.payload)) {
    if (spec.required && !Object.hasOwn(out, key)) {
      return { ok: false, error: `Action '${contract.id}' requires field '${key}'` };
    }
  }

  return { ok: true, value: out };
}
