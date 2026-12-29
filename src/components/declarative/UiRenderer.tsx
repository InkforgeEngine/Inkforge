import React, { createContext, useContext, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Coins,
  Flame,
  Info,
  ScrollText,
  Settings,
  Shield,
  Sparkles,
  Star,
  Sword,
  X,
} from 'lucide-react';
import type { UiPanelNode } from '../../ui/declarative/compiler';
import { isSafeUiImageUrl, isPlainRecord } from '../../ui/declarative/contracts';
import { uiStore, type UiPanelInstance, type UiStore } from '../../ui/declarative/store';
import { LuaCodeEditor } from './LuaCodeEditor';

export const UiStoreContext = createContext<UiStore>(uiStore);

function useUiStore(): UiStore {
  return useContext(UiStoreContext);
}

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  settings: Settings,
  check: Check,
  x: X,
  close: X,
  info: Info,
  alert: AlertTriangle,
  warning: AlertTriangle,
  sparkles: Sparkles,
  shield: Shield,
  sword: Sword,
  flame: Flame,
  coins: Coins,
  scroll: ScrollText,
  book: BookOpen,
  star: Star,
  dot: CircleDot,
};

export function renderUiIcon(name: unknown, className = 'w-4 h-4') {
  if (typeof name !== 'string' || !name) return null;
  const IconComp = ICON_MAP[name.toLowerCase()];
  if (!IconComp) return null;
  return <IconComp className={className} />;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown, fallback = ''): string {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function sizeStyle(props: Record<string, unknown>): React.CSSProperties {
  const style: React.CSSProperties = {};
  const w = asNumber(props.width);
  const h = asNumber(props.height);
  const pad = asNumber(props.padding);
  const gap = asNumber(props.gap);
  if (w !== undefined) style.width = `${w}px`;
  if (h !== undefined) style.height = `${h}px`;
  if (pad !== undefined) style.padding = `${pad}px`;
  if (gap !== undefined) style.gap = `${gap}px`;
  if (props.grow === true) style.flexGrow = 1;
  else if (typeof props.grow === 'number') style.flexGrow = props.grow;
  return style;
}

function alignClass(align: unknown): string {
  switch (align) {
    case 'center':
      return 'items-center';
    case 'end':
    case 'right':
      return 'items-end';
    case 'stretch':
      return 'items-stretch';
    default:
      return 'items-start';
  }
}

interface NodeProps {
  instance: UiPanelInstance;
  node: UiPanelNode;
}

function DeclarativeInput({ instance, node }: NodeProps) {
  const store = useUiStore();
  const resolved = asString(store.resolveProp(instance, node, 'value'), '');
  const placeholder = asString(store.resolveProp(instance, node, 'placeholder'), '');
  const disabled = asBoolean(store.resolveProp(instance, node, 'disabled'), false);
  const [draft, setDraft] = useState(resolved);

  useEffect(() => {
    if (!store.isFocused(instance, node.path)) {
      setDraft(resolved);
    }
  }, [instance, node.path, resolved]);

  const commit = (val: string) => {
    store.setProp(instance, node, 'value', val);
    store.emitEvent(instance, node.path, 'change', val);
  };

  return (
    <input
      type="text"
      value={store.isFocused(instance, node.path) ? draft : resolved}
      placeholder={placeholder}
      disabled={disabled}
      onFocus={() => {
        setDraft(resolved);
        store.setFocused(instance, node.path, true);
      }}
      onChange={(e) => {
        setDraft(e.target.value);
      }}
      onBlur={() => {
        store.setFocused(instance, node.path, false);
        commit(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit(draft);
          store.emitEvent(instance, node.path, 'submit', draft);
        }
      }}
      className="w-full min-w-[140px] bg-[#0e131e] border border-white/[0.12] focus:border-[#e8a838] rounded px-2.5 py-1.5 text-xs text-[#eef1f6] placeholder:text-[#68748a] outline-none disabled:opacity-50"
    />
  );
}

function DeclarativeTextArea({ instance, node, isCode }: NodeProps & { isCode: boolean }) {
  const store = useUiStore();
  const resolved = asString(store.resolveProp(instance, node, 'value'), '');
  const placeholder = asString(store.resolveProp(instance, node, 'placeholder'), '');
  const disabled = asBoolean(store.resolveProp(instance, node, 'disabled'), false);
  const readOnly = asBoolean(store.resolveProp(instance, node, 'readOnly'), false);
  const rows = Math.max(2, Math.min(30, asNumber(store.resolveProp(instance, node, 'rows')) ?? (isCode ? 10 : 4)));
  const language = store.resolveProp<string>(instance, node, 'language');
  const [draft, setDraft] = useState(resolved);

  useEffect(() => {
    if (!store.isFocused(instance, node.path)) {
      setDraft(resolved);
    }
  }, [instance, node.path, resolved]);

  const commit = (val: string) => {
    store.setProp(instance, node, 'value', val);
    store.emitEvent(instance, node.path, 'change', val);
  };

  return (
    <div className="w-full flex flex-col gap-1">
      {isCode && language ? (
        <div className="flex items-center justify-between px-2 py-0.5 rounded-t bg-[#121725] border border-b-0 border-white/[0.1] text-[10px] font-mono uppercase tracking-wider text-[#8e99ae]">
          <span>{String(language)}</span>
        </div>
      ) : null}
      <textarea
        rows={rows}
        value={store.isFocused(instance, node.path) ? draft : resolved}
        placeholder={placeholder}
        disabled={disabled}
        readOnly={readOnly}
        spellCheck={!isCode}
        style={sizeStyle(node.props)}
        onFocus={() => {
          setDraft(resolved);
          store.setFocused(instance, node.path, true);
        }}
        onChange={(e) => {
          setDraft(e.target.value);
        }}
        onBlur={() => {
          store.setFocused(instance, node.path, false);
          commit(draft);
        }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            commit(draft);
            store.emitEvent(instance, node.path, 'submit', draft);
            return;
          }
          if (isCode && e.key === 'Tab' && !readOnly && !disabled) {
            e.preventDefault();
            const target = e.currentTarget;
            const start = target.selectionStart ?? draft.length;
            const end = target.selectionEnd ?? draft.length;
            const nextVal = `${draft.slice(0, start)}  ${draft.slice(end)}`;
            setDraft(nextVal);
            requestAnimationFrame(() => {
              target.selectionStart = start + 2;
              target.selectionEnd = start + 2;
            });
          }
        }}
        className={`w-full min-w-[180px] bg-[#0e131e] border border-white/[0.12] focus:border-[#e8a838] ${
          isCode && language ? 'rounded-b' : 'rounded'
        } px-2.5 py-2 text-xs text-[#eef1f6] placeholder:text-[#68748a] outline-none disabled:opacity-50 resize-y ${
          isCode ? 'font-mono leading-relaxed' : ''
        }`}
      />
    </div>
  );
}

