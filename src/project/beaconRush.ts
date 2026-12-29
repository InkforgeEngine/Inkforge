import { entity } from '../engine/scene';
import { defaults } from '../engine/terrain';
import { makeZone, syncLandmarks } from '../engine/world';
import { starterMaterials } from './starter';

const rules = `local Session = require("core.Session")
local Rush = {}

function Rush:OnReady()
  if not Session.IsAuthoritative() then return end
  self.stones = {}
  for _, name in ipairs({"North", "East", "South", "West"}) do
    local stone = assert(World.Find(name), "Missing beacon: " .. name)
    table.insert(self.stones, stone)
    stone:Connect("interacted", function(actor)
      if not self.remaining then
        Chat.Send(actor, "Start at the central stone first.", "system")
      elseif not self.lit[name] then
        self.lit[name] = true
        self.count = self.count + 1
        stone:Set("light", "#65fff0")
        stone:SetInteractions({{id = "tag", label = name .. " lit"}})
        Chat.Broadcast(name .. " lit! " .. self.count .. "/4", "system")
        if self.count == 4 then
          self:Finish("Team wins! " .. math.ceil(self.remaining) .. "s left.")
        end
      end
    end)
  end
  self.entity:Connect("interacted", function(actor)
    if self.remaining then
      Chat.Send(actor, math.ceil(self.remaining) .. "s left. Light the outer stones!", "system")
      return
    end
    self.remaining = math.max(1, self.props.seconds)
    self.count, self.lit = 0, {}
    self.entity:SetInteractions({{id = "start", label = "Check time"}})
    Chat.Broadcast("Light all four outer stones together in " .. self.remaining .. "s!", "system")
  end)
end

function Rush:Finish(message)
  self.remaining = nil
  for i, stone in ipairs(self.stones) do
    stone:Set("light", "")
    stone:SetInteractions({{id = "tag", label = "Light " .. ({"North", "East", "South", "West"})[i]}})
  end
  self.entity:SetInteractions({{id = "start", label = "Start Beacon Rush"}})
  Chat.Broadcast(message .. " Return to the center to play again.", "system")
end

function Rush:OnFixedUpdate(dt)
  if not self.remaining then return end
  local before = self.remaining
  self.remaining = before - dt
  if self.remaining <= 0 then self:Finish("Time up!")
  elseif before > 10 and self.remaining <= 10 then Chat.Broadcast("10 seconds left!", "system") end
end
return Rush`;

export function beaconRush() {
  const surfaces = starterMaterials();
  const images = {
    'field.svg':
      'data:image/svg+xml,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="192" height="128"><rect width="192" height="128" fill="white"/></svg>',
      ),
  };
  const zone = makeZone('Beacon Rush', { surfaces, images }, { ...defaults, width: 64, depth: 64 });
  const t = zone.terrain;
  t.heights.fill(2);
  zone.environment.water = 0;
  zone.entities[0].transform.y = 2;
  syncLandmarks(zone);
  for (let j = 0; j < 64; j++)
    for (let i = 0; i < 64; i++) {
      const x = Math.abs(i - 31.5),
        z = Math.abs(j - 31.5);
      const radius = Math.hypot(x, z);
      t.materials[t.cell(i, j)] =
        radius < 3 || Math.abs(radius - 10) < 1
          ? 7
          : Math.min(x, z) < 1 && radius < 10
            ? 4
            : radius < 10
              ? 6
              : 0;
    }
  for (const id of ['beacon', 'fir', 'aspen', 'boulder']) zone.assets[id] = { kind: 'vale', source: id };
  for (let i = 0; i < 48; i++) {
    const angle = (i * Math.PI) / 24;
    const radius = 15 + ((i * 7) % 5);
    zone.entities.push(
      entity(
        'Grove',
        {
          x: 32 + radius * Math.cos(angle),
          y: 2,
          z: 32 + radius * Math.sin(angle),
          yaw: i * 73,
          scale: 0.7 + (i % 4) * 0.2,
        },
        ['fir', 'aspen', 'boulder'][i % 3],
      ),
    );
  }
  zone.scripts['Rush.lua'] = { source: rules, defaults: { seconds: 45 }, audience: 'server' };
  for (const [name, x, z] of [
    ['Start', 32, 30.5],
    ['North', 32, 22],
    ['East', 42, 32],
    ['South', 32, 42],
    ['West', 22, 32],
  ] as const) {
    const start = name === 'Start';
    const stone = entity(name, { x, y: 2, z, scale: start ? 0.8 : 1.3 }, 'beacon');
    stone.interactive = true;
    stone.interactions = [
      { id: start ? 'start' : 'tag', label: start ? 'Start Beacon Rush' : 'Light ' + name },
    ];
    if (start) stone.scripts = [{ script: 'Rush.lua', props: { seconds: 45 } }];
    zone.entities.push(stone);
  }
  return zone;
}
