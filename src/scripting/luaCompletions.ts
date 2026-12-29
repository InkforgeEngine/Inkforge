import type { LuaBindingDocs } from 'webluabridge';

export interface LuaCompletionEntry {
  label: string;
  type: 'function' | 'method' | 'namespace' | 'variable' | 'keyword';
  detail?: string;
  info?: string;
}

const LUA_GLOBALS: LuaCompletionEntry[] = [
  ...[
    'OnInit',
    'OnWorldReady',
    'OnWorldUnloading',
    'OnPlayerJoined',
    'OnPlayerLeft',
    'OnReady',
    'OnEnable',
    'OnDisable',
    'OnDestroy',
    'OnUpdate',
    'OnFixedUpdate',
    'OnAiCandidates',
    'OnAiDecision',
    'OnSituationEntered',
    'OnNpcSpeak',
  ].map((label) => ({
    label,
    type: 'method' as const,
    detail: label.endsWith('Update') ? '(dt)' : '(...)',
  })),
  {
    label: 'ServerOnly',
    type: 'function',
    detail: '(fn)',
    info: 'Run fn on dedicated server and Playtest.',
  },
  {
    label: 'ClientOnly',
    type: 'function',
    detail: '(fn)',
    info: 'Run fn on remote client and Playtest.',
  },
  {
    label: 'require',
    type: 'function',
    detail: '(moduleName)',
    info: 'Load a bundled or zone Lua module.',
  },
  ...[
    'Find',
    'Create',
    'Nearby',
    'FindReachableNear',
    'Terrain',
    'Resource',
    'Zone',
    'Transition',
    'GetAllEntities',
    'GetEntity',
    'GetPlayers',
    'OnReady',
    'OnUnloading',
    'OnPlayerJoined',
    'OnPlayerLeft',
    'OnTick',
    'Log',
  ].map((name) => ({
    label: 'World.' + name,
    type: 'function' as const,
  })),
  ...[
    'Get',
    'Set',
    'Patch',
    'Delete',
    'Has',
    'ListActors',
    'ListSections',
    'Transfer',
    'OnChanged',
    'NormalizeActorId',
  ].map((name) => ({ label: 'PlayerData.' + name, type: 'function' as const })),
  { label: 'PlayerData.Realm', type: 'namespace', detail: 'Realm-scoped player persistence' },
  { label: 'PlayerData.World', type: 'namespace', detail: 'World-scoped persistence' },
  ...['Create', 'Get', 'GetById', 'Has', 'List'].map((name) => ({
    label: 'GameKeys.' + name,
    type: 'function' as const,
  })),
  ...[
    'Observe',
    'On',
    'Once',
    'Remove',
    'Is',
    'Has',
    'Changed',
    'Reset',
    'EvaluateNow',
    'Snapshot',
    'Clear',
    'Count',
    'Create',
  ].map((name) => ({ label: 'Conditions.' + name, type: 'function' as const })),
  ...[
    'EmitStimulus',
    'RegisterSituation',
    'RegisterDialoguePool',
    'GetSituations',
    'GetDialoguePools',
    'ClearDefinitions',
    'OnDialogueSpoken',
  ].map((name) => ({ label: 'AI.' + name, type: 'function' as const })),
  ...['Create', 'Get', 'Destroy', 'Count', 'TickAll'].map((name) => ({
    label: 'Sandbox.' + name,
    type: 'function' as const,
  })),
  ...['SetTimeout', 'SetInterval', 'OnTick', 'Cancel'].map((name) => ({
    label: 'Tasks.' + name,
    type: 'function' as const,
  })),
  ...[
    'IsServer',
    'IsClient',
    'IsDedicated',
    'IsStandalone',
    'GetLocalActorId',
    'Channel',
    'Expose',
    'Set',
    'Get',
  ].map((name) => ({ label: 'Net.' + name, type: 'function' as const })),
  ...[
    'GetId',
    'GetName',
    'Position',
    'SetPosition',
    'GetPitch',
    'SetPitch',
    'GetYaw',
    'SetYaw',
    'GetRoll',
    'SetRoll',
    'GetScale',
    'SetScale',
    'Parent',
    'Child',
    'Get',
    'Set',
    'GetTags',
    'HasTag',
    'AddTag',
    'RemoveTag',
    'GetAffordances',
    'SetAffordances',
    'EnableAi',
    'DisableAi',
    'HasAi',
    'GetTraits',
    'GetEmotion',
    'GetSocialId',
    'GetAiState',
    'SetHpRatio',
    'EmitStimulus',
    'NavigateTo',
    'NavigateToEntity',
    'StopNavigation',
    'GetNavigationState',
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
  { label: 'Json', type: 'namespace', detail: 'JSON encode/decode' },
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
