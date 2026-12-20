import { useState } from 'react';
import { Box, Boxes, FileCode2, Plus, Save } from 'lucide-react';
import { LuaCodeEditor } from '../components/declarative/LuaCodeEditor';
import { entity, type Prefab } from '../engine/scene';
import { imageData } from '../host';
import { imageKey, readMaterials, rectangle, maps } from '../engine/materials';
import { Yam } from '../render/mesh';
import { UploadFiles, nameFor, Num, type Props } from './fields';

export function Library({ s }: Props) {
  const z = s.zone;
  const [search, filter] = useState('');
  const [pending, setPending] = useState('');
  const available = s.resources
    .list()
    .filter(
      (d) =>
        d.kind !== 'zone' && !z.imports?.[d.id] && d.id.toLowerCase().includes(search.toLowerCase()),
    );
  function beginPlacement(prefab: Prefab, ref?: string) {
    s.access.edit('editor.entities');
    s.placement = { prefab, ref };
    s.scale = prefab.nodes[0].transform.scale;
    s.rotation = prefab.nodes[0].transform.yaw;
    s.notify();
  }
  async function importYam([file]: File[]) {
    const source = await file.text(),
      model = Yam.fromYaml(source);
    const id = file.name.replace(/\.ya?ml$/i, '');
    if (Object.hasOwn(z.assets, id) && !confirm('Replace ' + id + '?')) return;
    if (s.zone !== z) throw Error('Zone changed during import');
    s.change('assets', { ...z.assets, [id]: { kind: 'yam', source } }, 'editor.entities');
    beginPlacement({ name: id, nodes: [entity(id, {}, id)] });
    s.toast(id + ' · ' + model.layers.length + ' layers · ' + model.animations.size + ' clips');
  }
  async function importAtlas(files: File[]) {
    const images = { ...z.library.images },
      surfaces = z.library.surfaces.slice();
    for (const file of files.filter((f) => f.type.startsWith('image/')))
      images[imageKey(file.name)] = await imageData(file);
    const docs = files.filter((f) => /\.ya?ml$/i.test(f.name));
    if (!docs.length) throw Error('Select a material YAML file with its atlas images');
    for (const file of docs)
      for (const m of readMaterials(await file.text())) {
        for (const r of [...Object.values(m.faces), ...(m.variants ?? [])]) {
          const { color } = maps(r, images);
          if (!color) throw Error('Include ' + r.texture + ' with the YAML');
          const img = new Image();
          img.src = color;
          await img.decode();
          rectangle(r, img.width, img.height);
          rectangle(r, img.width, img.height, true);
        }
        const index = surfaces.findIndex((v) => v.id === m.id);
        if (index < 0) surfaces.push(m);
        else surfaces[index] = m;
      }
    if (s.zone !== z) throw Error('Zone changed during import');
    s.change('library', { images, surfaces }, 'editor.entities');
    s.toast('Materials ready in Terrain → Paint');
  }
  return (
    <fieldset disabled={!s.access.can('editor.entities')}>
      <h2>Library</h2>
      <div className="stack">
        <UploadFiles
          label="Mount ZIP pack"
          s={s}
          accept=".zip"
          read={async ([file]) => s.mountPack(file)}
        />
        <UploadFiles label="Import Yam model" s={s} accept=".yml,.yaml" read={importYam} />
        <UploadFiles
          label="Import materials + images"
          s={s}
          multiple
          accept=".yml,.yaml,image/png,image/webp,image/jpeg"
          read={importAtlas}
        />
      </div>
      {s.placement && (
        <>
          <h3>Place {s.placement.prefab.name}</h3>
          <Num
            label="Rotation"
            value={s.rotation}
            step={15}
            set={(v) => {
              s.rotation = v;
              s.notify();
            }}
          />
          <Num
            label="Scale"
            value={s.scale}
            min={0.01}
            set={(v) => {
              s.scale = v;
              s.notify();
            }}
          />
          <label>
            Snap to grid
            <input
              type="checkbox"
              checked={s.snap}
              onChange={() => {
                s.snap = !s.snap;
                s.notify();
              }}
            />
          </label>
          <button
            className="wide"
            onClick={() => {
              s.placement = undefined;
              s.notify();
            }}
          >
            End placement
          </button>
        </>
      )}
      <h3>Catalog · {available.length}</h3>
      <input
        type="search"
        placeholder="Find a resource"
        value={search}
        onChange={(e) => filter(e.target.value)}
      />
      {available.slice(0, 50).map((d) => (
        <button
          className="item catalog-item"
          key={d.id}
          disabled={!!pending}
          title={'Import ' + s.resources.plan(d).length + ' resources · revision ' + d.revision}
          onClick={async () => {
            try {
              setPending(d.id);
              await s.install(d);
              if (d.kind === 'prefab') beginPlacement(z.prefabs[d.id], d.id);
              if (d.kind === 'model') beginPlacement({ name: d.id, nodes: [entity(d.id, {}, d.id)] });
              s.toast('Added ' + d.id);
            } catch (error) {
              s.error(error);
            } finally {
              setPending('');
            }
          }}
        >
          <Plus />
          <span>{d.id}</span>
          <small>{pending === d.id ? 'Loading…' : d.kind}</small>
        </button>
      ))}
      {available.length > 50 && <p>Showing the first 50 matches. Refine your search to see more.</p>}
      <h3>Prefabs</h3>
      {Object.entries(z.prefabs).map(([id, p]) => (
        <button
          className={'item ' + (s.placement?.ref === id ? 'chosen' : '')}
          key={id}
          onClick={() => beginPlacement(p, id)}
        >
          <Boxes />
          {p.name}
        </button>
      ))}
      <h3>Models</h3>
      {Object.entries(z.assets).map(([id, a]) => (
        <button
          className="item"
          key={id}
          onClick={() => beginPlacement({ name: id, nodes: [entity(id, {}, id)] })}
        >
          <Box />
          {id}
          <small>{a.kind}</small>
        </button>
      ))}
    </fieldset>
  );
}
const template = `local Behaviour = {}

function Behaviour:OnReady()
  self.entity:Connect("interacted", function()
    print(self.props.message)
  end)
end

return Behaviour`;
export function Scripts({ s }: Props) {
  const scripts = s.zone.scripts;
  const [id, choose] = useState(s.current?.scripts[0]?.script ?? Object.keys(scripts)[0]);
  const script = scripts[id];
  const { source, defaults } = s.drafts.get(id) ?? {
    source: script?.source ?? '',
    defaults: JSON.stringify(script?.defaults ?? {}, null, 2),
  };
  const dirty = s.drafts.has(id);
  const draft = (source: string, defaults: string) => {
    s.access.edit('editor.scripts');
    if (source === script.source && defaults === JSON.stringify(script.defaults, null, 2))
      s.drafts.delete(id);
    else s.drafts.set(id, { source, defaults });
    s.notify();
  };
  const save = () => {
    if (s.applyDrafts()) s.toast('Applied scripts to the zone');
  };
  const create = (source: string, original: string) => {
    const key = nameFor('Script resource', original, scripts);
    if (!key) return;
    s.change(
      'scripts',
      {
        ...scripts,
        [key]: { ...scripts[key], source, defaults: source === template ? { message: 'Hello' } : {} },
      },
      'editor.scripts',
    );
    choose(key);
  };
  return (
    <fieldset className="lua" disabled={!s.access.can('editor.scripts')}>
      <div className="title">
        <h2>Lua resources</h2>
        <button title="New script" onClick={() => create(template, 'Behaviour.lua')}>
          <Plus />
        </button>
      </div>
      <div className="row">
        <select
          aria-label="Script resource"
          value={id ?? ''}
          onChange={(ev) => {
            choose(ev.target.value);
          }}
        >
          {Object.keys(scripts).map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <UploadFiles
          label="Import"
          s={s}
          accept=".lua"
          read={async ([f]) => create(await f.text(), f.name)}
        />
      </div>
      {script && (
        <>
          <h3>
            {id}
            {dirty ? ' *' : ''}
          </h3>
          {script.profile === 'restricted' || s.zone.imports?.[id] ? (
            <>
              <label>
                Allow in playtest
                <input
                  type="checkbox"
                  checked={s.approved(id) && !dirty}
                  disabled={dirty || !s.access.can('developer.execute') || script.audience === 'server'}
                  onChange={(e) => s.approve(id, e.target.checked)}
                />
              </label>
              <p>Restricted Lua uses the shared VM. Review and apply this source before enabling it.</p>
            </>
          ) : (
            <label>
              Execution side
              <select
                value={script.audience ?? 'client'}
                onChange={(e) =>
                  s.change(
                    'scripts',
                    { ...scripts, [id]: { ...script, audience: e.target.value as 'client' | 'server' } },
                    'editor.scripts',
                  )
                }
              >
                <option value="client">Client</option>
                <option value="server">Server only</option>
              </select>
            </label>
          )}
          <LuaCodeEditor
            key={id}
            value={source}
            height="clamp(180px, 42vh, 620px)"
            onChange={(v) => draft(v, defaults)}
            onSubmit={() => void s.save().catch(s.error)}
            readOnly={!s.access.can('editor.scripts')}
          />
          <h3>Property defaults · JSON</h3>
          <textarea
            aria-label="Property defaults"
            rows={4}
            value={defaults}
            onChange={(e) => draft(source, e.target.value)}
          />
          <div className="row">
            <button className="primary" onClick={save}>
              <Save />
              Apply script
            </button>
            <button
              disabled={!s.current || !s.access.can('editor.entities')}
              onClick={() => {
                s.edit({ scripts: [...s.current!.scripts, { script: id, props: {} }] });
                s.toast('Attached to ' + s.current!.name);
              }}
            >
              <FileCode2 />
              Attach to selection
            </button>
          </div>
          <p>
            Save and Playtest apply all pending script edits. Playtest to see script errors in Console.
          </p>
        </>
      )}
    </fieldset>
  );
}
