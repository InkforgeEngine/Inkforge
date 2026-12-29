import { parse } from 'yaml';
import { isUiAnchor, type UiAnchorName } from './catalog';
import {
  FORBIDDEN_UI_KEYS,
  UI_ACTION_FIELD_TYPES,
  UI_BUDGETS,
  isSafeUiImageUrl,
  type UiActionContract,
  type UiActionFieldSpec,
  type UiActionFieldType,
  type UiDocumentMeta,
} from './contracts';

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
  'badge',
  'progress',
  'timer',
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
const TOP_LEVEL_KEYS = new Set([
  'format',
  'mode',
  'anchor',
  'dismissible',
  'passive',
  'title',
  'actions',
  'imports',
  'components',
  'panel',
]);
const PANEL_KEYS = new Set(['type', 'use', 'id', 'props', 'args', 'children', 'slots', 'state']);
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const RESOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*:[A-Za-z0-9._/-]+$/;
const ACTION_FIELD_TYPE_SET = new Set<string>(UI_ACTION_FIELD_TYPES);

export const UI_LIMITS = {
  MAX_NODES: UI_BUDGETS.MAX_MODAL_NODES,
  MAX_HUD_NODES: UI_BUDGETS.MAX_HUD_NODES,
  MAX_DEPTH: UI_BUDGETS.MAX_DEPTH,
  MAX_COMPONENTS: UI_BUDGETS.MAX_COMPONENTS,
  MAX_YAML_CHARS: UI_BUDGETS.MAX_YAML_CHARS,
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

export interface UiDocumentDependencies {
  readonly textures: readonly string[];
  readonly imports: readonly string[];
}

export interface UiDocument {
  source: string;
  root: UiPanelNode;
  meta: UiDocumentMeta;
  actions: Readonly<Record<string, UiActionContract>>;
  dependencies: UiDocumentDependencies;
  nodeCount: number;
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
  maxNodes?: number;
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
  meta: UiDocumentMeta;
  actions: Record<string, UiActionContract>;
  hasDeclaredActions: boolean;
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

function assertSafeKey(key: string, location: string): void {
  if (FORBIDDEN_UI_KEYS.has(key)) {
    throw new UiCompilerError(`${location}: forbidden key '${key}'.`);
  }
}

function assertNoForbiddenKeys(value: unknown, location: string): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoForbiddenKeys(value[i], `${location}[${i}]`);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      assertSafeKey(key, location);
      assertNoForbiddenKeys(value[key], `${location}/${key}`);
    }
  }
}

