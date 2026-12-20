import { parse } from 'yaml';

export class UiCompilerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UiCompilerError';
  }
}

export const UI_PANEL_TYPES = [
  'window',
  'panel',
  'row',
  'column',
  'grid',
  'scroll',
  'spacer',
  'divider',
  'text',
  'image',
  'icon',
  'button',
  'input',
  'textarea',
  'code',
  'toggle',
  'slider',
  'select',
  'tabs',
  'tab',
  'section',
  'setting-row',
  'list-row',
  'footer',
] as const;

export type UiPanelType = typeof UI_PANEL_TYPES[number];

const KNOWN_PANEL_TYPES = new Set<string>(UI_PANEL_TYPES);
const TOP_LEVEL_KEYS = new Set(['imports', 'components', 'panel']);
const PANEL_KEYS = new Set(['type', 'use', 'id', 'props', 'args', 'children', 'slots', 'state']);
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export const UI_LIMITS = {
  MAX_NODES: 2048,
  MAX_DEPTH: 32,
  MAX_COMPONENTS: 128,
  MAX_YAML_CHARS: 512 * 1024,
  MAX_KEY_LENGTH: 96,
  MAX_ID_LENGTH: 64,
} as const;

export interface UiValue {
  readonly __uiValue: true;
  readonly kind: 'bind' | 'local';
  readonly key: string;
}

export function isUiValue(value: unknown): value is UiValue {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Partial<UiValue>).__uiValue === true &&
    ((value as Partial<UiValue>).kind === 'bind' || (value as Partial<UiValue>).kind === 'local') &&
    typeof (value as Partial<UiValue>).key === 'string'
  );
}

interface UiParamRef {
  readonly __uiParamRef: true;
  readonly key: string;
}

function isUiParamRef(value: unknown): value is UiParamRef {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Partial<UiParamRef>).__uiParamRef === true
  );
}

export interface UiPanelNode {
  type: UiPanelType;
  id?: string;
  path: string;
  scope: string;
  props: Record<string, unknown>;
  children: UiPanelNode[];
  state: Record<string, unknown>;
}

export interface UiDocument {
  source: string;
  root: UiPanelNode;
}

export interface ResolvedUiImport {
  source: string;
  yaml: string;
}

export type UiImportResolverFn = (
  alias: string,
  importPath: string,
  importerSource?: string,
) => string | ResolvedUiImport | undefined;

export type UiImportResolver =
  | Record<string, string | ResolvedUiImport>
  | UiImportResolverFn;

export interface CompileUiOptions {
  source?: string;
  imports?: UiImportResolver;
}

interface RawPanel {
  type?: UiPanelType;
  use?: string;
  id?: string;
  slot?: string;
  location: string;
  props: Record<string, unknown>;
  args: Record<string, unknown>;
  children: RawPanel[];
  slots: Record<string, RawPanel[]>;
  state: Record<string, unknown>;
}

interface SlotSource {
  panel: RawPanel;
  args: Record<string, unknown>;
  scope: string;
}

interface DocumentParts {
  components: Record<string, RawPanel>;
  panel?: RawPanel;
  source: string;
  importsMap: Record<string, string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(map: Record<string, unknown>, key: string, location: string): string | undefined {
  const value = map[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new UiCompilerError(`${location}: '${key}' must be a non-empty string.`);
  }
  return value.trim();
}

function parseValue(value: unknown, location: string, allowReferences: boolean): unknown {
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1) {
      const k = keys[0];
      if (k === 'param' || k === 'bind' || k === 'local') {
        if (!allowReferences) {
          throw new UiCompilerError(`${location}: references are not allowed here.`);
        }
        const rawKey = value[k];
        if (typeof rawKey !== 'string' || !rawKey.trim()) {
          throw new UiCompilerError(`${location}: '${k}' needs a non-empty string key.`);
        }
        const trimmed = rawKey.trim();
        if (trimmed.length > UI_LIMITS.MAX_KEY_LENGTH) {
          throw new UiCompilerError(`${location}: reference key is too long.`);
        }
        if (k === 'param') {
          return { __uiParamRef: true, key: trimmed } satisfies UiParamRef;
        }
        return { __uiValue: true, kind: k, key: trimmed } satisfies UiValue;
      }
    }
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = parseValue(v, `${location}/${k}`, allowReferences);
    }
    return result;
  }

  if (Array.isArray(value)) {
    return value.map((item, idx) => parseValue(item, `${location}[${idx}]`, allowReferences));
  }

  return value;
}