function DeclarativeCodeEditor({ instance, node }: NodeProps) {
  const store = useUiStore();
  const resolved = asString(store.resolveProp(instance, node, 'value'), '');
  const disabled = asBoolean(store.resolveProp(instance, node, 'disabled'), false);
  const readOnly = asBoolean(store.resolveProp(instance, node, 'readOnly'), false);
  const rawLang = store.resolveProp<string>(instance, node, 'language');
  const language = rawLang === undefined || rawLang === null ? 'lua' : String(rawLang).toLowerCase();
  const rows = Math.max(4, Math.min(30, asNumber(store.resolveProp(instance, node, 'rows')) ?? 12));
  const explicitHeight = asNumber(store.resolveProp(instance, node, 'height')) ?? rows * 20;

  if (language !== 'lua') {
    return <DeclarativeTextArea instance={instance} node={node} isCode={true} />;
  }

  return (
    <div className="w-full flex flex-col gap-1">
      <div className="flex items-center justify-between px-2.5 py-1 rounded-t bg-[#121725] border border-b-0 border-white/[0.1] text-[10px] font-mono uppercase tracking-wider text-[#8e99ae]">
        <span>Lua · Engine API</span>
        <span className="text-[#68748a]">Ctrl+Space IntelliSense · Ctrl+Enter Run</span>
      </div>
      <LuaCodeEditor
        value={resolved}
        readOnly={readOnly}
        disabled={disabled}
        height={explicitHeight}
        onFocusChange={(focused) => store.setFocused(instance, node.path, focused)}
        onChange={(nextVal) => {
          store.setProp(instance, node, 'value', nextVal);
          store.emitEvent(instance, node.path, 'change', nextVal);
        }}
        onSubmit={(nextVal) => {
          store.setProp(instance, node, 'value', nextVal);
          store.emitEvent(instance, node.path, 'submit', nextVal);
        }}
      />
    </div>
  );
}

