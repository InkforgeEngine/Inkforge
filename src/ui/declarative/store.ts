import {
  compileUiDocument,
  isUiValue,
  type UiDocument,
  type UiPanelNode,
} from './compiler';
import {
  isUiAnchor,
  PREDEFINED_UI_DOCUMENTS,
  UI_ANCHORS,
  type UiAnchorName,
} from './catalog';
import { validateUiActionPayload } from './contracts';

export interface UiDefineOptions {
  source?: string;
  imports?: Record<string, string>;
}

export interface UiOpenOptions {
  mode?: 'modal' | 'anchor';
  anchor?: UiAnchorName;
  modal?: boolean;
  dismissible?: boolean;
  passive?: boolean;
  order?: number;
  generation?: number;
  authoritative?: boolean;
  initialState?: Record<string, unknown>;
  get?: (key: string) => unknown;
  set?: (key: string, value: unknown) => void;
  onEvent?: (path: string, event: string, value?: unknown) => void;
  onAction?: (action: string, payload?: Record<string, unknown>) => void;
  onClose?: () => void;
}

export interface UiPanelInstance {
  readonly id: string;
  readonly docId: string;
  readonly document: UiDocument;
  readonly mode: 'modal' | 'anchor';
  readonly anchor?: UiAnchorName;
  readonly modal: boolean;
  readonly dismissible: boolean;
  readonly passive: boolean;
  readonly order: number;
  readonly generation: number;
  readonly authoritative: boolean;
  replicatedState: Record<string, unknown>;
  readonly localState: Map<string, Record<string, unknown>>;
  readonly focusedPaths: Set<string>;
  readonly get?: (key: string) => unknown;
  readonly set?: (key: string, value: unknown) => void;
  readonly onEvent?: (path: string, event: string, value?: unknown) => void;
  readonly onAction?: (action: string, payload?: Record<string, unknown>) => void;
  readonly onClose?: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function seedLocalState(node: UiPanelNode, target: Map<string, Record<string, unknown>>): void {
  if (Object.keys(node.state).length > 0 && !target.has(node.scope)) {
    target.set(node.scope, { ...node.state });
  }
  for (const child of node.children) {
    seedLocalState(child, target);
  }
}

export class UiStore {
  private readonly runtimeDocs = new Map<string, UiDocument>();
  private readonly instances = new Map<string, UiPanelInstance>();
  private readonly listeners = new Set<() => void>();
  private docCounter = 0;
  private panelCounter = 0;
  private revision = 0;
  private serverClockOffsetMs = 0;
  private resourceUrlResolver?: (resourceId: string) => string | undefined;

  setServerClockOffset(offsetMs: number): void {
    this.serverClockOffsetMs = Number.isFinite(offsetMs) ? offsetMs : 0;
  }

  getServerNowMs(): number {
    return Date.now() + this.serverClockOffsetMs;
  }

  setResourceUrlResolver(fn?: (resourceId: string) => string | undefined): void {
    this.resourceUrlResolver = fn;
  }

  resolveResourceUrl(resourceId: string): string | undefined {
    return this.resourceUrlResolver?.(resourceId);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): number => this.revision;

