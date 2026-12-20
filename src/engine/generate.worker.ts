import { generate } from './generator';
self.onmessage = ({ data }) => {
  try {
    const { heights, materials } = generate(data.grid, data.settings);
    self.postMessage({ heights, materials }, { transfer: [heights.buffer, materials.buffer] });
  } catch (e) {
    self.postMessage({ error: String(e) });
  }
};
