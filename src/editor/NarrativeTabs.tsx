import { useMemo, useState } from 'react';
import { ArrowLeft, Copy, Eye, EyeOff, Plus, Search, Trash2, X } from 'lucide-react';
import type {
  ConversationDef,
  DialogueAction,
  DialogueChoice,
  DialogueNode,
  DialogueRequirement,
  EncounterDef,
  NarrativeCondition,
  NarrativeDef,
  NarrativeObjective,
} from '../engine/gameplay/library';
import type { Prefab } from '../engine/scene';
import { ResourcePicker, type PickerItem } from './ResourcePicker';

function slug(raw: string, fallback: string) {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return s || fallback;
}

function uniqueId(base: string, existing: Record<string, unknown>) {
  const root = slug(base, 'entry');
  if (!Object.hasOwn(existing, root)) return root;
  let i = 2;
  while (Object.hasOwn(existing, `${root}_${i}`)) i++;
  return `${root}_${i}`;
}

export function DialogueTab({
  conversations,
  onChange,
  itemOptions,
}: {
  conversations: Record<string, ConversationDef>;
  onChange: (next: Record<string, ConversationDef>) => void;
  itemOptions: PickerItem[];
}) {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState('');
  const [activeNodeId, setActiveNodeId] = useState('');

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.entries(conversations)
      .filter(([id, def]) => {
        if (!q) return true;
        return (
          id.toLowerCase().includes(q) ||
          (def.speaker ?? '').toLowerCase().includes(q) ||
          Object.values(def.nodes ?? {}).some((n) => (n.line ?? '').toLowerCase().includes(q))
        );
      })
      .sort(([a], [b]) => a.localeCompare(b));
  }, [conversations, query]);

  const current = editingId ? conversations[editingId] : undefined;
  const nodeIds = current ? Object.keys(current.nodes ?? {}) : [];
  const selectedNodeId = current && activeNodeId && current.nodes[activeNodeId]
    ? activeNodeId
    : current?.start && current.nodes[current.start]
      ? current.start
      : nodeIds[0] ?? '';
  const selectedNode: DialogueNode | undefined = current && selectedNodeId ? current.nodes[selectedNodeId] : undefined;

  const updateConv = (id: string, patch: Partial<ConversationDef>) => {
    const prev = conversations[id];
    if (!prev) return;
    onChange({ ...conversations, [id]: { ...prev, ...patch } });
  };

  const updateNode = (nodeId: string, patch: Partial<DialogueNode>) => {
    if (!current) return;
    const prev = current.nodes[nodeId];
    if (!prev) return;
    updateConv(editingId, { nodes: { ...current.nodes, [nodeId]: { ...prev, ...patch } } });
  };

  const createConv = () => {
    const id = uniqueId('conversation', conversations);
    onChange({
      ...conversations,
      [id]: {
        speaker: 'NPC',
        start: 'intro',
        nodes: { intro: { line: 'Greetings, traveler.', choices: [{ id: 'leave', text: 'Farewell.', end: true }] } },
      },
    });
    setEditingId(id);
    setActiveNodeId('intro');
  };

  const duplicateConv = (id: string) => {
    const copyId = uniqueId(id + '_copy', conversations);
    onChange({ ...conversations, [copyId]: structuredClone(conversations[id]) });
    setEditingId(copyId);
  };

  const deleteConv = (id: string) => {
    const next = { ...conversations };
    delete next[id];
    onChange(next);
    if (editingId === id) setEditingId('');
  };

  if (!current) {
    return (
      <div className="rpg-table-wrap">
        <div className="rpg-toolbar">
          <div className="rpg-search">
            <Search size={14} />
            <input
              aria-label="Search conversations"
              placeholder="Search conversations…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button type="button" className="confirm" onClick={createConv}>
            <Plus size={14} /> New conversation
          </button>
        </div>
        <div className="rpg-table-scroll">
          <table className="rpg-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Speaker</th>
                <th>Start node</th>
                <th>Nodes</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="rpg-empty-cell">
                    No conversations defined yet.
                  </td>
                </tr>
              ) : (
                rows.map(([id, def]) => (
                  <tr
                    key={id}
                    onClick={() => {
                      setEditingId(id);
                      setActiveNodeId(def.start);
                    }}
                  >
                    <td>
                      <strong>{id}</strong>
                    </td>
                    <td>{def.speaker ?? '—'}</td>
                    <td>{def.start}</td>
                    <td>{Object.keys(def.nodes ?? {}).length}</td>
                    <td className="rpg-row-actions" onClick={(e) => e.stopPropagation()}>
                      <button type="button" title="Duplicate" onClick={() => duplicateConv(id)}>
                        <Copy size={13} />
                      </button>
                      <button type="button" title="Delete" onClick={() => deleteConv(id)}>
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="rpg-detail">
      <div className="rpg-detail-bar">
        <button type="button" onClick={() => setEditingId('')}>
          <ArrowLeft size={14} /> Conversations
        </button>
        <strong>{editingId}</strong>
        <button type="button" onClick={() => duplicateConv(editingId)}>
          <Copy size={13} /> Duplicate
        </button>
        <button type="button" className="danger" onClick={() => deleteConv(editingId)}>
          <Trash2 size={13} /> Delete
        </button>
      </div>
      <div className="rpg-detail-grid">
        <section className="rpg-card">
          <h3>Conversation</h3>
          <label>
            Speaker
            <input
              value={current.speaker ?? ''}
              onChange={(e) => updateConv(editingId, { speaker: e.target.value })}
            />
          </label>
          <label>
            Start node
            <select
              value={current.start}
              onChange={(e) => updateConv(editingId, { start: e.target.value })}
            >
              {nodeIds.map((nid) => (
                <option key={nid} value={nid}>
                  {nid}
                </option>
              ))}
            </select>
          </label>
          <div className="rpg-subhead">
            <h4>Nodes ({nodeIds.length})</h4>
            <button
              type="button"
              onClick={() => {
                const nid = uniqueId('node', current.nodes);
                updateConv(editingId, {
                  nodes: { ...current.nodes, [nid]: { line: 'New line…', choices: [] } },
                });
                setActiveNodeId(nid);
              }}
            >
              <Plus size={12} /> Node
            </button>
          </div>
          <div className="rpg-chip-list">
            {nodeIds.map((nid) => (
              <button
                key={nid}
                type="button"
                className={nid === selectedNodeId ? 'active' : ''}
                onClick={() => setActiveNodeId(nid)}
              >
                {nid}
                {nid === current.start ? ' ★' : ''}
              </button>
            ))}
          </div>
        </section>

        <section className="rpg-card">
          {selectedNode ? (
            <>
              <div className="rpg-subhead">
                <h3>Node · {selectedNodeId}</h3>
                {nodeIds.length > 1 && (
                  <button
                    type="button"
                    className="danger"
                    onClick={() => {
                      const next = { ...current.nodes };
                      delete next[selectedNodeId];
                      const nextStart =
                        current.start === selectedNodeId ? Object.keys(next)[0] : current.start;
                      updateConv(editingId, { nodes: next, start: nextStart });
                      setActiveNodeId(nextStart);
                    }}
                  >
                    <Trash2 size={12} /> Remove node
                  </button>
                )}
              </div>
              <label>
                Speaker override
                <input
                  value={selectedNode.speaker ?? ''}
                  placeholder={current.speaker ?? 'Speaker'}
                  onChange={(e) =>
                    updateNode(selectedNodeId, { speaker: e.target.value || undefined })
                  }
                />
              </label>
              <label className="rpg-desc-field">
                Dialogue line
                <textarea
                  rows={3}
                  value={selectedNode.line}
                  onChange={(e) => updateNode(selectedNodeId, { line: e.target.value })}
                />
              </label>

              <div className="rpg-subhead">
                <h4>Choices ({(selectedNode.choices ?? []).length})</h4>
                <button
                  type="button"
                  onClick={() => {
                    const choices = [...(selectedNode.choices ?? [])];
                    choices.push({
                      id: `choice_${choices.length + 1}`,
                      text: 'Continue',
                      end: true,
                    });
                    updateNode(selectedNodeId, { choices });
                  }}
                >
                  <Plus size={12} /> Choice
                </button>
              </div>
              {(selectedNode.choices ?? []).map((choice, idx) => {
                const patchChoice = (p: Partial<DialogueChoice>) => {
                  const choices = [...(selectedNode.choices ?? [])];
                  choices[idx] = { ...choice, ...p };
                  updateNode(selectedNodeId, { choices });
                };
                const patchReq = (p: Partial<DialogueRequirement> | undefined) => {
                  const nextReq = p ? { ...(choice.require ?? {}), ...p } : undefined;
                  patchChoice({ require: nextReq && Object.keys(nextReq).length ? nextReq : undefined });
                };
                return (
                  <div key={idx} className="rpg-inline-box">
                    <div className="rpg-inline-row">
                      <input
                        aria-label="Choice ID"
                        placeholder="id"
                        value={choice.id}
                        onChange={(e) => patchChoice({ id: e.target.value })}
                      />
                      <input
                        aria-label="Choice text"
                        placeholder="Choice text"
                        value={choice.text}
                        onChange={(e) => patchChoice({ text: e.target.value })}
                      />
                      <select
                        aria-label="Choice target"
                        value={choice.end ? '__end__' : choice.next ?? '__end__'}
                        onChange={(e) => {
                          if (e.target.value === '__end__') {
                            patchChoice({ end: true, next: undefined });
                          } else {
                            patchChoice({ end: false, next: e.target.value });
                          }
                        }}
                      >
                        <option value="__end__">End conversation</option>
                        {nodeIds.map((nid) => (
                          <option key={nid} value={nid}>
                            → {nid}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        title="Remove choice"
                        onClick={() => {
                          const choices = (selectedNode.choices ?? []).filter((_, i) => i !== idx);
                          updateNode(selectedNodeId, { choices });
                        }}
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="rpg-inline-row muted">
                      <input
                        placeholder="Require lore key"
                        value={choice.require?.loreKey ?? ''}
                        onChange={(e) =>
                          patchReq({ loreKey: e.target.value.trim() || undefined })
                        }
                      />
                      <ResourcePicker
                        label=""
                        placeholder="Require item…"
                        value={choice.require?.item}
                        items={itemOptions}
                        onChange={(item) => patchReq({ item })}
                      />
                      <input
                        type="number"
                        min={1}
                        placeholder="Qty"
                        value={choice.require?.itemCount ?? ''}
                        onChange={(e) =>
                          patchReq({
                            itemCount: e.target.value ? Math.max(1, Number(e.target.value)) : undefined,
                          })
                        }
                      />
                      <input
                        placeholder="Predicate"
                        value={choice.require?.predicate ?? ''}
                        onChange={(e) =>
                          patchReq({ predicate: e.target.value.trim() || undefined })
                        }
                      />
                    </div>
                    <div className="rpg-actions-list">
                      {(choice.actions ?? []).map((act, aIdx) => {
                        const patchAct = (p: Partial<DialogueAction>) => {
                          const nextActs = [...(choice.actions ?? [])];
                          nextActs[aIdx] = { ...act, ...p };
                          patchChoice({ actions: nextActs });
                        };
                        return (
                          <div key={aIdx} className="rpg-inline-row muted">
                            <select
                              value={act.type}
                              onChange={(e) =>
                                patchAct({ type: e.target.value as DialogueAction['type'] })
                              }
                            >
                              {[
                                'lore',
                                'event',
                                'give_item',
                                'take_item',
                                'relationship',
                                'key',
                                'signal',
                                'callback',
                                'actor_state',
                              ].map((t) => (
                                <option key={t} value={t}>
                                  {t}
                                </option>
                              ))}
                            </select>
                            <input
                              placeholder="id"
                              value={act.id}
                              onChange={(e) => patchAct({ id: e.target.value })}
                            />
                            <input
                              placeholder="value / count"
                              value={act.count ?? (act.value !== undefined ? String(act.value) : '')}
                              onChange={(e) => {
                                const v = e.target.value;
                                if (act.type === 'give_item' || act.type === 'take_item') {
                                  patchAct({ count: Number(v) || 1, value: undefined });
                                } else if (act.type === 'relationship') {
                                  patchAct({ value: Number(v) || 0 });
                                } else if (v === 'true' || v === 'false') {
                                  patchAct({ value: v === 'true' });
                                } else {
                                  patchAct({ value: v || undefined });
                                }
                              }}
                            />
                            <button
                              type="button"
                              onClick={() =>
                                patchChoice({
                                  actions: (choice.actions ?? []).filter((_, i) => i !== aIdx),
                                })
                              }
                            >
                              <X size={12} />
                            </button>
                          </div>
                        );
                      })}
                      <button
                        type="button"
                        className="rpg-mini-add"
                        onClick={() =>
                          patchChoice({
                            actions: [...(choice.actions ?? []), { type: 'lore', id: '', value: true }],
                          })
                        }
                      >
                        <Plus size={11} /> Action
                      </button>
                    </div>
                  </div>
                );
              })}
            </>
          ) : (
            <p>Select or add a node to edit dialogue lines and choices.</p>
          )}
        </section>
      </div>
    </div>
  );
}

export function NarrativeTab({
  entries,
  onChange,
  itemOptions,
}: {
  entries: Record<string, NarrativeDef>;
  onChange: (next: Record<string, NarrativeDef>) => void;
  itemOptions: PickerItem[];
}) {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState('');

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.entries(entries)
      .filter(([id, def]) => {
        if (!q) return true;
        return id.toLowerCase().includes(q) || def.title.toLowerCase().includes(q);
      })
      .sort(([a], [b]) => a.localeCompare(b));
  }, [entries, query]);

  const current = editingId ? entries[editingId] : undefined;
  const update = (id: string, patch: Partial<NarrativeDef>) => {
    if (!entries[id]) return;
    onChange({ ...entries, [id]: { ...entries[id], ...patch } });
  };

  const createEntry = () => {
    const id = uniqueId('story', entries);
    onChange({
      ...entries,
      [id]: { title: 'New entry', journal: true, objectives: [{ id: 'step_1', text: 'First step' }] },
    });
    setEditingId(id);
  };

  if (!current) {
    return (
      <div className="rpg-table-wrap">
        <div className="rpg-toolbar">
          <div className="rpg-search">
            <Search size={14} />
            <input
              aria-label="Search narrative entries"
              placeholder="Search narrative entries…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button type="button" className="confirm" onClick={createEntry}>
            <Plus size={14} /> New entry
          </button>
        </div>
        <div className="rpg-table-scroll">
          <table className="rpg-table">
            <thead>
              <tr>
                <th>Title</th>
                <th>Visibility</th>
                <th>Objectives</th>
                <th>Repeatable</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="rpg-empty-cell">
                    No narrative entries defined yet.
                  </td>
                </tr>
              ) : (
                rows.map(([id, def]) => (
                  <tr key={id} onClick={() => setEditingId(id)}>
                    <td>
                      <strong>{def.title}</strong> <small>{id}</small>
                    </td>
                    <td>
                      {def.journal === false ? (
                        <span className="rpg-badge">
                          <EyeOff size={11} /> Hidden
                        </span>
                      ) : (
                        <span className="rpg-badge">
                          <Eye size={11} /> Journal
                        </span>
                      )}
                    </td>
                    <td>{(def.objectives ?? []).length}</td>
                    <td>{def.repeatable ? 'Yes' : 'No'}</td>
                    <td className="rpg-row-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        title="Delete"
                        onClick={() => {
                          const next = { ...entries };
                          delete next[id];
                          onChange(next);
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  const patchShowWhen = (p: Partial<NarrativeCondition>) => {
    const next: NarrativeCondition = { ...(current.showWhen ?? {}), ...p };
    const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined && v !== ''));
    update(editingId, { showWhen: Object.keys(clean).length ? (clean as NarrativeCondition) : undefined });
  };

  return (
    <div className="rpg-detail">
      <div className="rpg-detail-bar">
        <button type="button" onClick={() => setEditingId('')}>
          <ArrowLeft size={14} /> Narrative
        </button>
        <strong>{current.title}</strong>
        <button
          type="button"
          className="danger"
          onClick={() => {
            const next = { ...entries };
            delete next[editingId];
            onChange(next);
            setEditingId('');
          }}
        >
          <Trash2 size={13} /> Delete
        </button>
      </div>
      <div className="rpg-detail-grid">
        <section className="rpg-card">
          <h3>Entry</h3>
          <label>
            Title
            <input
              value={current.title}
              onChange={(e) => update(editingId, { title: e.target.value })}
            />
          </label>
          <label className="rpg-desc-field">
            Description
            <textarea
              rows={3}
              value={current.description ?? ''}
              onChange={(e) => update(editingId, { description: e.target.value || undefined })}
            />
          </label>
          <label className="rpg-check">
            <input
              type="checkbox"
              checked={current.journal !== false}
              onChange={(e) => update(editingId, { journal: e.target.checked })}
            />
            Visible in player journal
          </label>
          <label className="rpg-check">
            <input
              type="checkbox"
              checked={!!current.repeatable}
              onChange={(e) => update(editingId, { repeatable: e.target.checked })}
            />
            Repeatable
          </label>
          <h4>Show when</h4>
          <label>
            Lore key
            <input
              value={current.showWhen?.loreKey ?? ''}
              onChange={(e) => patchShowWhen({ loreKey: e.target.value.trim() || undefined })}
            />
          </label>
          <label>
            World event
            <input
              value={current.showWhen?.event ?? ''}
              onChange={(e) => patchShowWhen({ event: e.target.value.trim() || undefined })}
            />
          </label>
          <label>
            GameKey
            <input
              value={current.showWhen?.key ?? ''}
              onChange={(e) => patchShowWhen({ key: e.target.value.trim() || undefined })}
            />
          </label>
        </section>

        <section className="rpg-card">
          <div className="rpg-subhead">
            <h3>Objectives ({(current.objectives ?? []).length})</h3>
            <button
              type="button"
              onClick={() => {
                const objs = [...(current.objectives ?? [])];
                objs.push({ id: `obj_${objs.length + 1}`, text: 'New objective' });
                update(editingId, { objectives: objs });
              }}
            >
              <Plus size={12} /> Objective
            </button>
          </div>
          {(current.objectives ?? []).map((obj, idx) => {
            const patchObj = (p: Partial<NarrativeObjective>) => {
              const objs = [...(current.objectives ?? [])];
              objs[idx] = { ...obj, ...p };
              update(editingId, { objectives: objs });
            };
            return (
              <div key={idx} className="rpg-inline-box">
                <div className="rpg-inline-row">
                  <input
                    aria-label="Objective ID"
                    placeholder="id"
                    value={obj.id}
                    onChange={(e) => patchObj({ id: e.target.value })}
                  />
                  <input
                    aria-label="Objective text"
                    placeholder="Objective text"
                    value={obj.text}
                    onChange={(e) => patchObj({ text: e.target.value })}
                  />
                  <button
                    type="button"
                    onClick={() =>
                      update(editingId, {
                        objectives: (current.objectives ?? []).filter((_, i) => i !== idx),
                      })
                    }
                  >
                    <X size={13} />
                  </button>
                </div>
                <div className="rpg-inline-row muted">
                  <input
                    placeholder="Lore key"
                    value={obj.loreKey ?? ''}
                    onChange={(e) => patchObj({ loreKey: e.target.value.trim() || undefined })}
                  />
                  <input
                    placeholder="World event"
                    value={obj.event ?? ''}
                    onChange={(e) => patchObj({ event: e.target.value.trim() || undefined })}
                  />
                  <input
                    placeholder="GameKey"
                    value={obj.key ?? ''}
                    onChange={(e) => patchObj({ key: e.target.value.trim() || undefined })}
                  />
                  <ResourcePicker
                    label=""
                    placeholder="Item…"
                    value={obj.item}
                    items={itemOptions}
                    onChange={(item) => patchObj({ item })}
                  />
                </div>
              </div>
            );
          })}
        </section>
      </div>
    </div>
  );
}

export function EncountersTab({
  encounters,
  prefabs,
  onChange,
}: {
  encounters: Record<string, EncounterDef>;
  prefabs: Record<string, Prefab>;
  onChange: (next: Record<string, EncounterDef>) => void;
}) {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState('');

  const prefabOptions = useMemo<PickerItem[]>(
    () =>
      Object.entries(prefabs)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, pf]) => ({
          id,
          name: pf.name || id,
          subtitle: id,
          badge: `${pf.nodes.length} node${pf.nodes.length === 1 ? '' : 's'}`,
        })),
    [prefabs],
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.entries(encounters)
      .filter(([id, def]) => {
        if (!q) return true;
        return (
          id.toLowerCase().includes(q) ||
          (def.name ?? '').toLowerCase().includes(q) ||
          def.prefab.toLowerCase().includes(q)
        );
      })
      .sort(([a], [b]) => a.localeCompare(b));
  }, [encounters, query]);

  const current = editingId ? encounters[editingId] : undefined;
  const update = (id: string, patch: Partial<EncounterDef>) => {
    if (!encounters[id]) return;
    onChange({ ...encounters, [id]: { ...encounters[id], ...patch } });
  };

  const createEncounter = () => {
    const id = uniqueId('encounter', encounters);
    onChange({
      ...encounters,
      [id]: { name: 'New Encounter', prefab: Object.keys(prefabs)[0] ?? '', count: 1, radius: 6, repeatable: true },
    });
    setEditingId(id);
  };

  if (!current) {
    return (
      <div className="rpg-table-wrap">
        <div className="rpg-toolbar">
          <div className="rpg-search">
            <Search size={14} />
            <input
              aria-label="Search encounters"
              placeholder="Search encounters…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button type="button" className="confirm" onClick={createEncounter}>
            <Plus size={14} /> New encounter
          </button>
        </div>
        <div className="rpg-table-scroll">
          <table className="rpg-table">
            <thead>
              <tr>
                <th>Encounter</th>
                <th>Prefab</th>
                <th>Count</th>
                <th>Faction</th>
                <th>Repeatable</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="rpg-empty-cell">
                    No encounters defined yet.
                  </td>
                </tr>
              ) : (
                rows.map(([id, def]) => (
                  <tr key={id} onClick={() => setEditingId(id)}>
                    <td>
                      <strong>{def.name ?? id}</strong> <small>{id}</small>
                    </td>
                    <td>{def.prefab || '—'}</td>
                    <td>{def.count ?? 1}</td>
                    <td>{def.faction ?? '—'}</td>
                    <td>{def.repeatable ? 'Yes' : 'No'}</td>
                    <td className="rpg-row-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        title="Delete"
                        onClick={() => {
                          const next = { ...encounters };
                          delete next[id];
                          onChange(next);
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="rpg-detail">
      <div className="rpg-detail-bar">
        <button type="button" onClick={() => setEditingId('')}>
          <ArrowLeft size={14} /> Encounters
        </button>
        <strong>{current.name ?? editingId}</strong>
        <button
          type="button"
          className="danger"
          onClick={() => {
            const next = { ...encounters };
            delete next[editingId];
            onChange(next);
            setEditingId('');
          }}
        >
          <Trash2 size={13} /> Delete
        </button>
      </div>
      <div className="rpg-detail-grid">
        <section className="rpg-card">
          <h3>Encounter</h3>
          <label>
            Name
            <input
              value={current.name ?? ''}
              onChange={(e) => update(editingId, { name: e.target.value })}
            />
          </label>
          <ResourcePicker
            label="Prefab"
            placeholder="Pick prefab…"
            value={current.prefab || undefined}
            items={prefabOptions}
            onChange={(prefab) => update(editingId, { prefab: prefab ?? '' })}
          />
          <label>
            Count
            <input
              type="number"
              min={1}
              value={current.count ?? 1}
              onChange={(e) => update(editingId, { count: Math.max(1, Number(e.target.value) || 1) })}
            />
          </label>
          <label>
            Radius (m)
            <input
              type="number"
              min={1}
              value={current.radius ?? 6}
              onChange={(e) => update(editingId, { radius: Math.max(1, Number(e.target.value) || 1) })}
            />
          </label>
        </section>
        <section className="rpg-card">
          <h3>Rules &amp; Faction</h3>
          <label>
            Faction
            <input
              value={current.faction ?? ''}
              onChange={(e) => update(editingId, { faction: e.target.value.trim() || undefined })}
            />
          </label>
          <label>
            Hostile to (comma-separated)
            <input
              value={(current.hostileTo ?? []).join(', ')}
              onChange={(e) => {
                const list = e.target.value
                  .split(',')
                  .map((v) => v.trim())
                  .filter(Boolean);
                update(editingId, { hostileTo: list.length ? list : undefined });
              }}
            />
          </label>
          <label>
            Loot table
            <input
              value={current.lootTable ?? ''}
              onChange={(e) => update(editingId, { lootTable: e.target.value.trim() || undefined })}
            />
          </label>
          <label className="rpg-check">
            <input
              type="checkbox"
              checked={!!current.repeatable}
              onChange={(e) => update(editingId, { repeatable: e.target.checked })}
            />
            Repeatable
          </label>
          <label>
            Cooldown (sec)
            <input
              type="number"
              min={0}
              value={current.cooldown ?? 0}
              onChange={(e) => update(editingId, { cooldown: Math.max(0, Number(e.target.value) || 0) })}
            />
          </label>
        </section>
      </div>
    </div>
  );
}
