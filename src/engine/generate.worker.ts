import { generate } from './generator';
self.onmessage = ({ data }) => {
  try {
    const { heights, materials, resources, covers, effects } = generate(
      data.grid,
      data.settings,
      data.surfaces,
    );
    self.postMessage(
      { heights, materials, resources, covers, effects },
      { transfer: [heights.buffer, materials.buffer, resources.buffer, covers.buffer, effects.buffer] },
    );
  } catch (e) {
    self.postMessage({ error: String(e) });
  }
};
