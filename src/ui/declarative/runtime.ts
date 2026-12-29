import type { Ref } from '../../resources/catalog';
import type { Resources } from '../../resources/resolver';
import { compileUiDocument, extractUiDocumentDependencies, type UiDocument } from './compiler';
import type { UiActionRequest, UiControlMessage } from './contracts';
import { uiStore } from './store';

interface ActiveEntry {
  readonly instanceId: string;
  readonly generation: number;
  readonly authoritative: boolean;
  readonly docRef: string;
  state: Record<string, unknown>;
  closed: boolean;
  mountedPanelId?: string;
  onAction?: (action: string, payload?: Record<string, unknown>) => void;
  onClose?: () => void;
}

export interface ClientUiRuntimeOptions {
  resources: Resources;
  sendAction?: (req: UiActionRequest) => void;
  sendClose?: (instanceId: string, generation: number) => void;
  onError?: (message: string) => void;
}

export class ClientUiRuntime {
  private readonly entries = new Map<string, ActiveEntry>();
  private readonly textureUrls = new Map<string, string>();
  private epoch = 0;

  constructor(private readonly options: ClientUiRuntimeOptions) {
    uiStore.setResourceUrlResolver((id) => this.textureUrls.get(id));
  }

  private async loadCompiled(docRef: string): Promise<UiDocument> {
    const importMap: Record<string, { source: string; yaml: string }> = {};
    const visited = new Set<string>();
    const activeStack = new Set<string>();
    const textureRefs = new Map<string, Ref>();

    const loadRecursive = async (
      refOrId: string | Ref,
    ): Promise<{ desc: ReturnType<Resources['describe']>; yaml: string }> => {
      const desc = this.options.resources.describe(refOrId);
      const key = `${desc.id}@${desc.revision}`;
      if (activeStack.has(desc.id)) {
        throw new Error(`Circular UI import '${desc.id}'`);
      }
      if (visited.has(key)) {
        const existing = importMap[desc.id];
        return { desc, yaml: existing?.yaml ?? '' };
      }
      activeStack.add(desc.id);
      try {
        const blob = await this.options.resources.read(desc);
        const yaml = await blob.text();
        const deps = extractUiDocumentDependencies(yaml, desc.id);
        for (const texId of deps.textures) {
          const pinned = desc.dependencies.find((d) => d.id === texId);
          if (pinned) textureRefs.set(texId, pinned);
        }
        for (const impId of deps.imports) {
          const pinned = desc.dependencies.find((d) => d.id === impId);
          const child = await loadRecursive(pinned ?? impId);
          importMap[impId] = { source: impId, yaml: child.yaml };
          importMap[child.desc.id] = { source: child.desc.id, yaml: child.yaml };
        }
        visited.add(key);
        importMap[desc.id] = { source: desc.id, yaml };
        return { desc, yaml };
      } finally {
        activeStack.delete(desc.id);
      }
    };

    const root = await loadRecursive(docRef);
    const compiled = compileUiDocument(root.yaml, {
      source: root.desc.id,
      imports: (_alias, path) => importMap[path],
    });

    // Preload texture dependencies into object URLs using exact pinned refs when available.
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      for (const texId of compiled.dependencies.textures) {
        if (this.textureUrls.has(texId)) continue;
        try {
          const pinned = textureRefs.get(texId);
          const texDesc = this.options.resources.describe(
            pinned && pinned.revision ? pinned : texId,
          );
          const texBlob = await this.options.resources.read(texDesc);
          this.textureUrls.set(texId, URL.createObjectURL(texBlob));
        } catch {
          // Missing optional texture should not prevent the panel from mounting.
        }
      }
    }

