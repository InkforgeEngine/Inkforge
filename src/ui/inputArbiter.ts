export type InputContextKind =
  | 'passive-hud'
  | 'interactive-hud'
  | 'keyboard-control'
  | 'non-modal-panel'
  | 'modal'
  | 'system-overlay';

export interface InputContextSpec {
  id: string;
  kind: InputContextKind;
  captureMovement?: boolean;
  captureGameplayKeys?: boolean;
  captureHotbar?: boolean;
  captureChatShortcut?: boolean;
  dismissible?: boolean;
  restoreFocus?: boolean;
  onDismiss?: () => void;
}

export interface InputContextEntry {
  readonly id: string;
  readonly kind: InputContextKind;
  readonly captureMovement: boolean;
  readonly captureGameplayKeys: boolean;
  readonly captureHotbar: boolean;
  readonly captureChatShortcut: boolean;
  readonly dismissible: boolean;
  readonly restoreFocus: boolean;
  readonly onDismiss?: () => void;
  readonly previousFocus: HTMLElement | null;
}

export type EscapeOutcome = 'dismissed' | 'open-system-menu' | 'unhandled';

interface KindDefaults {
  captureMovement: boolean;
  captureGameplayKeys: boolean;
  captureHotbar: boolean;
  captureChatShortcut: boolean;
  dismissible: boolean;
  restoreFocus: boolean;
}

const KIND_DEFAULTS: Record<InputContextKind, KindDefaults> = {
  'passive-hud': {
    captureMovement: false,
    captureGameplayKeys: false,
    captureHotbar: false,
    captureChatShortcut: false,
    dismissible: false,
    restoreFocus: false,
  },
  'interactive-hud': {
    captureMovement: false,
    captureGameplayKeys: false,
    captureHotbar: false,
    captureChatShortcut: false,
    dismissible: false,
    restoreFocus: false,
  },
  'keyboard-control': {
    captureMovement: true,
    captureGameplayKeys: true,
    captureHotbar: true,
    captureChatShortcut: true,
    dismissible: true,
    restoreFocus: false,
  },
  'non-modal-panel': {
    captureMovement: false,
    captureGameplayKeys: false,
    captureHotbar: false,
    captureChatShortcut: false,
    dismissible: true,
    restoreFocus: false,
  },
  modal: {
    captureMovement: true,
    captureGameplayKeys: true,
    captureHotbar: true,
    captureChatShortcut: true,
    dismissible: true,
    restoreFocus: true,
  },
  'system-overlay': {
    captureMovement: true,
    captureGameplayKeys: true,
    captureHotbar: true,
    captureChatShortcut: true,
    dismissible: false,
    restoreFocus: true,
  },
};

function isDismissibleKind(kind: InputContextKind): boolean {
  return kind === 'keyboard-control' || kind === 'non-modal-panel' || kind === 'modal';
}