  private notify(): void {
    this.revision += 1;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  define(yamlText: string, options: UiDefineOptions = {}): string {
    const imports = options.imports;
    const compiled = compileUiDocument(yamlText, {
      source: options.source,
      imports: (alias) => {
        if (imports && Object.hasOwn(imports, alias)) {
          return imports[alias];
        }
        return undefined;
      },
    });
    return this.defineCompiled(compiled);
  }

  defineCompiled(compiled: UiDocument): string {
    this.docCounter += 1;
    const id = `doc_${this.docCounter}`;
    this.runtimeDocs.set(id, compiled);
    return id;
  }

  private resolveDocument(docOrId: string): { docId: string; document: UiDocument } {
    const runtime = this.runtimeDocs.get(docOrId);
    if (runtime) return { docId: docOrId, document: runtime };
    if (Object.hasOwn(PREDEFINED_UI_DOCUMENTS, docOrId)) {
      return { docId: docOrId, document: PREDEFINED_UI_DOCUMENTS[docOrId] };
    }
    throw new Error(`Unknown declarative UI document '${docOrId}'`);
  }

  show(docOrId: string, options: UiOpenOptions = {}): string {
    return this.open(docOrId, {
      ...options,
      mode: 'modal',
      modal: true,
      dismissible: options.dismissible ?? true,
    });
  }

  mount(docOrId: string, anchor: string, options: UiOpenOptions = {}): string {
    if (!isUiAnchor(anchor)) {
      throw new Error(`Unknown UI anchor '${anchor}'. Valid anchors: ${UI_ANCHORS.join(', ')}`);
    }
    return this.open(docOrId, {
      ...options,
      mode: 'anchor',
      anchor,
      modal: false,
      dismissible: false,
    });
  }

  open(docOrId: string, options: UiOpenOptions = {}): string {
    const { docId, document } = this.resolveDocument(docOrId);
    const mode: 'modal' | 'anchor' = options.anchor ? 'anchor' : (options.mode ?? 'modal');
    let anchor: UiAnchorName | undefined;
    if (mode === 'anchor') {
      if (!options.anchor || !isUiAnchor(options.anchor)) {
        throw new Error(
          `Anchor mode requires a valid anchor (${UI_ANCHORS.join(', ')})`,
        );
      }
      anchor = options.anchor;
    }

    const rootModalProp = document.root.props.modal;
    const modal = mode === 'modal' ? (options.modal ?? (typeof rootModalProp === 'boolean' ? rootModalProp : true)) : false;
    const dismissible =
      mode === 'modal' ? (options.dismissible ?? document.meta.dismissible ?? true) : false;
    const passive =
      mode === 'anchor'
        ? (options.passive ?? document.meta.passive ?? document.root.props.passive === true)
        : false;
    const order = typeof options.order === 'number' && Number.isFinite(options.order) ? options.order : 0;
    const generation = typeof options.generation === 'number' && Number.isFinite(options.generation)
      ? options.generation
      : 1;
    const authoritative = options.authoritative === true;

    this.panelCounter += 1;
    const id = `panel_${this.panelCounter}`;
    const localState = new Map<string, Record<string, unknown>>();
    seedLocalState(document.root, localState);

    const instance: UiPanelInstance = {
      id,
      docId,
      document,
      mode,
      anchor,
      modal,
      dismissible,
      passive,
      order,
      generation,
      authoritative,
      replicatedState: options.initialState ? { ...options.initialState } : {},
      localState,
      focusedPaths: new Set<string>(),
      get: options.get,
      set: options.set,
      onEvent: options.onEvent,
      onAction: options.onAction,
      onClose: options.onClose,
    };

    this.instances.set(id, instance);
    this.notify();
    return id;
  }

  close(panelId: string): boolean {
    const instance = this.instances.get(panelId);
    if (!instance) return false;
    this.instances.delete(panelId);
    this.notify();
    if (instance.onClose) {
      try {
        instance.onClose();
      } catch (err) {
        console.error(`[GUI] onClose error for '${panelId}':`, err);
      }
    }
    return true;
  }

  closeAll(target?: string): number {
    if (target !== undefined && target !== 'modal' && !isUiAnchor(target)) {
      throw new Error(`Unknown UI closeAll target '${target}'`);
    }
    const toClose: string[] = [];
    for (const instance of this.instances.values()) {
      if (!target) {
        toClose.push(instance.id);
      } else if (target === 'modal') {
        if (instance.mode === 'modal') toClose.push(instance.id);
      } else if (instance.anchor === target) {
        toClose.push(instance.id);
      }
    }
    let closed = 0;
    for (const id of toClose) {
      if (this.close(id)) closed += 1;
    }
    return closed;
  }

  invalidate(panelId?: string): void {
    if (panelId !== undefined && !this.instances.has(panelId)) return;
    if (this.instances.size === 0) return;
    this.notify();
  }

  refreshAll(): void {
    if (this.instances.size === 0) return;
    this.notify();
  }

  isOpen(panelId: string): boolean {
    return this.instances.has(panelId);
  }

  getInstance(panelId: string): UiPanelInstance | undefined {
    return this.instances.get(panelId);
  }

  getModals(): UiPanelInstance[] {
    const list: UiPanelInstance[] = [];
    for (const instance of this.instances.values()) {
      if (instance.mode === 'modal') list.push(instance);
    }
    return list;
  }

  getAnchorPanels(anchor: UiAnchorName): UiPanelInstance[] {
    const list: UiPanelInstance[] = [];
    for (const instance of this.instances.values()) {
      if (instance.mode === 'anchor' && instance.anchor === anchor) {
        list.push(instance);
      }
    }
    return list.sort((a, b) => a.order - b.order);
  }

  hasModal(): boolean {
    for (const instance of this.instances.values()) {
      if (instance.mode === 'modal') return true;
    }
    return false;
  }

  dismissTopModal(): boolean {
    const modals = this.getModals();
    for (let i = modals.length - 1; i >= 0; i--) {
      if (modals[i].dismissible) {
        return this.close(modals[i].id);
      }
    }
    return false;
  }

  listDocuments(): string[] {
    return [
      ...Object.keys(PREDEFINED_UI_DOCUMENTS),
      ...this.runtimeDocs.keys(),
    ];
  }

  getAnchors(): readonly UiAnchorName[] {
    return UI_ANCHORS;
  }

  patchState(panelId: string, delta: Record<string, unknown>, generation?: number): boolean {
    const instance = this.instances.get(panelId);
    if (!instance) return false;
    if (generation !== undefined && instance.generation !== generation) return false;
    Object.assign(instance.replicatedState, delta);
    this.notify();
    return true;
  }

  setState(panelId: string, nextState: Record<string, unknown>, generation?: number): boolean {
    const instance = this.instances.get(panelId);
    if (!instance) return false;
    if (generation !== undefined && instance.generation !== generation) return false;
    instance.replicatedState = { ...nextState };
    this.notify();
    return true;
  }

  resolveValue(instance: UiPanelInstance, value: unknown, scope: string): unknown {
    if (isUiValue(value)) {
      if (value.kind === 'bind') {
        if (instance.get) {
          try {
            return instance.get(value.key);
          } catch (err) {
            console.error(`[GUI] get('${value.key}') failed on '${instance.id}':`, err);
            return undefined;
          }
        }
        return instance.replicatedState[value.key];
      }
      return instance.localState.get(scope)?.[value.key];
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.resolveValue(instance, item, scope));
    }
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = this.resolveValue(instance, v, scope);
      }
      return out;
    }
    return value;
  }

  resolveProp<T = unknown>(instance: UiPanelInstance, node: UiPanelNode, propName: string): T | undefined {
    if (!Object.hasOwn(node.props, propName)) return undefined;
    return this.resolveValue(instance, node.props[propName], node.scope) as T | undefined;
  }

  setProp(instance: UiPanelInstance, node: UiPanelNode, propName: string, nextValue: unknown): boolean {
    if (!Object.hasOwn(node.props, propName)) return false;
    const raw = node.props[propName];
    if (!isUiValue(raw)) return false;

    if (raw.kind === 'local') {
      let bucket = instance.localState.get(node.scope);
      if (!bucket) {
        bucket = {};
        instance.localState.set(node.scope, bucket);
      }
      bucket[raw.key] = nextValue;
      this.notify();
      return true;
    }

    if (raw.kind === 'bind') {
      if (instance.set) {
        try {
          instance.set(raw.key, nextValue);
        } catch (err) {
          console.error(`[GUI] set('${raw.key}') failed on '${instance.id}':`, err);
        }
      }
      this.notify();
      return true;
    }

    return false;
  }

  emitEvent(instance: UiPanelInstance, path: string, event: string, value?: unknown): void {
    if (instance.onEvent) {
      try {
        instance.onEvent(path, event, value);
      } catch (err) {
        console.error(`[GUI] onEvent('${path}', '${event}') failed on '${instance.id}':`, err);
      }
    }
    if (event === 'close' && this.instances.has(instance.id) && (!instance.authoritative || instance.dismissible)) {
      this.close(instance.id);
    }
  }

  emitAction(instance: UiPanelInstance, action: string, payload?: Record<string, unknown>): boolean {
    const contract = Object.hasOwn(instance.document.actions, action)
      ? instance.document.actions[action]
      : undefined;
    let validated: Record<string, unknown> = payload ?? {};
    if (contract) {
      const check = validateUiActionPayload(contract, payload);
      if (!check.ok) {
        console.warn(`[GUI] Rejected action '${action}' on '${instance.id}': ${check.error}`);
        return false;
      }
      validated = check.value;
    } else if (Object.keys(instance.document.actions).length > 0) {
      console.warn(`[GUI] Rejected undeclared action '${action}' on '${instance.id}'`);
      return false;
    }
    if (instance.onAction) {
      try {
        instance.onAction(action, validated);
      } catch (err) {
        console.error(`[GUI] onAction('${action}') failed on '${instance.id}':`, err);
        return false;
      }
    }
    if (action === 'close' && this.instances.has(instance.id) && (!instance.authoritative || instance.dismissible)) {
      this.close(instance.id);
    }
    return true;
  }

  setFocused(instance: UiPanelInstance, path: string, focused: boolean): void {
    if (focused) instance.focusedPaths.add(path);
    else instance.focusedPaths.delete(path);
  }

  isFocused(instance: UiPanelInstance, path: string): boolean {
    return instance.focusedPaths.has(path);
  }

  reset(): void {
    const ids = [...this.instances.keys()];
    for (const id of ids) {
      this.instances.delete(id);
    }
    this.runtimeDocs.clear();
    this.docCounter = 0;
    this.panelCounter = 0;
    this.serverClockOffsetMs = 0;
    this.notify();
  }
}

export const uiStore = new UiStore();
