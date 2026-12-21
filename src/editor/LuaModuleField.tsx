import { useMemo } from 'react';
import { ExternalLink, FilePlus2 } from 'lucide-react';
import { isCallbackModule } from '../engine/gameplay/catalog';
import type { Session } from '../engine/session';
import { groupFromId, labelFromId, ResourcePicker, type PickerItem } from './ResourcePicker';

export type CallbackKind = 'items' | 'powers' | 'effects' | 'npcs';

const CALLBACKS: Record<CallbackKind, string[]> = {
  items: ['onUse', 'onAlternate'],
  powers: ['onActivate'],
  effects: ['onApply'],
  npcs: ['onInteract'],
};

function scaffoldTemplate(kind: CallbackKind, id: string): string {
  const header = `-- RPG callback module for ${kind}/${id}\nlocal Character = require("core.Character")\n\nreturn {\n`;
  if (kind === 'items') {
    return (
      header +
      `    -- Triggered by Use button\n` +
      `    onUse = function(actor, context)\n` +
      `        -- Return false to cancel use (item won't be consumed)\n` +
      `        return true\n` +
      `    end,\n\n` +
      `    -- Triggered by Right-click / Alternate\n` +
      `    onAlternate = function(actor, context)\n` +
      `        return true\n` +
      `    end,\n` +
      `}\n`
    );
  }
  if (kind === 'powers') {
    return (
      header +
      `    -- Triggered when actor activates this power\n` +
      `    onActivate = function(actor, context)\n` +
      `        -- Return false to cancel activation (no cooldown consumed)\n` +
      `        return true\n` +
      `    end,\n` +
      `}\n`
    );
  }
  if (kind === 'effects') {
    return (
      header +
      `    -- Triggered when this timed effect is applied\n` +
      `    onApply = function(actor, context)\n` +
      `        -- context = { id, duration }\n` +
      `        return true\n` +
      `    end,\n` +
      `}\n`
    );
  }
  return (
    header +
    `    -- Optional hook for custom ${id} behaviour\n` +
    `    onInteract = function(actor, context)\n` +
    `        return true\n` +
    `    end,\n` +
    `}\n`
  );
}

function detectCallbacks(source: string, names: string[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const name of names) {
    const re = new RegExp(`(?:\\b${name}\\s*=\\s*function\\b|\\bfunction\\s+\\w+[.:]${name}\\s*\\()`);
    out[name] = re.test(source);
  }
  return out;
}

export function LuaModuleField({
  s,
  kind,
  recordId,
  value,
  onChange,
  onOpenScript,
}: {
  s: Session;
  kind: CallbackKind;
  recordId: string;
  value?: string;
  onChange: (scriptKey?: string) => void;
  onOpenScript?: (key: string) => void;
}) {
  const moduleItems = useMemo<PickerItem[]>(
    () =>
      Object.keys(s.zone.scripts)
        .filter((key) => isCallbackModule(s.zone, key))
        .sort((a, b) => a.localeCompare(b))
        .map((key) => ({
          id: key,
          name: labelFromId(key),
          subtitle: key,
          group: groupFromId(key, 'root'),
          badge: s.zone.scripts[key]?.audience ?? 'server',
        })),
    [s.zone.scripts, s.zone.imports],
  );

  const expected = CALLBACKS[kind];
  const assignedScript = value ? s.zone.scripts[value] : undefined;
  const detected = assignedScript ? detectCallbacks(assignedScript.source, expected) : undefined;
  const canEditScripts = s.access.can('editor.scripts');

  function scaffold() {
    if (!canEditScripts) return;
    const base = `rpg/${kind}/${recordId}`;
    let path = `${base}.lua`;
    let n = 2;
    while (Object.hasOwn(s.zone.scripts, path)) {
      path = `${base}_${n++}.lua`;
    }
    const source = scaffoldTemplate(kind, recordId);
    s.change(
      'scripts',
      {
        ...s.zone.scripts,
        [path]: {
          source,
          defaults: {},
          kind: 'module',
          audience: 'server',
        },
      },
      'editor.scripts',
    );
    onChange(path);
    onOpenScript?.(path);
  }

  return (
    <div className="rpg-lua-inline">
      <div className="rpg-lua-head">
        <span className="obj-picker-label">Lua module</span>
        <div className="rpg-callback-pills" aria-label="Module callbacks">
          {expected.map((cb) => {
            const present = detected?.[cb] ?? false;
            return (
              <span
                key={cb}
                className={'rpg-cb-pill ' + (present ? 'ok' : value ? 'missing' : 'idle')}
                title={
                  present
                    ? `${cb} implemented in ${value}`
                    : value
                      ? `${cb} not found in ${value}`
                      : `Optional callback ${cb}(actor, context)`
                }
              >
                {cb} {present ? '✓' : '—'}
              </span>
            );
          })}
        </div>
      </div>
      <div className="rpg-lua-row">
        <div className="rpg-lua-picker">
          <ResourcePicker
            value={value}
            placeholder="None"
            items={moduleItems}
            title="Choose Lua module"
            emptyText="No server/shared module scripts yet. Click New module to scaffold one."
            onChange={onChange}
          />
        </div>
        {value && assignedScript && onOpenScript && (
          <button
            type="button"
            title={'Open ' + value + ' in Lua editor'}
            onClick={() => onOpenScript(value)}
          >
            <ExternalLink size={14} />
            Open
          </button>
        )}
        <button
          type="button"
          disabled={!canEditScripts}
          title="Create a server Lua module with callback stubs and open it"
          onClick={scaffold}
        >
          <FilePlus2 size={14} />
          New module
        </button>
      </div>
    </div>
  );
}
