import type { LuaBindingDocs } from 'webluabridge';

export interface LuaCompletionEntry {
  label: string;
  type: 'function' | 'method' | 'namespace' | 'variable' | 'keyword';
  detail?: string;
  info?: string;
}

const LUA_GLOBALS: LuaCompletionEntry[] = [
  ...['OnReady', 'OnEnable', 'OnDisable', 'OnDestroy', 'OnUpdate', 'OnFixedUpdate'].map((label) => ({
    label,
    type: 'method' as const,
    detail: label.endsWith('Update') ? '(dt)' : '()',
  })),
  ...['Find', 'Create', 'Nearby', 'Terrain', 'Resource', 'Zone', 'Transition', 'Log'].map((name) => ({
    label: 'World.' + name,
    type: 'function' as const,
  })),
  ...[
    'Position',
    'SetPosition',
    'Parent',
    'Child',
    'Get',
    'Set',
    'Connect',
    'DeclareSignal',
    'HasSignal',
    'EmitSignal',
    'Destroy',
  ].map((name) => ({ label: 'self.entity:' + name, type: 'method' as const })),
  { label: 'self.props', type: 'variable', detail: 'Per-instance properties' },
  { label: 'print', type: 'function', detail: '(...args)', info: 'Write a message to the runtime log.' },
  { label: 'math', type: 'namespace', detail: 'Lua standard library' },
  { label: 'string', type: 'namespace', detail: 'Lua standard library' },
  { label: 'table', type: 'namespace', detail: 'Lua standard library' },
];

/** Convert WebLuaBridge binding metadata into CodeMirror completion entries. */
export function buildLuaCompletions(docs: LuaBindingDocs[] = []): LuaCompletionEntry[] {
  const items = [...LUA_GLOBALS];
  const seenLabels = new Set(items.map((item) => item.label));

  for (const group of docs) {
    const namespace = group.namespace ?? group.className;
    if (!seenLabels.has(namespace)) {
      seenLabels.add(namespace);
      items.push({ label: namespace, type: 'namespace', detail: 'Engine API' });
    }
    for (const method of group.methods) {
      const label = `${namespace}.${method.name}`;
      if (seenLabels.has(label)) continue;
      seenLabels.add(label);
      const args = (method.args ?? []).map((arg) => arg.name).join(', ');
      items.push({
        label,
        type: 'function',
        detail: `(${args})${method.returnType ? ` -> ${method.returnType}` : ''}`,
        info: method.description,
      });
    }
  }

  return items;
}