function parseMap(value: unknown, location: string, allowReferences: boolean): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new UiCompilerError(`${location}: expected a mapping.`);
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k.length > UI_LIMITS.MAX_KEY_LENGTH) {
      throw new UiCompilerError(`${location}: key '${k}' is too long.`);
    }
    result[k] = parseValue(v, `${location}/${k}`, allowReferences);
  }
  return result;
}

function parsePanel(value: unknown, location: string, allowSlot: boolean): RawPanel {
  if (!isPlainObject(value)) {
    throw new UiCompilerError(`${location}: a panel must be a mapping.`);
  }

  if (Object.hasOwn(value, 'slot')) {
    if (!allowSlot) {
      throw new UiCompilerError(`${location}: 'slot' is only valid inside a component definition.`);
    }
    const keys = Object.keys(value);
    const slot = value.slot;
    if (keys.length !== 1 || typeof slot !== 'string' || !NAME_PATTERN.test(slot)) {
      throw new UiCompilerError(`${location}: 'slot' must be a single valid slot name.`);
    }
    return {
      slot,
      location,
      props: {},
      args: {},
      children: [],
      slots: {},
      state: {},
    };
  }

  for (const key of Object.keys(value)) {
    if (!PANEL_KEYS.has(key)) {
      throw new UiCompilerError(`${location}: unknown panel key '${key}'.`);
    }
  }

  const typeStr = optionalString(value, 'type', location);
  const use = optionalString(value, 'use', location);
  if (!typeStr && !use) {
    throw new UiCompilerError(`${location}: a panel needs 'type' or 'use'.`);
  }
  if (typeStr && use) {
    throw new UiCompilerError(`${location}: a panel cannot have both 'type' and 'use'.`);
  }
  if (typeStr && !KNOWN_PANEL_TYPES.has(typeStr)) {
    throw new UiCompilerError(`${location}: unknown panel type '${typeStr}'.`);
  }
  if (use && !NAME_PATTERN.test(use)) {
    throw new UiCompilerError(`${location}: component name '${use}' is not valid.`);
  }

  const id = optionalString(value, 'id', location);
  if (id && id.length > UI_LIMITS.MAX_ID_LENGTH) {
    throw new UiCompilerError(`${location}: id exceeds ${UI_LIMITS.MAX_ID_LENGTH} characters.`);
  }

  const panel: RawPanel = {
    type: typeStr as UiPanelType | undefined,
    use,
    id,
    location,
    props: value.props !== undefined && value.props !== null
      ? parseMap(value.props, `${location}/props`, true)
      : {},
    args: {},
    children: [],
    slots: {},
    state: value.state !== undefined && value.state !== null
      ? parseMap(value.state, `${location}/state`, false)
      : {},
  };

  if (value.args !== undefined && value.args !== null) {
    if (!use) {
      throw new UiCompilerError(`${location}: 'args' is only valid with 'use'.`);
    }
    panel.args = parseMap(value.args, `${location}/args`, true);
  }

  if (value.children !== undefined && value.children !== null) {
    if (!Array.isArray(value.children)) {
      throw new UiCompilerError(`${location}: 'children' must be a sequence.`);
    }
    panel.children = value.children.map((child, idx) =>
      parsePanel(child, `${location}/children[${idx}]`, true),
    );
  }

  if (value.slots !== undefined && value.slots !== null) {
    if (!use) {
      throw new UiCompilerError(`${location}: 'slots' is only valid with 'use'.`);
    }
    if (!isPlainObject(value.slots)) {
      throw new UiCompilerError(`${location}: 'slots' must be a mapping.`);
    }
    for (const [slotName, slotItems] of Object.entries(value.slots)) {
      if (!NAME_PATTERN.test(slotName)) {
        throw new UiCompilerError(`${location}: slot name '${slotName}' is not valid.`);
      }
      if (!Array.isArray(slotItems)) {
        throw new UiCompilerError(`${location}: slot '${slotName}' must be a sequence.`);
      }
      panel.slots[slotName] = slotItems.map((item, idx) =>
        parsePanel(item, `${location}/slots/${slotName}[${idx}]`, false),
      );
    }
  }

  return panel;
}

