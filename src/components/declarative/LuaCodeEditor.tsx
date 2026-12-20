import { useEffect, useMemo, useRef } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, keymap, lineNumbers, tooltips } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { defaultHighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { autocompletion, type Completion, type CompletionContext } from '@codemirror/autocomplete';
import { oneDark } from '@codemirror/theme-one-dark';
import type { LuaBindingDocs } from 'webluabridge';

import { getEngineBindingDocs } from '../../scripting/bindings';
import { buildLuaCompletions } from '../../scripting/luaCompletions';

export interface LuaCodeEditorProps {
  value: string;
  docs?: LuaBindingDocs[];
  readOnly?: boolean;
  disabled?: boolean;
  height?: number | string;
  onChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
  onFocusChange?: (focused: boolean) => void;
}

export function LuaCodeEditor({
  value,
  docs,
  readOnly = false,
  disabled = false,
  height = 300,
  onChange,
  onSubmit,
  onFocusChange,
}: LuaCodeEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const applyingExternalRef = useRef(false);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const onFocusChangeRef = useRef(onFocusChange);
  onFocusChangeRef.current = onFocusChange;

  const effectiveDocs = useMemo(
    () => docs ?? getEngineBindingDocs(),
    [docs],
  );
  const completions = useMemo<Completion[]>(
    () =>
      buildLuaCompletions(effectiveDocs).map((entry) => ({
        label: entry.label,
        type: entry.type,
        detail: entry.detail,
        info: entry.info,
      })),
    [effectiveDocs],
  );
  const completionsRef = useRef(completions);
  completionsRef.current = completions;

  const heightCss = typeof height === 'number' ? `${height}px` : height;
  const editable = !(readOnly || disabled);

  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;

    const luaAutocomplete = (context: CompletionContext) => {
      const word = context.matchBefore(/[\w.:]+/);
      if (!word || (word.from === word.to && !context.explicit)) return null;
      return {
        from: word.from,
        options: completionsRef.current,
      };
    };

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        StreamLanguage.define(lua),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        oneDark,
        EditorState.readOnly.of(!editable),
        EditorView.editable.of(editable),
        tooltips({ parent: document.body }),
        autocompletion({ override: [luaAutocomplete] }),
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          indentWithTab,
          {
            key: 'Mod-s',
            run: (v) => {
              onSubmitRef.current?.(v.state.doc.toString());
              return true;
            },
          },
          {
            key: 'Mod-Enter',
            run: (v) => {
              onSubmitRef.current?.(v.state.doc.toString());
              return true;
            },
          },
        ]),
        EditorView.domEventHandlers({
          focus: () => {
            onFocusChangeRef.current?.(true);
            return false;
          },
          blur: () => {
            onFocusChangeRef.current?.(false);
            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !applyingExternalRef.current) {
            onChangeRef.current?.(update.state.doc.toString());
          }
        }),
        EditorView.theme({
          '&': {
            height: heightCss,
            fontSize: '12px',
            borderRadius: '6px',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            backgroundColor: '#0e131e',
          },
          '.cm-scroller': {
            fontFamily:
              'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
            lineHeight: '1.5',
          },
          '.cm-focused': {
            outline: '1px solid #e8a838',
          },
          '.cm-tooltip': {
            zIndex: 9999,
          },
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [editable, heightCss]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    applyingExternalRef.current = true;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
    });
    applyingExternalRef.current = false;
  }, [value]);

  return (
    <div
      ref={containerRef}
      aria-label="Lua source editor"
      className={disabled ? 'opacity-50 pointer-events-none w-full' : 'w-full'}
    />
  );
}