function parseMeta(parsed: Record<string, unknown>, source: string): UiDocumentMeta {
  let format: 1 = 1;
  if (parsed.format !== undefined && parsed.format !== null) {
    if (parsed.format !== 1) {
      throw new UiCompilerError(`${source}: 'format' must be 1.`);
    }
    format = 1;
  }
  let mode: 'hud' | 'modal' | undefined;
  if (parsed.mode !== undefined && parsed.mode !== null) {
    if (parsed.mode !== 'hud' && parsed.mode !== 'modal') {
      throw new UiCompilerError(`${source}: 'mode' must be 'hud' or 'modal'.`);
    }
    mode = parsed.mode;
  }
  let anchor: UiAnchorName | undefined;
  if (parsed.anchor !== undefined && parsed.anchor !== null) {
    if (typeof parsed.anchor !== 'string' || !isUiAnchor(parsed.anchor)) {
      throw new UiCompilerError(`${source}: invalid 'anchor' '${String(parsed.anchor)}'.`);
    }
    anchor = parsed.anchor;
  }
  let dismissible: boolean | undefined;
  if (parsed.dismissible !== undefined && parsed.dismissible !== null) {
    if (typeof parsed.dismissible !== 'boolean') {
      throw new UiCompilerError(`${source}: 'dismissible' must be a boolean.`);
    }
    dismissible = parsed.dismissible;
  }
  let passive: boolean | undefined;
  if (parsed.passive !== undefined && parsed.passive !== null) {
    if (typeof parsed.passive !== 'boolean') {
      throw new UiCompilerError(`${source}: 'passive' must be a boolean.`);
    }
    passive = parsed.passive;
  }
  let title: string | undefined;
  if (parsed.title !== undefined && parsed.title !== null) {
    if (typeof parsed.title !== 'string' || parsed.title.length > 128) {
      throw new UiCompilerError(`${source}: 'title' must be a string (max 128 chars).`);
    }
    title = parsed.title;
  }
  return {
    format,
    ...(mode !== undefined ? { mode } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
    ...(dismissible !== undefined ? { dismissible } : {}),
    ...(passive !== undefined ? { passive } : {}),
    ...(title !== undefined ? { title } : {}),
  };
}

function parseActionFieldSpec(raw: unknown, location: string): UiActionFieldSpec {
  if (typeof raw === 'string') {
    if (!ACTION_FIELD_TYPE_SET.has(raw)) {
      throw new UiCompilerError(`${location}: unknown action field type '${raw}'.`);
    }
    return { type: raw as UiActionFieldType };
  }
  if (!isPlainObject(raw)) {
    throw new UiCompilerError(`${location}: action field spec must be a type string or mapping.`);
  }
  const type = raw.type;
  if (typeof type !== 'string' || !ACTION_FIELD_TYPE_SET.has(type)) {
    throw new UiCompilerError(`${location}: 'type' must be one of ${UI_ACTION_FIELD_TYPES.join(', ')}.`);
  }
  const spec: {
    type: UiActionFieldType;
    required?: boolean;
    min?: number;
    max?: number;
    maxLength?: number;
    enum?: (string | number | boolean)[];
  } = { type: type as UiActionFieldType };
  if (raw.required !== undefined) {
    if (typeof raw.required !== 'boolean') {
      throw new UiCompilerError(`${location}: 'required' must be a boolean.`);
    }
    spec.required = raw.required;
  }
  if (raw.min !== undefined) {
    if (typeof raw.min !== 'number' || !Number.isFinite(raw.min)) {
      throw new UiCompilerError(`${location}: 'min' must be a finite number.`);
    }
    spec.min = raw.min;
  }
  if (raw.max !== undefined) {
    if (typeof raw.max !== 'number' || !Number.isFinite(raw.max)) {
      throw new UiCompilerError(`${location}: 'max' must be a finite number.`);
    }
    spec.max = raw.max;
  }
  if (raw.maxLength !== undefined) {
    if (typeof raw.maxLength !== 'number' || !Number.isInteger(raw.maxLength) || raw.maxLength < 0) {
      throw new UiCompilerError(`${location}: 'maxLength' must be a non-negative integer.`);
    }
    spec.maxLength = raw.maxLength;
  }
  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0 || raw.enum.length > 64) {
      throw new UiCompilerError(`${location}: 'enum' must be a non-empty array (max 64 values).`);
    }
    if (raw.enum.some((v) => !['string', 'number', 'boolean'].includes(typeof v))) {
      throw new UiCompilerError(`${location}: 'enum' values must be string, number, or boolean.`);
    }
    spec.enum = [...raw.enum] as (string | number | boolean)[];
  }
  return spec;
}

function parseActions(raw: unknown, source: string): Record<string, UiActionContract> {
  const result: Record<string, UiActionContract> = {};
  if (raw === undefined || raw === null) return result;
  if (!Array.isArray(raw)) {
    throw new UiCompilerError(`${source}: 'actions' must be a sequence.`);
  }
  if (raw.length > UI_BUDGETS.MAX_ACTIONS) {
    throw new UiCompilerError(`${source}: too many actions (max ${UI_BUDGETS.MAX_ACTIONS}).`);
  }
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `${source}/actions[${i}]`;
    if (!isPlainObject(entry)) {
      throw new UiCompilerError(`${loc}: action entry must be a mapping.`);
    }
    const id = optionalString(entry, 'id', loc);
    if (!id || !NAME_PATTERN.test(id)) {
      throw new UiCompilerError(`${loc}: action 'id' must match ${NAME_PATTERN.source}.`);
    }
    assertSafeKey(id, loc);
    if (Object.hasOwn(result, id)) {
      throw new UiCompilerError(`${loc}: duplicate action id '${id}'.`);
    }
    const payload: Record<string, UiActionFieldSpec> = {};
    if (entry.payload !== undefined && entry.payload !== null) {
      if (!isPlainObject(entry.payload)) {
        throw new UiCompilerError(`${loc}/payload: must be a mapping.`);
      }
      const fieldKeys = Object.keys(entry.payload);
      if (fieldKeys.length > UI_BUDGETS.MAX_ACTION_FIELDS) {
        throw new UiCompilerError(
          `${loc}/payload: too many fields (max ${UI_BUDGETS.MAX_ACTION_FIELDS}).`,
        );
      }
      for (const fieldKey of fieldKeys) {
        assertSafeKey(fieldKey, `${loc}/payload`);
        if (!NAME_PATTERN.test(fieldKey)) {
          throw new UiCompilerError(`${loc}/payload: invalid field name '${fieldKey}'.`);
        }
        payload[fieldKey] = parseActionFieldSpec(entry.payload[fieldKey], `${loc}/payload/${fieldKey}`);
      }
    }
    result[id] = { id, payload };
  }
  return result;
}