function addComponent(
  target: Record<string, RawPanel>,
  name: string,
  panel: RawPanel,
  owner: string,
  kind: string,
): void {
  if (Object.hasOwn(target, name)) {
    throw new UiCompilerError(`${owner}: ${kind} '${name}' collides with another component.`);
  }
  if (Object.keys(target).length >= UI_LIMITS.MAX_COMPONENTS) {
    throw new UiCompilerError(`${owner}: too many components (max ${UI_LIMITS.MAX_COMPONENTS}).`);
  }
  target[name] = panel;
}

function resolveValue(value: unknown, args: Record<string, unknown>, location: string): unknown {
  if (isUiParamRef(value)) {
    if (!Object.hasOwn(args, value.key)) {
      throw new UiCompilerError(`${location}: component argument '${value.key}' was not supplied.`);
    }
    return args[value.key];
  }
  if (isUiValue(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => resolveValue(item, args, `${location}[${idx}]`));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveValue(v, args, `${location}/${k}`);
    }
    return out;
  }
  return value;
}

function resolveMap(
  source: Record<string, unknown>,
  args: Record<string, unknown>,
  location: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    out[k] = resolveValue(v, args, `${location}/${k}`);
  }
  return out;
}

class Loader {
  private readonly cache = new Map<string, DocumentParts>();
  private readonly stack: string[] = [];

  constructor(private readonly importResolver?: UiImportResolverFn) {}

  compileRoot(yamlText: string, source: string): UiDocument {
    this.stack.push(source);
    try {
      const parts = this.build(yamlText, source, true);
      const expander = new Expander(parts.components, source);
      const root = expander.expandRoot(parts.panel!);
      return { source, root };
    } finally {
      this.stack.pop();
    }
  }

  /** Compile a document that may omit `panel` (e.g. a shared component library). */
  parseParts(yamlText: string, source: string, requirePanel: boolean): DocumentParts {
    return this.build(yamlText, source, requirePanel);
  }

