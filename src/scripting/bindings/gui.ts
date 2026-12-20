import { LuaBinder, LuaBinding, LuaBindings, type BindingContext } from 'webluabridge';
import {
  uiStore,
  type UiDefineOptions,
  type UiOpenOptions,
} from '../../ui/declarative/store';
import type { UiAnchorName } from '../../ui/declarative/catalog';

function asRecord(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a table/object`);
  }
  return value as Record<string, unknown>;
}

function parseDefineOptions(raw: unknown): UiDefineOptions {
  const record = asRecord(raw, 'GUI.define(options)');
  if (!record) return {};
  const options: UiDefineOptions = {};
  if (record.source !== undefined && record.source !== null) {
    if (typeof record.source !== 'string') throw new Error('GUI.define(options).source must be a string');
    options.source = record.source;
  }
  if (record.imports !== undefined && record.imports !== null) {
    const imports = asRecord(record.imports, 'GUI.define(options).imports');
    options.imports = {};
    for (const [alias, yaml] of Object.entries(imports ?? {})) {
      if (typeof yaml !== 'string') throw new Error(`GUI.define imports['${alias}'] must be a YAML string`);
      options.imports[alias] = yaml;
    }
  }
  return options;
}

function parseOpenOptions(raw: unknown, label: string): UiOpenOptions {
  const record = asRecord(raw, label);
  if (!record) return {};
  const options: UiOpenOptions = {};
  if (record.mode === 'modal' || record.mode === 'anchor') options.mode = record.mode;
  if (record.anchor !== undefined && record.anchor !== null) {
    if (typeof record.anchor !== 'string') throw new Error(`${label}.anchor must be a string`);
    options.anchor = record.anchor as UiAnchorName;
  }
  if (record.modal !== undefined) options.modal = Boolean(record.modal);
  if (record.dismissible !== undefined) options.dismissible = Boolean(record.dismissible);
  if (typeof record.order === 'number' && Number.isFinite(record.order)) options.order = record.order;
  if (typeof record.get === 'function') options.get = record.get as UiOpenOptions['get'];
  if (typeof record.set === 'function') options.set = record.set as UiOpenOptions['set'];
  if (typeof record.onEvent === 'function') options.onEvent = record.onEvent as UiOpenOptions['onEvent'];
  if (typeof record.onClose === 'function') options.onClose = record.onClose as UiOpenOptions['onClose'];
  return options;
}

@LuaBinder({ namespace: 'GUI', readonly: true })
export class GuiBindings extends LuaBindings {
  private readonly ownedPanelIds = new Set<string>();

  constructor(ctx: BindingContext) {
    super(ctx);
  }

  private track(id: string): string {
    this.ownedPanelIds.add(id);
    return id;
  }

  @LuaBinding({ name: 'define', description: 'Compile a declarative YAML UI document.', args: [{ name: 'yaml', type: 'string' }, { name: 'options', type: 'table?' }], returnType: 'string' })
  static define(yaml: string, options?: unknown): string {
    return uiStore.define(yaml, parseDefineOptions(options));
  }

  @LuaBinding({ name: 'open', description: 'Open a UI document as a modal or anchored panel.', args: [{ name: 'docOrId', type: 'string' }, { name: 'options', type: 'table?' }], returnType: 'string' })
  static open(docOrId: string, options?: unknown): string {
    if (typeof docOrId !== 'string' || !docOrId.trim()) throw new Error('GUI.open requires a document ID');
    const instance = this as unknown as GuiBindings;
    return instance.track(uiStore.open(docOrId, parseOpenOptions(options, 'GUI.open(options)')));
  }

  @LuaBinding({ name: 'show', description: 'Open a UI document as a modal panel.', args: [{ name: 'docOrId', type: 'string' }, { name: 'options', type: 'table?' }], returnType: 'string' })
  static show(docOrId: string, options?: unknown): string {
    if (typeof docOrId !== 'string' || !docOrId.trim()) throw new Error('GUI.show requires a document ID');
    const instance = this as unknown as GuiBindings;
    return instance.track(uiStore.show(docOrId, parseOpenOptions(options, 'GUI.show(options)')));
  }

  @LuaBinding({ name: 'mount', description: 'Mount a UI document into a viewport anchor.', args: [{ name: 'docOrId', type: 'string' }, { name: 'anchor', type: 'string' }, { name: 'options', type: 'table?' }], returnType: 'string' })
  static mount(docOrId: string, anchor: string, options?: unknown): string {
    if (typeof docOrId !== 'string' || !docOrId.trim()) throw new Error('GUI.mount requires a document ID');
    if (typeof anchor !== 'string' || !anchor.trim()) throw new Error('GUI.mount requires an anchor name');
    const instance = this as unknown as GuiBindings;
    return instance.track(uiStore.mount(docOrId, anchor, parseOpenOptions(options, 'GUI.mount(options)')));
  }

  @LuaBinding({ name: 'close', description: 'Close an open panel instance.', args: [{ name: 'panelId', type: 'string' }], returnType: 'boolean' })
  static close(panelId: string): boolean {
    const instance = this as unknown as GuiBindings;
    instance.ownedPanelIds.delete(panelId);
    return typeof panelId === 'string' && uiStore.close(panelId);
  }

  @LuaBinding({ name: 'closeAll', description: 'Close all open panels, or panels at one anchor.', args: [{ name: 'anchor', type: 'string?' }], returnType: 'number' })
  static closeAll(anchor?: unknown): number {
    return uiStore.closeAll(anchor === undefined || anchor === null ? undefined : String(anchor));
  }

  @LuaBinding({ name: 'invalidate', description: 'Refresh bound values in open panels.', args: [{ name: 'panelId', type: 'string?' }], returnType: 'nil' })
  static invalidate(panelId?: unknown): void {
    uiStore.invalidate(panelId === undefined || panelId === null ? undefined : String(panelId));
  }

  @LuaBinding({ name: 'isOpen', description: 'Check whether a panel instance is open.', args: [{ name: 'panelId', type: 'string' }], returnType: 'boolean' })
  static isOpen(panelId: string): boolean {
    return typeof panelId === 'string' && uiStore.isOpen(panelId);
  }

  @LuaBinding({ name: 'anchors', description: 'List available viewport anchors.', returnType: 'string[]' })
  static anchors(): string[] {
    return [...uiStore.getAnchors()];
  }

  @LuaBinding({ name: 'documents', description: 'List available UI document IDs.', returnType: 'string[]' })
  static documents(): string[] {
    return uiStore.listDocuments();
  }

  override close(): void {
    for (const id of this.ownedPanelIds) uiStore.close(id);
    this.ownedPanelIds.clear();
  }
}

export default (ctx: BindingContext): GuiBindings => new GuiBindings(ctx);