export class InputArbiter {
  private entries: InputContextEntry[] = [];
  private listeners = new Set<() => void>();
  private version = 0;
  private movementReleaseHandler?: () => void;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): number => this.version;

  private notify() {
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }

  setMovementReleaseHandler(fn?: () => void) {
    this.movementReleaseHandler = fn;
  }

  hasNativeDialog(): boolean {
    return typeof document !== 'undefined' && Boolean(document.querySelector('dialog[open]'));
  }

  isTypingTarget(target?: EventTarget | null): boolean {
    if (!target || typeof (target as HTMLElement).closest !== 'function') return false;
    const el = (target as HTMLElement).closest('input,select,textarea,[contenteditable=true]');
    if (!el) return false;
    if (el.tagName === 'INPUT') {
      const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
      if (
        type === 'checkbox' ||
        type === 'radio' ||
        type === 'range' ||
        type === 'button' ||
        type === 'submit' ||
        type === 'reset' ||
        type === 'color' ||
        type === 'file' ||
        type === 'image'
      ) {
        return false;
      }
    }
    return true;
  }

  push(spec: InputContextSpec) {
    const defaults = KIND_DEFAULTS[spec.kind];
    const existingIdx = this.entries.findIndex((e) => e.id === spec.id);
    const existing = existingIdx >= 0 ? this.entries[existingIdx] : undefined;
    const restoreFocus = spec.restoreFocus ?? defaults.restoreFocus;
    const captureMovement = spec.captureMovement ?? defaults.captureMovement;

    let previousFocus: HTMLElement | null = existing?.previousFocus ?? null;
    if (!existing && restoreFocus && typeof document !== 'undefined') {
      const active = document.activeElement;
      if (active && typeof (active as HTMLElement).focus === 'function' && active !== document.body) {
        previousFocus = active as HTMLElement;
      }
    }

    const entry: InputContextEntry = {
      id: spec.id,
      kind: spec.kind,
      captureMovement,
      captureGameplayKeys: spec.captureGameplayKeys ?? defaults.captureGameplayKeys,
      captureHotbar: spec.captureHotbar ?? defaults.captureHotbar,
      captureChatShortcut: spec.captureChatShortcut ?? defaults.captureChatShortcut,
      dismissible: spec.dismissible ?? defaults.dismissible,
      restoreFocus,
      onDismiss: spec.onDismiss,
      previousFocus,
    };

    if (existing) {
      if (existing.kind !== entry.kind) {
        this.entries.splice(existingIdx, 1);
        this.entries.push(entry);
      } else {
        this.entries[existingIdx] = entry;
      }
    } else {
      this.entries.push(entry);
    }

    if (captureMovement && (!existing || !existing.captureMovement)) {
      this.movementReleaseHandler?.();
    }

    this.notify();
  }

  pop(id: string) {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const [removed] = this.entries.splice(idx, 1);
    if (removed.restoreFocus && removed.previousFocus) {
      const target = removed.previousFocus;
      if (target.isConnected !== false) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          // Focus target may have become hidden or unfocusable.
        }
      }
    }
    this.notify();
  }

  top(): InputContextEntry | undefined {
    return this.entries[this.entries.length - 1];
  }

  list(): readonly InputContextEntry[] {
    return this.entries;
  }

  hasModal(): boolean {
    if (this.hasNativeDialog()) return true;
    return this.entries.some((e) => e.kind === 'modal' || e.kind === 'system-overlay');
  }

  blocksMovement(target?: EventTarget | null): boolean {
    if (this.hasNativeDialog() || this.isTypingTarget(target)) return true;
    return this.entries.some((e) => e.captureMovement);
  }

  blocksGameplayHotkeys(target?: EventTarget | null): boolean {
    if (this.hasNativeDialog() || this.isTypingTarget(target)) return true;
    return this.entries.some((e) => e.captureGameplayKeys);
  }

  blocksHotbar(target?: EventTarget | null): boolean {
    if (this.hasNativeDialog() || this.isTypingTarget(target)) return true;
    return this.entries.some((e) => e.captureHotbar);
  }

  blocksChatShortcut(target?: EventTarget | null): boolean {
    if (this.hasNativeDialog() || this.isTypingTarget(target)) return true;
    return this.entries.some((e) => e.captureChatShortcut);
  }

  handleEscape(): EscapeOutcome {
    if (this.hasNativeDialog()) return 'unhandled';
    const topEntry = this.top();
    if (topEntry?.kind === 'system-overlay') return 'unhandled';

    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (!isDismissibleKind(entry.kind)) continue;
      if (entry.dismissible && entry.onDismiss) {
        entry.onDismiss();
        return 'dismissed';
      }
      if (entry.kind === 'modal') {
        // Non-dismissible authored modals must never trap the player away from system controls.
        return 'open-system-menu';
      }
    }
    return 'unhandled';
  }

  reset() {
    const kept = this.entries.filter((e) => e.kind === 'system-overlay');
    if (kept.length !== this.entries.length) {
      this.entries = kept;
      this.notify();
    }
  }
}

export const inputArbiter = new InputArbiter();