  private build(yamlText: string, source: string, requirePanel: boolean): DocumentParts {
    if (yamlText.length > UI_LIMITS.MAX_YAML_CHARS) {
      throw new UiCompilerError(`${source}: UI document exceeds ${UI_LIMITS.MAX_YAML_CHARS} characters.`);
    }
    let parsed: unknown;
    try {
      parsed = parse(yamlText);
    } catch (err) {
      throw new UiCompilerError(`${source}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }

    if (!isPlainObject(parsed)) {
      throw new UiCompilerError(`${source}: the document root must be a mapping.`);
    }

    for (const key of Object.keys(parsed)) {
      if (!TOP_LEVEL_KEYS.has(key)) {
        throw new UiCompilerError(`${source}: unknown key '${key}'.`);
      }
    }

    const components: Record<string, RawPanel> = {};
    const importsMap: Record<string, string> = {};

    if (parsed.imports !== undefined && parsed.imports !== null) {
      if (!isPlainObject(parsed.imports)) {
        throw new UiCompilerError(`${source}: 'imports' must be a mapping of alias to path.`);
      }
      for (const [alias, rawPath] of Object.entries(parsed.imports)) {
        if (!NAME_PATTERN.test(alias)) {
          throw new UiCompilerError(`${source}: import alias '${alias}' is not a valid name.`);
        }
        if (typeof rawPath !== 'string' || !rawPath.trim()) {
          throw new UiCompilerError(`${source}: import '${alias}' must be a file path.`);
        }
        importsMap[alias] = rawPath.trim();
        const imported = this.loadAlias(alias, rawPath.trim(), source);
        for (const [compName, compPanel] of Object.entries(imported.components)) {
          addComponent(components, compName, compPanel, source, `import '${alias}'`);
        }
        if (imported.panel) {
          addComponent(components, alias, imported.panel, source, 'imported panel');
        }
      }
    }

    if (parsed.components !== undefined && parsed.components !== null) {
      if (!isPlainObject(parsed.components)) {
        throw new UiCompilerError(`${source}: 'components' must be a mapping.`);
      }
      for (const [name, rawComp] of Object.entries(parsed.components)) {
        if (!NAME_PATTERN.test(name)) {
          throw new UiCompilerError(`${source}: component name '${name}' is not valid.`);
        }
        const panel = parsePanel(rawComp, `${source}/components/${name}`, false);
        addComponent(components, name, panel, source, 'component');
      }
    }

    let root: RawPanel | undefined;
    if (parsed.panel !== undefined && parsed.panel !== null) {
      root = parsePanel(parsed.panel, `${source}/panel`, false);
    } else if (requirePanel) {
      throw new UiCompilerError(`${source}: missing 'panel'.`);
    }

    return { components, panel: root, source, importsMap };
  }

  private loadAlias(alias: string, importPath: string, importer: string): DocumentParts {
    if (!this.importResolver) {
      throw new UiCompilerError(
        `${importer}: import '${alias}' (${importPath}) needs an import resolver; none was supplied.`,
      );
    }

    const resolved = this.importResolver(alias, importPath, importer);
    const text = typeof resolved === 'string' ? resolved : resolved?.yaml;
    const resolvedSource =
      typeof resolved === 'string'
        ? alias
        : (resolved?.source?.trim() || alias);

    if (typeof text !== 'string') {
      throw new UiCompilerError(`${importer}: import '${alias}' (${importPath}) was not supplied.`);
    }

    if (this.stack.includes(resolvedSource)) {
      throw new UiCompilerError(
        `Circular UI import: '${resolvedSource}' is already loading (${this.stack.join(' -> ')} -> ${resolvedSource}).`,
      );
    }

    const cached = this.cache.get(resolvedSource);
    if (cached) return cached;

    this.stack.push(resolvedSource);
    try {
      const parts = this.build(text, resolvedSource, false);
      this.cache.set(resolvedSource, parts);
      return parts;
    } finally {
      this.stack.pop();
    }
  }
}

class Expander {
  private readonly componentStack: string[] = [];
  private nodes = 0;

  constructor(
    private readonly components: Record<string, RawPanel>,
    private readonly source: string,
  ) {}

  expandRoot(root: RawPanel): UiPanelNode {
    const path = root.id ?? 'panel';
    return this.expand(root, path, '', {}, undefined, 0, false);
  }

  private expand(
    raw: RawPanel,
    path: string,
    scope: string,
    args: Record<string, unknown>,
    slots: Record<string, SlotSource[]> | undefined,
    depth: number,
    isComponentRoot: boolean,
  ): UiPanelNode {
    this.nodes += 1;
    if (this.nodes > UI_LIMITS.MAX_NODES) {
      throw new UiCompilerError(`${this.source}: UI exceeds ${UI_LIMITS.MAX_NODES} nodes.`);
    }
    if (depth > UI_LIMITS.MAX_DEPTH) {
      throw new UiCompilerError(`${raw.location}: UI nesting exceeds ${UI_LIMITS.MAX_DEPTH} levels.`);
    }
    if (raw.slot !== undefined) {
      throw new UiCompilerError(`${raw.location}: a slot marker cannot be a root or direct value.`);
    }

    if (raw.use) {
      const component = Object.hasOwn(this.components, raw.use) ? this.components[raw.use] : undefined;
      if (!component) {
        throw new UiCompilerError(`${raw.location}: unknown component '${raw.use}'.`);
      }
      if (this.componentStack.includes(raw.use)) {
        throw new UiCompilerError(
          `${raw.location}: component cycle: ${this.componentStack.join(' -> ')} -> ${raw.use}.`,
        );
      }

      const componentArgs = resolveMap(raw.args, args, raw.location);
      const slotSources = this.buildSlots(raw, args, scope);
      this.componentStack.push(raw.use);
      try {
        return this.expand(component, path, path, componentArgs, slotSources, depth + 1, true);
      } finally {
        this.componentStack.pop();
      }
    }

    const nodeScope = Object.keys(raw.state).length > 0 || isComponentRoot ? path : scope;
    const resolvedProps = resolveMap(raw.props, args, raw.location);
    const children = this.expandChildren(raw.children, path, nodeScope, args, slots, depth);
    return {
      type: raw.type!,
      ...(raw.id !== undefined ? { id: raw.id } : {}),
      path,
      scope: nodeScope,
      props: resolvedProps,
      children,
      state: { ...raw.state },
    };
  }

  private expandChildren(
    raws: RawPanel[],
    parentPath: string,
    scope: string,
    args: Record<string, unknown>,
    slots: Record<string, SlotSource[]> | undefined,
    depth: number,
  ): UiPanelNode[] {
    const result: UiPanelNode[] = [];
    for (let index = 0; index < raws.length; index++) {
      const raw = raws[index];
      if (raw.slot !== undefined) {
        const sources = slots?.[raw.slot];
        if (!sources) {
          throw new UiCompilerError(`${raw.location}: slot '${raw.slot}' was not supplied.`);
        }
        for (let slotIndex = 0; slotIndex < sources.length; slotIndex++) {
          const source = sources[slotIndex];
          const slotPath = `${parentPath}/${raw.slot}[${slotIndex}]`;
          result.push(
            this.expand(source.panel, slotPath, source.scope, source.args, undefined, depth + 1, false),
          );
        }
        continue;
      }

      const segment = raw.id ?? raw.type ?? raw.use ?? 'panel';
      result.push(
        this.expand(raw, `${parentPath}/${segment}[${index}]`, scope, args, slots, depth + 1, false),
      );
    }
    return result;
  }

  private buildSlots(
    use: RawPanel,
    args: Record<string, unknown>,
    scope: string,
  ): Record<string, SlotSource[]> {
    const slots: Record<string, SlotSource[]> = {};
    if (use.children.length > 0) {
      slots.children = use.children.map((panel) => ({ panel, args, scope }));
    }
    for (const [name, list] of Object.entries(use.slots)) {
      slots[name] = list.map((panel) => ({ panel, args, scope }));
    }
    return slots;
  }
}

/**
 * Compile a declarative YAML UI document into an expanded `UiDocument` tree.
 * Pure and framework-free so it can run in browser, desktop, and Node tests.
 */
export function compileUiDocument(yamlText: string, options: CompileUiOptions = {}): UiDocument {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    throw new UiCompilerError('UI YAML source must be a non-empty string.');
  }
  const source = options.source?.trim() || '<ui>';
  const importsOption = options.imports;
  const resolver =
    typeof importsOption === 'function'
      ? importsOption
      : importsOption
      ? (alias: string) => (Object.hasOwn(importsOption, alias) ? importsOption[alias] : undefined)
      : undefined;
  return new Loader(resolver).compileRoot(yamlText, source);
}

/** Check whether a YAML document declares a root `panel` (vs. a component-only library). */
export function hasRootPanel(yamlText: string): boolean {
  const parsed = parse(yamlText);
  return isPlainObject(parsed) && parsed.panel !== undefined && parsed.panel !== null;
}