function DeclarativeWindow({ instance, node }: NodeProps) {
  const store = useUiStore();
  const title = asString(store.resolveProp(instance, node, 'title'), 'Panel');
  const subtitle = store.resolveProp<string>(instance, node, 'subtitle');
  const icon = store.resolveProp(instance, node, 'icon');
  const collapsible = asBoolean(store.resolveProp(instance, node, 'collapsible'), false);
  const closableProp = store.resolveProp(instance, node, 'closable');
  const closable =
    instance.authoritative && !instance.dismissible
      ? false
      : asBoolean(closableProp, instance.dismissible);
  const [collapsed, setCollapsed] = useState(false);

  const width = asNumber(store.resolveProp(instance, node, 'width'));
  const height = asNumber(store.resolveProp(instance, node, 'height'));
  const style: React.CSSProperties = {};
  if (width !== undefined) {
    style.width = `${width}px`;
    style.maxWidth = '92vw';
  }
  if (height !== undefined && !collapsed) {
    style.height = `${height}px`;
    style.maxHeight = '85vh';
  }

  return (
    <section
      style={style}
      className="bg-[#141926]/95 border border-white/[0.1] rounded-lg shadow-2xl flex flex-col overflow-hidden text-[#eef1f6]"
    >
      <header className="px-4 py-2.5 border-b border-white/[0.08] bg-[#101521] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          {icon ? <span className="text-[#f3b649] shrink-0">{renderUiIcon(icon, 'w-4 h-4')}</span> : null}
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-[#eef1f6] truncate">{title}</h2>
            {subtitle ? <p className="text-[11px] text-[#8e99ae] truncate">{String(subtitle)}</p> : null}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {collapsible && (
            <button
              type="button"
              onClick={() => setCollapsed((c) => !c)}
              className="p-1 rounded text-[#8e99ae] hover:text-white hover:bg-white/[0.06]"
              aria-label={collapsed ? 'Expand panel' : 'Collapse panel'}
            >
              {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          )}
          {closable && (
            <button
              type="button"
              onClick={() => store.emitEvent(instance, node.path, 'close')}
              className="p-1 rounded text-[#8e99ae] hover:text-white hover:bg-white/[0.06]"
              aria-label="Close panel"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>
      {!collapsed && (
        <div className="p-4 flex-1 overflow-y-auto flex flex-col gap-3">
          {node.children.map((child) => (
            <UiPanelNodeView key={child.path} instance={instance} node={child} />
          ))}
        </div>
      )}
    </section>
  );
}

function DeclarativeTabs({ instance, node }: NodeProps) {
  const store = useUiStore();
  const [fallbackActive, setFallbackActive] = useState(0);
  const resolvedActive = store.resolveProp(instance, node, 'active');
  const tabs = node.children.filter((c) => c.type === 'tab');

  let activeIdx = fallbackActive;
  if (typeof resolvedActive === 'number' && Number.isInteger(resolvedActive)) {
    activeIdx = resolvedActive;
  } else if (typeof resolvedActive === 'string') {
    const byId = tabs.findIndex(
      (t) => t.id === resolvedActive || store.resolveProp(instance, t, 'id') === resolvedActive,
    );
    if (byId >= 0) activeIdx = byId;
  }
  activeIdx = Math.max(0, Math.min(tabs.length - 1, activeIdx));

  const selectTab = (idx: number, tabNode: UiPanelNode) => {
    const tabId = tabNode.id ?? store.resolveProp(instance, tabNode, 'id');
    const nextVal = typeof resolvedActive === 'string' && tabId ? String(tabId) : idx;
    if (!store.setProp(instance, node, 'active', nextVal)) {
      setFallbackActive(idx);
    }
    store.emitEvent(instance, node.path, 'tab', nextVal);
  };

  const activeTab = tabs[activeIdx];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-1 border-b border-white/[0.08] pb-1.5 overflow-x-auto">
        {tabs.map((tab, idx) => {
          const label = asString(store.resolveProp(instance, tab, 'label'), `Tab ${idx + 1}`);
          const active = idx === activeIdx;
          return (
            <button
              key={tab.path}
              type="button"
              onClick={() => selectTab(idx, tab)}
              className={`px-3 py-1.5 rounded text-xs font-medium transition-colors ${
                active
                  ? 'bg-[#222a3d] text-[#f3b649] border border-[#e8a838]/40'
                  : 'text-[#8e99ae] hover:text-white hover:bg-white/[0.05]'
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>
      {activeTab && (
        <div className="flex flex-col gap-3">
          {activeTab.children.map((child) => (
            <UiPanelNodeView key={child.path} instance={instance} node={child} />
          ))}
        </div>
      )}
    </div>
  );
}

function formatTimerSeconds(remainingSec: number, precision: 'seconds' | 'tenths'): string {
  const clamped = Math.max(0, remainingSec);
  if (precision === 'tenths' && clamped < 10) {
    return `${clamped.toFixed(1)}s`;
  }
  const total = Math.ceil(clamped);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`;
}

function DeclarativeTimer({ instance, node }: NodeProps) {
  const store = useUiStore();
  const endsAtMs = asNumber(store.resolveProp(instance, node, 'endsAtMs'));
  const remainingProp = asNumber(store.resolveProp(instance, node, 'remainingSec'));
  const label = store.resolveProp<string>(instance, node, 'label');
  const warnAtSec = asNumber(store.resolveProp(instance, node, 'warnAtSec'));
  const precision = asString(store.resolveProp(instance, node, 'precision'), 'seconds') === 'tenths'
    ? 'tenths'
    : 'seconds';
  const [, setTick] = useState(0);

  useEffect(() => {
    if (endsAtMs === undefined) return;
    const intervalMs = precision === 'tenths' ? 100 : 250;
    const timer = window.setInterval(() => setTick((t) => t + 1), intervalMs);
    return () => window.clearInterval(timer);
  }, [endsAtMs, precision]);

  const remaining =
    endsAtMs !== undefined
      ? Math.max(0, (endsAtMs - store.getServerNowMs()) / 1000)
      : Math.max(0, remainingProp ?? 0);
  const warning = warnAtSec !== undefined && remaining <= warnAtSec && remaining > 0;

  return (
    <div
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-mono tabular-nums ${
        warning
          ? 'bg-rose-950/70 border-rose-400/60 text-rose-200'
          : 'bg-[#0e1522]/85 border-white/[0.12] text-[#eef1f6]'
      }`}
    >
      {label ? <span className="font-sans text-[11px] text-[#9fb0c3]">{String(label)}</span> : null}
      <strong className={warning ? 'text-rose-200' : 'text-[#ffc676]'}>
        {formatTimerSeconds(remaining, precision)}
      </strong>
    </div>
  );
}

export function UiPanelNodeView({ instance, node }: NodeProps) {
  const store = useUiStore();
  const visible = store.resolveProp(instance, node, 'visible');
  if (visible === false) return null;

  const props = node.props;

  switch (node.type) {
    case 'window':
      return <DeclarativeWindow instance={instance} node={node} />;

    case 'panel':
      return (
        <div
          style={sizeStyle(props)}
          className="bg-[#141926]/95 border border-white/[0.09] rounded-lg p-3 flex flex-col gap-2.5 text-[#eef1f6]"
        >
          {node.children.map((child) => (
            <UiPanelNodeView key={child.path} instance={instance} node={child} />
          ))}
        </div>
      );

    case 'row':
      return (
        <div
          style={sizeStyle(props)}
          className={`flex flex-row gap-2.5 ${alignClass(store.resolveProp(instance, node, 'align'))}`}
        >
          {node.children.map((child) => (
            <UiPanelNodeView key={child.path} instance={instance} node={child} />
          ))}
        </div>
      );

    case 'column':
    case 'tab':
      return (
        <div
          style={sizeStyle(props)}
          className={`flex flex-col gap-2.5 ${alignClass(store.resolveProp(instance, node, 'align'))}`}
        >
          {node.children.map((child) => (
            <UiPanelNodeView key={child.path} instance={instance} node={child} />
          ))}
        </div>
      );

    case 'grid': {
      const cols = Math.max(1, asNumber(store.resolveProp(instance, node, 'columns')) ?? 2);
      return (
        <div
          style={{
            ...sizeStyle(props),
            gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          }}
          className="grid gap-2.5"
        >
          {node.children.map((child) => (
            <UiPanelNodeView key={child.path} instance={instance} node={child} />
          ))}
        </div>
      );
    }

    case 'scroll':
      return (
        <div style={sizeStyle(props)} className="overflow-y-auto pr-1 flex flex-col gap-2">
          {node.children.map((child) => (
            <UiPanelNodeView key={child.path} instance={instance} node={child} />
          ))}
        </div>
      );

    case 'spacer': {
      const size = asNumber(store.resolveProp(instance, node, 'size'));
      return <div className="flex-1" style={size !== undefined ? { minHeight: size, minWidth: size } : undefined} />;
    }

    case 'divider':
      return <hr className="border-t border-white/[0.08] my-1" />;

    case 'text': {
      const text = asString(store.resolveProp(instance, node, 'text'), '');
      const size = asString(store.resolveProp(instance, node, 'size'), 'md');
      const tone = asString(store.resolveProp(instance, node, 'tone'), 'normal');
      const bold = asBoolean(store.resolveProp(instance, node, 'bold'), false);
      const sizeCls =
        size === 'title'
          ? 'text-base font-semibold'
          : size === 'section'
          ? 'text-sm font-semibold'
          : size === 'lg'
          ? 'text-sm'
          : size === 'sm'
          ? 'text-[11px]'
          : 'text-xs';
      const toneCls =
        tone === 'muted'
          ? 'text-[#8e99ae]'
          : tone === 'accent' || tone === 'gold'
          ? 'text-[#f3b649]'
          : tone === 'success'
          ? 'text-emerald-400'
          : tone === 'warning'
          ? 'text-amber-300'
          : tone === 'danger'
          ? 'text-rose-400'
          : 'text-[#eef1f6]';
      return <p className={`${sizeCls} ${toneCls} ${bold ? 'font-semibold' : ''}`}>{text}</p>;
    }

    case 'image': {
      const resource = asString(store.resolveProp(instance, node, 'resource'), '');
      const rawSrc = resource ? store.resolveResourceUrl(resource) ?? '' : asString(store.resolveProp(instance, node, 'src'), '');
      const safeSrc = rawSrc && isSafeUiImageUrl(rawSrc) ? rawSrc : '';
      const alt = asString(store.resolveProp(instance, node, 'alt'), '');
      return safeSrc ? (
        <img src={safeSrc} alt={alt} style={sizeStyle(props)} className="rounded object-contain" />
      ) : null;
    }

    case 'icon': {
      const name = store.resolveProp(instance, node, 'name') ?? store.resolveProp(instance, node, 'icon');
      return <span className="inline-flex items-center text-[#f3b649]">{renderUiIcon(name, 'w-4 h-4')}</span>;
    }

    case 'badge': {
      const text = asString(store.resolveProp(instance, node, 'text'), '');
      const icon = store.resolveProp(instance, node, 'icon');
      const variant = asString(store.resolveProp(instance, node, 'variant'), 'neutral');
      const variantCls =
        variant === 'gold' || variant === 'accent'
          ? 'bg-[#ffc676]/15 border-[#ffc676]/45 text-[#ffd592]'
          : variant === 'danger'
          ? 'bg-rose-500/20 border-rose-400/50 text-rose-200'
          : variant === 'success'
          ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200'
          : 'bg-white/[0.08] border-white/[0.15] text-[#e5ebf2]';
      return (
        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium ${variantCls}`}>
          {icon ? renderUiIcon(icon, 'w-3 h-3') : null}
          <span>{text}</span>
        </span>
      );
    }

    case 'progress': {
      const label = store.resolveProp<string>(instance, node, 'label');
      const value = asNumber(store.resolveProp(instance, node, 'value')) ?? 0;
      const max = Math.max(0.0001, asNumber(store.resolveProp(instance, node, 'max')) ?? 100);
      const warnAt = asNumber(store.resolveProp(instance, node, 'warnAt'));
      const variant = asString(store.resolveProp(instance, node, 'variant'), 'accent');
      const pct = Math.max(0, Math.min(100, (value / max) * 100));
      const isWarning = warnAt !== undefined && value >= warnAt;
      const barCls = isWarning || variant === 'danger'
        ? 'bg-rose-500'
        : variant === 'success'
        ? 'bg-emerald-400'
        : 'bg-[#ffc676]';
      return (
        <div className="flex flex-col gap-1 w-full min-w-[140px]">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-[#c5d0dc]">{label ? String(label) : ''}</span>
            <span className="font-mono tabular-nums text-[#eef1f6]">
              {Math.round(value * 100) / 100} / {Math.round(max * 100) / 100}
            </span>
          </div>
          <div className="h-2.5 w-full rounded-full bg-white/[0.08] border border-white/[0.08] overflow-hidden">
            <div
              className={`h-full rounded-full transition-[width] duration-150 ${barCls}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      );
    }

    case 'timer':
      return <DeclarativeTimer instance={instance} node={node} />;

    case 'button': {
      const label = asString(store.resolveProp(instance, node, 'label'), 'Button');
      const variant = asString(store.resolveProp(instance, node, 'variant'), 'secondary');
      const disabled = asBoolean(store.resolveProp(instance, node, 'disabled'), false);
      const onPress = asString(store.resolveProp(instance, node, 'onPress'), 'press');
      const action = store.resolveProp<string>(instance, node, 'action');
      const rawPayload = store.resolveProp(instance, node, 'payload');
      const payload = isPlainRecord(rawPayload) ? rawPayload : undefined;
      const variantCls =
        variant === 'primary'
          ? 'bg-[#e8a838] hover:bg-[#f3b649] text-[#111723] font-semibold'
          : variant === 'danger'
          ? 'bg-rose-600/80 hover:bg-rose-500 text-white font-medium'
          : variant === 'ghost'
          ? 'bg-transparent hover:bg-white/[0.06] text-[#b8c2d4]'
          : 'bg-[#222a3d] hover:bg-[#2c364f] text-[#eef1f6] border border-white/[0.08]';
      return (
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            if (typeof action === 'string' && action.trim()) {
              store.emitAction(instance, action.trim(), payload);
            }
            store.emitEvent(instance, node.path, onPress, payload);
          }}
          className={`px-3 py-1.5 rounded text-xs transition-colors disabled:opacity-50 ${variantCls}`}
        >
          {label}
        </button>
      );
    }

    case 'input':
      return <DeclarativeInput instance={instance} node={node} />;

    case 'textarea':
      return <DeclarativeTextArea instance={instance} node={node} isCode={false} />;

    case 'code':
      return <DeclarativeCodeEditor instance={instance} node={node} />;

    case 'toggle': {
      const checked = asBoolean(store.resolveProp(instance, node, 'value'), false);
      const label = store.resolveProp<string>(instance, node, 'label');
      const disabled = asBoolean(store.resolveProp(instance, node, 'disabled'), false);
      return (
        <label className="inline-flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.checked;
              store.setProp(instance, node, 'value', next);
              store.emitEvent(instance, node.path, 'change', next);
            }}
            className="w-4 h-4 accent-[#e8a838] rounded"
          />
          {label ? <span className="text-xs text-[#eef1f6]">{String(label)}</span> : null}
        </label>
      );
    }

    case 'slider': {
      const value = asNumber(store.resolveProp(instance, node, 'value')) ?? 0;
      const min = asNumber(store.resolveProp(instance, node, 'min')) ?? 0;
      const max = asNumber(store.resolveProp(instance, node, 'max')) ?? 100;
      const whole = asBoolean(store.resolveProp(instance, node, 'whole'), false);
      const step = asNumber(store.resolveProp(instance, node, 'step')) ?? (whole ? 1 : (max - min) / 100 || 0.1);
      return (
        <div className="flex items-center gap-2.5 min-w-[160px]">
          <input
            type="range"
            min={min}
            max={max}
            step={step}
            value={value}
            onChange={(e) => {
              const rawNum = Number(e.target.value);
              const next = whole ? Math.round(rawNum) : Number(rawNum.toFixed(3));
              store.setProp(instance, node, 'value', next);
              store.emitEvent(instance, node.path, 'change', next);
            }}
            className="flex-1 accent-[#e8a838]"
          />
          <span className="font-mono-num text-[11px] text-[#b8c2d4] w-10 text-right">{value}</span>
        </div>
      );
    }

    case 'select': {
      const value = asString(store.resolveProp(instance, node, 'value'), '');
      const rawOptions = store.resolveProp(instance, node, 'options');
      const options = Array.isArray(rawOptions) ? rawOptions.map((o) => String(o)) : [];
      return (
        <select
          value={value}
          onChange={(e) => {
            const next = e.target.value;
            store.setProp(instance, node, 'value', next);
            store.emitEvent(instance, node.path, 'change', next);
          }}
          className="bg-[#0e131e] border border-white/[0.12] focus:border-[#e8a838] rounded px-2.5 py-1.5 text-xs text-[#eef1f6] outline-none"
        >
          {options.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      );
    }

    case 'tabs':
      return <DeclarativeTabs instance={instance} node={node} />;

    case 'section': {
      const title = store.resolveProp<string>(instance, node, 'title');
      const description = store.resolveProp<string>(instance, node, 'description');
      return (
        <div className="bg-[#101521]/80 border border-white/[0.07] rounded-md p-3 flex flex-col gap-2">
          {(title || description) && (
            <div className="border-b border-white/[0.06] pb-2">
              {title ? <h3 className="text-xs font-semibold text-[#eef1f6]">{String(title)}</h3> : null}
              {description ? <p className="text-[11px] text-[#8e99ae] mt-0.5">{String(description)}</p> : null}
            </div>
          )}
          <div className="flex flex-col gap-2">
            {node.children.map((child) => (
              <UiPanelNodeView key={child.path} instance={instance} node={child} />
            ))}
          </div>
        </div>
      );
    }

    case 'setting-row': {
      const label = asString(store.resolveProp(instance, node, 'label'), '');
      const hint = store.resolveProp<string>(instance, node, 'hint');
      return (
        <div className="flex items-center justify-between gap-4 py-1">
          <div className="min-w-0">
            <div className="text-xs font-medium text-[#eef1f6]">{label}</div>
            {hint ? <div className="text-[11px] text-[#8e99ae]">{String(hint)}</div> : null}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {node.children.map((child) => (
              <UiPanelNodeView key={child.path} instance={instance} node={child} />
            ))}
          </div>
        </div>
      );
    }

    case 'list-row': {
      const label = asString(store.resolveProp(instance, node, 'label'), '');
      const secondary = store.resolveProp<string>(instance, node, 'secondary');
      const icon = store.resolveProp(instance, node, 'icon');
      return (
        <div className="flex items-center justify-between gap-3 px-2.5 py-1.5 rounded bg-[#182032]/70 border border-white/[0.06]">
          <div className="flex items-center gap-2 min-w-0">
            {icon ? <span className="text-[#f3b649] shrink-0">{renderUiIcon(icon, 'w-3.5 h-3.5')}</span> : null}
            <span className="text-xs text-[#eef1f6] truncate">{label}</span>
          </div>
          {secondary ? <span className="text-[11px] text-[#8e99ae] shrink-0">{String(secondary)}</span> : null}
        </div>
      );
    }

    case 'footer':
      return (
        <div className="pt-2 border-t border-white/[0.08] flex items-center justify-end gap-2">
          {node.children.map((child) => (
            <UiPanelNodeView key={child.path} instance={instance} node={child} />
          ))}
        </div>
      );
  }
}

export function UiPanelRoot({ instance, store: customStore }: { instance: UiPanelInstance; store?: UiStore }) {
  const passive = instance.passive || instance.document.root.props.passive === true;
  const content = (
    <div
      data-ui-panel={instance.id}
      data-ui-passive={passive ? 'true' : 'false'}
      style={{ pointerEvents: passive ? 'none' : 'auto' }}
    >
      <UiPanelNodeView instance={instance} node={instance.document.root} />
    </div>
  );
  return customStore ? (
    <UiStoreContext.Provider value={customStore}>{content}</UiStoreContext.Provider>
  ) : (
    content
  );
}