function collectNodeDependencies(
  node: RawPanel,
  textures: Set<string>,
  actions: Record<string, UiActionContract>,
  hasDeclaredActions: boolean,
): void {
  if (node.type === 'image') {
    const res = node.props.resource;
    if (typeof res === 'string' && RESOURCE_ID_PATTERN.test(res.trim())) {
      textures.add(res.trim());
    }
    const src = node.props.src;
    if (typeof src === 'string' && !isSafeUiImageUrl(src)) {
      throw new UiCompilerError(`${node.location}: unsafe image src '${src}'.`);
    }
  }
  // Scan component args for resource IDs / unsafe URLs when imports prevent full expansion.
  for (const argVal of Object.values(node.args)) {
    if (typeof argVal === 'string') {
      const trimmed = argVal.trim();
      if (RESOURCE_ID_PATTERN.test(trimmed)) textures.add(trimmed);
      if (/^(javascript:|vbscript:|data:text\/html)/i.test(trimmed)) {
        throw new UiCompilerError(`${node.location}: unsafe URL in component arg '${trimmed}'.`);
      }
    }
  }
  if (hasDeclaredActions && typeof node.props.action === 'string') {
    const actionId = node.props.action.trim();
    if (!Object.hasOwn(actions, actionId)) {
      throw new UiCompilerError(`${node.location}: undeclared action '${actionId}'.`);
    }
  }
  for (const child of node.children) {
    collectNodeDependencies(child, textures, actions, hasDeclaredActions);
  }
  for (const list of Object.values(node.slots)) {
    for (const item of list) {
      collectNodeDependencies(item, textures, actions, hasDeclaredActions);
    }
  }
}