    return compiled;
  }

  handleControl(message: UiControlMessage): void {
    switch (message.op) {
      case 'snapshot': {
        uiStore.setServerClockOffset(message.serverNowMs - Date.now());
        const keep = new Set(message.instances.map((i) => i.instanceId));
        for (const [id, entry] of [...this.entries.entries()]) {
          if (entry.authoritative && !keep.has(id)) {
            this.closeEntry(entry);
          }
        }
        for (const openMsg of message.instances) {
          this.openEntry(openMsg, true);
        }
        return;
      }
      case 'open': {
        uiStore.setServerClockOffset(message.serverNowMs - Date.now());
        this.openEntry(message, true);
        return;
      }
      case 'patch': {
        const entry = this.entries.get(message.instanceId);
        if (!entry || !entry.authoritative || entry.generation !== message.generation || entry.closed) {
          return;
        }
        Object.assign(entry.state, message.patch);
        if (entry.mountedPanelId) {
          uiStore.patchState(entry.mountedPanelId, message.patch, entry.generation);
        }
        return;
      }
      case 'set': {
        const entry = this.entries.get(message.instanceId);
        if (!entry || !entry.authoritative || entry.generation !== message.generation || entry.closed) {
          return;
        }
        entry.state = { ...message.state };
        if (entry.mountedPanelId) {
          uiStore.setState(entry.mountedPanelId, entry.state, entry.generation);
        }
        return;
      }
      case 'close': {
        const entry = this.entries.get(message.instanceId);
        if (!entry || !entry.authoritative || entry.generation !== message.generation) {
          return;
        }
        this.closeEntry(entry);
        return;
      }
    }
  }

  handleLocalControl(
    message: UiControlMessage,
    handlers?: {
      onAction?: (action: string, payload?: Record<string, unknown>) => void;
      onClose?: () => void;
    },
  ): void {
    switch (message.op) {
      case 'open': {
        this.openEntry(message, false, handlers);
        return;
      }
      case 'patch': {
        const entry = this.entries.get(message.instanceId);
        if (!entry || entry.authoritative || entry.generation !== message.generation || entry.closed) {
          return;
        }
        Object.assign(entry.state, message.patch);
        if (entry.mountedPanelId) {
          uiStore.patchState(entry.mountedPanelId, message.patch, entry.generation);
        }
        return;
      }
      case 'set': {
        const entry = this.entries.get(message.instanceId);
        if (!entry || entry.authoritative || entry.generation !== message.generation || entry.closed) {
          return;
        }
        entry.state = { ...message.state };
        if (entry.mountedPanelId) {
          uiStore.setState(entry.mountedPanelId, entry.state, entry.generation);
        }
        return;
      }
      case 'close': {
        const entry = this.entries.get(message.instanceId);
        if (!entry || entry.authoritative || entry.generation !== message.generation) {
          return;
        }
        this.closeEntry(entry);
        return;
      }
      case 'snapshot':
        return;
    }
  }

  private openEntry(
    msg: Extract<UiControlMessage, { op: 'open' }>,
    authoritative: boolean,
    handlers?: {
      onAction?: (action: string, payload?: Record<string, unknown>) => void;
      onClose?: () => void;
    },
  ): void {
    const prev = this.entries.get(msg.instanceId);
    if (prev) {
      // Never allow a non-authoritative local open to overwrite an authoritative server instance.
      if (prev.authoritative && !authoritative) {
        this.options.onError?.(`Refused local UI override of authoritative instance '${msg.instanceId}'`);
        return;
      }
      this.closeEntry(prev);
    }

    const entry: ActiveEntry = {
      instanceId: msg.instanceId,
      generation: msg.generation,
      authoritative,
      docRef: msg.docRef,
      state: { ...msg.state },
      closed: false,
      onAction: handlers?.onAction,
      onClose: handlers?.onClose,
    };
    this.entries.set(msg.instanceId, entry);
    const loadEpoch = this.epoch;

    void this.loadCompiled(msg.docRef)
      .then((doc) => {
        if (
          loadEpoch !== this.epoch ||
          entry.closed ||
          this.entries.get(msg.instanceId) !== entry
        ) {
          return;
        }
        const docId = uiStore.defineCompiled(doc);
        const panelId = uiStore.open(docId, {
          mode: msg.mode === 'hud' ? 'anchor' : 'modal',
          anchor: msg.mode === 'hud' ? (msg.anchor ?? doc.meta.anchor ?? 'viewport-top') : undefined,
          dismissible: msg.mode === 'modal' ? msg.dismissible : false,
          passive: msg.mode === 'hud' ? msg.passive : false,
          order: msg.order,
          generation: msg.generation,
          authoritative,
          initialState: { ...entry.state },
          onAction: (action, payload) => {
            if (entry.closed || this.entries.get(msg.instanceId) !== entry) return;
            if (authoritative) {
              this.options.sendAction?.({
                instanceId: entry.instanceId,
                generation: entry.generation,
                action,
                payload,
              });
            } else {
              entry.onAction?.(action, payload);
            }
          },
          onClose: () => {
            if (entry.closed) return;
            entry.closed = true;
            if (this.entries.get(msg.instanceId) === entry) {
              this.entries.delete(msg.instanceId);
            }
            if (authoritative) {
              this.options.sendClose?.(entry.instanceId, entry.generation);
            } else {
              entry.onClose?.();
            }
          },
        });
        entry.mountedPanelId = panelId;
      })
      .catch((error) => {
        if (loadEpoch !== this.epoch || entry.closed) return;
        entry.closed = true;
        if (this.entries.get(msg.instanceId) === entry) {
          this.entries.delete(msg.instanceId);
        }
        this.options.onError?.(
          `Failed to load UI '${msg.docRef}': ${(error as Error).message}`,
        );
      });
  }

  private closeEntry(entry: ActiveEntry): void {
    entry.closed = true;
    if (this.entries.get(entry.instanceId) === entry) {
      this.entries.delete(entry.instanceId);
    }
    if (entry.mountedPanelId) {
      const panelId = entry.mountedPanelId;
      entry.mountedPanelId = undefined;
      uiStore.close(panelId);
    }
  }

  isActive(instanceId: string): boolean {
    const entry = this.entries.get(instanceId);
    return Boolean(entry && !entry.closed);
  }

  reset(): void {
    this.epoch += 1;
    for (const entry of this.entries.values()) {
      entry.closed = true;
    }
    this.entries.clear();
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const url of this.textureUrls.values()) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke failures for mock environments.
        }
      }
    }
    this.textureUrls.clear();
    uiStore.reset();
  }
}