function parseMap(value: unknown, location: string, allowReferences: boolean): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new UiCompilerError(`${location}: expected a mapping.`);
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    assertSafeKey(k, location);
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

  compileRoot(yamlText: string, source: string, maxNodesOverride?: number): UiDocument {
    this.stack.push(source);
    try {
      const parts = this.build(yamlText, source, true);
      const maxNodes =
        maxNodesOverride ??
        (parts.meta.mode === 'hud' ? UI_BUDGETS.MAX_HUD_NODES : UI_BUDGETS.MAX_MODAL_NODES);
      const expander = new Expander(parts.components, source, maxNodes);
      const root = expander.expandRoot(parts.panel!);
      const textures = new Set<string>();
      const imports = new Set<string>();
      for (const imp of Object.values(parts.importsMap)) {
        if (RESOURCE_ID_PATTERN.test(imp)) imports.add(imp);
      }
      collectCompiledDependencies(root, textures, parts.actions, parts.hasDeclaredActions);
      return {
        source,
        root,
        meta: parts.meta,
        actions: parts.actions,
        dependencies: {
          textures: [...textures].sort(),
          imports: [...imports].sort(),
        },
        nodeCount: expander.nodeCount,
      };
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
    assertNoForbiddenKeys(parsed, source);

    for (const key of Object.keys(parsed)) {
      if (!TOP_LEVEL_KEYS.has(key)) {
        throw new UiCompilerError(`${source}: unknown key '${key}'.`);
      }
    }

    const meta = parseMeta(parsed, source);
    const hasDeclaredActions = parsed.actions !== undefined && parsed.actions !== null;
    const actions = parseActions(parsed.actions, source);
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

    return { components, panel: root, source, importsMap, meta, actions, hasDeclaredActions };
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

  get nodeCount(): number {
    return this.nodes;
  }

  constructor(
    private readonly components: Record<string, RawPanel>,
    private readonly source: string,
    private readonly maxNodes: number,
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
    if (this.nodes > this.maxNodes) {
      throw new UiCompilerError(`${this.source}: UI exceeds ${this.maxNodes} nodes.`);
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

function collectCompiledDependencies(
  node: UiPanelNode,
  textures: Set<string>,
  actions: Record<string, UiActionContract>,
  hasDeclaredActions: boolean,
): void {
  if (node.type === 'image') {
    const res = node.props.resource;
    if (typeof res === 'string' && RESOURCE_ID_PATTERN.test(res.trim())) {
      textures.add(res.trim());
    }
    const src = node.props.src;
    if (typeof src === 'string' && !isSafeUiImageUrl(src)) {
      throw new UiCompilerError(`${node.path}: unsafe image src '${src}'.`);
    }
  }
  if (hasDeclaredActions && typeof node.props.action === 'string') {
    const actionId = node.props.action.trim();
    if (!Object.hasOwn(actions, actionId)) {
      throw new UiCompilerError(`${node.path}: undeclared action '${actionId}'.`);
    }
  }
  for (const child of node.children) {
    collectCompiledDependencies(child, textures, actions, hasDeclaredActions);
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
  return new Loader(resolver).compileRoot(yamlText, source, options.maxNodes);
}

/**
 * Statically validate a UI resource YAML document and extract its external `texture` and `ui`
 * import dependencies without requiring imported documents to be mounted yet.
 */
export function extractUiDocumentDependencies(
  yamlText: string,
  sourceId = '<ui>',
): {
  textures: string[];
  imports: string[];
  meta: UiDocumentMeta;
  actions: Record<string, UiActionContract>;
  hasPanel: boolean;
} {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    throw new UiCompilerError(`${sourceId}: UI YAML source must be a non-empty string.`);
  }
  if (yamlText.length > UI_LIMITS.MAX_YAML_CHARS) {
    throw new UiCompilerError(`${sourceId}: UI document exceeds ${UI_LIMITS.MAX_YAML_CHARS} characters.`);
  }
  let parsed: unknown;
  try {
    parsed = parse(yamlText);
  } catch (err) {
    throw new UiCompilerError(`${sourceId}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new UiCompilerError(`${sourceId}: the document root must be a mapping.`);
  }
  assertNoForbiddenKeys(parsed, sourceId);
  for (const key of Object.keys(parsed)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new UiCompilerError(`${sourceId}: unknown key '${key}'.`);
    }
  }
  const meta = parseMeta(parsed, sourceId);
  const hasDeclaredActions = parsed.actions !== undefined && parsed.actions !== null;
  const actions = parseActions(parsed.actions, sourceId);
  const imports = new Set<string>();
  if (parsed.imports !== undefined && parsed.imports !== null) {
    if (!isPlainObject(parsed.imports)) {
      throw new UiCompilerError(`${sourceId}: 'imports' must be a mapping of alias to path.`);
    }
    for (const [alias, rawPath] of Object.entries(parsed.imports)) {
      if (!NAME_PATTERN.test(alias)) {
        throw new UiCompilerError(`${sourceId}: import alias '${alias}' is not a valid name.`);
      }
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new UiCompilerError(`${sourceId}: import '${alias}' must be a resource ID or path.`);
      }
      const trimmed = rawPath.trim();
      if (RESOURCE_ID_PATTERN.test(trimmed)) imports.add(trimmed);
    }
  }
  const textures = new Set<string>();
  const parsedComponents: Record<string, RawPanel> = {};
  if (parsed.components !== undefined && parsed.components !== null) {
    if (!isPlainObject(parsed.components)) {
      throw new UiCompilerError(`${sourceId}: 'components' must be a mapping.`);
    }
    if (Object.keys(parsed.components).length > UI_LIMITS.MAX_COMPONENTS) {
      throw new UiCompilerError(`${sourceId}: too many components (max ${UI_LIMITS.MAX_COMPONENTS}).`);
    }
    for (const [name, rawComp] of Object.entries(parsed.components)) {
      if (!NAME_PATTERN.test(name)) {
        throw new UiCompilerError(`${sourceId}: component name '${name}' is not valid.`);
      }
      const comp = parsePanel(rawComp, `${sourceId}/components/${name}`, false);
      parsedComponents[name] = comp;
      collectNodeDependencies(comp, textures, actions, hasDeclaredActions);
    }
  }
  const hasPanel = parsed.panel !== undefined && parsed.panel !== null;
  if (hasPanel) {
    const root = parsePanel(parsed.panel, `${sourceId}/panel`, false);
    collectNodeDependencies(root, textures, actions, hasDeclaredActions);
    // When there are no external imports, run the full Expander to enforce component cycles,
    // missing params/slots, expanded node/depth budgets, and param-forwarded texture/URL checks.
    if (imports.size === 0) {
      const maxNodes =
        meta.mode === 'hud' ? UI_BUDGETS.MAX_HUD_NODES : UI_BUDGETS.MAX_MODAL_NODES;
      const expander = new Expander(parsedComponents, sourceId, maxNodes);
      const expanded = expander.expandRoot(root);
      collectCompiledDependencies(expanded, textures, actions, hasDeclaredActions);
    }
  }
  return {
    textures: [...textures].sort(),
    imports: [...imports].sort(),
    meta,
    actions,
    hasPanel,
  };
}

/** Check whether a YAML document declares a root `panel` (vs. a component-only library). */
export function hasRootPanel(yamlText: string): boolean {
  const parsed = parse(yamlText);
  return isPlainObject(parsed) && parsed.panel !== undefined && parsed.panel !== null;
}
