import * as T from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

import type { Provider } from '../render/entities';
export function presentation() {
  const material = new T.MeshStandardMaterial({ vertexColors: true, flatShading: true });
  const providers = new Map<string, Provider>([
    ['vale', (a, e) => model(a.source, !!e.active, material)],
  ]);
  return { avatar: model('wanderer', false, material), providers, dispose: () => material.dispose() };
}
// Project models share one vertex-colour material, including instanced scenery.
export function model(kind: string, active: boolean, material: T.Material) {
  const root = new T.Group();
  let parts: T.BufferGeometry[] = [];
  function add(g: T.BufferGeometry, c: string, x: number, y: number, z: number, rz = 0, ry = 0, rx = 0) {
    if (g.index) {
      const indexed = g;
      g = g.toNonIndexed();
      indexed.dispose();
    }
    g.deleteAttribute('uv');
    const color = new T.Color(c),
      count = g.attributes.position.count,
      data = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) color.toArray(data, i * 3);
    g.setAttribute('color', new T.BufferAttribute(data, 3));
    parts.push(g.rotateX(rx).rotateZ(rz).rotateY(ry).translate(x, y, z));
  }
  function finish() {
    const geo = mergeGeometries(parts)!;
    parts.forEach((g) => g.dispose());
    parts = [];
    const m = new T.Mesh(geo, material);
    m.castShadow = m.receiveShadow = true;
    root.add(m);
    return m;
  }
  const box = (
    c: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    rz = 0,
    ry = 0,
  ) => add(new T.BoxGeometry(w, h, d), c, x, y, z, rz, ry);
  const cone = (
    c: string,
    x: number,
    y: number,
    z: number,
    top: number,
    base: number,
    h: number,
    n = 8,
  ) => add(new T.CylinderGeometry(top, base, h, n), c, x, y, z);
  const rock = (
    c: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    angle = 0,
  ) => add(new T.DodecahedronGeometry(1).scale(w, h, d), c, x, y, z, angle);
  const dark = '#422d36',
    wood = '#865033',
    linen = '#fff0bf',
    red = '#b74325',
    gold = '#ffbd43';
  switch (kind) {
    case 'fir':
    case 'spruce': {
      root.userData.hideWhenObstructing = true;
      const shades =
        kind === 'fir'
          ? ['#1c4940', '#256152', '#367658', '#54905b']
          : ['#143f46', '#1e5553', '#31685c', '#3d8271'];
      cone(wood, 0, 1, 0, 0.12, 0.22, 2.8, 6);
      for (let i = 0; i < 4; i++)
        cone(shades[i], 0, 1.75 + i * 0.89, 0, 0, 1.32 - i * 0.21, 2.25 - i * 0.08, 7);
      break;
    }
    case 'aspen':
      root.userData.hideWhenObstructing = true;
      cone(wood, 0, 1.25, 0, 0.09, 0.2, 3.3, 6);
      box(wood, -0.44, 1.9, 0, 0.14, 1.6, 0.16, 0.61);
      rock('#d36b24', -0.73, 2.9, 0, 1.12, 1.21, 1.13);
      rock('#ef9928', 0.6, 3.37, 0.13, 1.42, 1.42, 1.33, 0.2);
      rock('#ffbe36', -0.18, 4.34, 0, 1.34, 1.57, 1.24, 0.36);
      break;
    case 'boulder':
      rock('#737a80', 0, 0.31, 0, 1.28, 0.98, 1, 0.4);
      rock('#909393', 0.71, 0.23, 0.36, 0.78, 0.68, 0.63, -0.22);
      break;
    case 'flowers':
      for (let i = 0; i < 9; i++) {
        const x = Math.sin(i * 13) * 0.64,
          z = Math.cos(i * 5) * 0.38,
          y = 0.13 + (i % 3) * 0.06;
        box('#7d9e34', x, y / 2, z, 0.027, y, 0.027, 0.18);
        rock(i % 3 ? '#fff5c4' : '#ffac23', x, y, z, 0.075, 0.073, 0.075);
      }
      break;
    case 'grass':
      for (let i = 0; i < 7; i++)
        add(
          new T.ConeGeometry(0.052, 0.32 + (i % 3) * 0.09, 3),
          i % 2 ? '#bdd556' : '#779737',
          Math.sin(i * 8) * 0.26,
          0.14,
          Math.cos(i) * 0.25,
          (i - 3) * 0.27,
        );
      break;
    case 'mill': {
      cone('#ead1a3', 0, 3.36, 0, 1.83, 2.62, 7.5, 10);
      cone('#7b695e', 0, 0.53, 0, 2.59, 2.72, 1.6, 10);
      cone(dark, 0, 6.96, 0, 2.34, 2.34, 0.4, 10);
      cone(red, 0, 8.6, 0, 0.08, 2.48, 3.14, 10);
      cone('#e1632c', 0, 9.4, 0, 0.12, 1.33, 1.73, 10);
      cone(dark, 0, 10.28, 0, 0.06, 0.06, 1.5);
      box('#ee4a25', 0.66, 10.77, 0, 1.29, 0.59, 0.06);
      for (let i = 0; i < 10; i++) {
        const a = ((i + 0.5) * Math.PI) / 5;
        box(wood, Math.sin(a) * 1.98, 5.78, Math.cos(a) * 1.98, 0.13, 2.2, 0.13, 0, a);
        box(dark, Math.sin(a) * 2.18, 3.57, Math.cos(a) * 2.18, 0.53, 1, 0.24, 0, a);
      }
      box(dark, 0, 1.1, 2.52, 1.42, 2.4, 0.23);
      box(wood, 0, 1, 2.68, 1.08, 2, 0.12);
      cone(wood, 0, 4.55, 0, 2.5, 2.5, 0.23, 10);
      finish();
      for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2;
        box(dark, -Math.sin(a) * 2.32, Math.cos(a) * 2.32, 0, 0.14, 4.8, 0.21, a);
        box(
          linen,
          -Math.sin(a) * 3.04 + 0.5 * Math.cos(a),
          Math.cos(a) * 3.04 + 0.5 * Math.sin(a),
          0,
          0.9,
          3.38,
          0.09,
          a,
        );
        for (let j = 1.5; j < 4.8; j += 0.8)
          box(
            '#ab7140',
            -Math.sin(a) * j + 0.44 * Math.cos(a),
            Math.cos(a) * j + 0.44 * Math.sin(a),
            0.06,
            1.16,
            0.06,
            0.05,
            a,
          );
      }
      rock(gold, 0, 0, 0.18, 0.48, 0.48, 0.42);
      const rotor = finish();
      rotor.position.set(0, 6.04, 2.85);
      root.userData.animate = (t: number) => (rotor.rotation.z = -t * 0.26 + 0.49);
      break;
    }
    case 'cabin':
      box(linen, 0, 1.3, 0, 4, 3.2, 3.4);
      for (const side of [-1, 1]) {
        box(red, 1.25 * side, 3.21, 0, 3.33, 0.25, 4.4, -side * 0.66);
        box(wood, side * 1.9, 1.3, 1.74, 0.18, 2.8, 0.2);
        box(dark, side * 1.24, 1.48, 1.73, 0.72, 0.88, 0.1);
        box(gold, side * 1.24, 1.48, 1.8, 0.53, 0.69, 0.1);
      }
      box('#806855', 1.2, 3.54, -0.75, 0.56, 2.24, 0.61);
      box(wood, 0, 0.97, 1.76, 1.08, 1.97, 0.13);
      break;
    case 'wanderer':
      for (const side of [-1, 1]) {
        box(dark, 0.14 * side, 0.27, 0, 0.19, 0.54, 0.22);
        box(wood, 0.14 * side, 0.11, -0.04, 0.21, 0.22, 0.3);
      }
      cone('#342e45', 0, 0.8, 0, 0.21, 0.4, 0.87);
      cone('#c43424', 0, 0.96, 0.1, 0.26, 0.48, 0.86);
      rock('#ff4924', 0, 1.51, 0, 0.37, 0.43, 0.38);
      cone(gold, 0, 1.28, 0, 0.32, 0.34, 0.12);
      box(wood, 0, 0.96, 0.42, 0.42, 0.49, 0.18);
      box(gold, 0, 1.05, 0.52, 0.39, 0.09, 0.06);
      box(dark, 0.46, 0.9, 0, 0.055, 1.8, 0.055, -0.09);
      rock(gold, 0.56, 1.86, 0, 0.13, 0.17, 0.13);
      break;
    case 'berry_bush':
      rock('#315a37', 0, 0.39, 0, 0.81, 0.55, 0.73);
      for (let i = 0; i < 7; i++) {
        const angle = (i * Math.PI * 2) / 7;
        const x = Math.cos(angle), z = Math.sin(angle);
        const y = 0.56 + 0.13 * Math.sin(3 * angle);
        rock(i % 2 ? '#548437' : '#6c9639', x * 0.46, y, z * 0.46, 0.43, 0.4, 0.43);
        rock('#b51f49', x * 0.81, y + 0.12, z * 0.81, 0.1, 0.1, 0.1);
        rock('#ef4156', x * 0.73, y + 0.26, z * 0.73, 0.08, 0.08, 0.08);
      }
      break;
    case 'campfire': {
      for (let i = 0; i < 11; i++) {
        const angle = (i * Math.PI * 2) / 11;
        rock(i % 2 ? '#776961' : '#92877c', Math.cos(angle) * 0.87, 0.12,
          Math.sin(angle) * 0.87, 0.26, 0.19, 0.26, angle);
      }
      for (const yaw of [0.5, -0.8, 1.6]) {
        box(dark, 0, 0.24, 0, 1.6, 0.23, 0.24, 0.18, yaw);
      }
      finish();
      cone('#e75219', 0, 0.59, 0, 0, 0.49, 0.94, 7);
      cone('#ffad24', -0.14, 0.8, 0.06, 0, 0.32, 1.1, 5);
      cone('#ffdf62', 0.18, 0.6, 0.17, 0, 0.26, 0.7, 5);
      const flames = finish();
      root.userData.animate = (t: number) => {
        flames.scale.y = 1 + 0.09 * Math.sin(t * 11) + 0.06 * Math.sin(t * 17);
        flames.rotation.y = 0.18 * Math.sin(t * 7);
      };
      break;
    }
    case 'beacon': {
      cone('#5c5260', 0, 0.15, 0, 0.68, 0.77, 0.42, 6);
      cone('#776978', 0, 0.75, 0, 0.4, 0.55, 1.13, 6);
      cone(gold, 0, 1.29, 0, 0.56, 0.52, 0.11, 6);
      cone(dark, 0, 1.4, 0, 0.55, 0.55, 0.17, 6);
      finish();
      add(
        new T.OctahedronGeometry(0.48).scale(0.75, 1.36, 0.75),
        active ? '#7effff' : gold,
        0,
        0,
        0,
      );
      const crystal = finish();
      const baseY = active ? 2.75 : 2.14;
      crystal.position.set(0, baseY, 0);
      if (active) {
        root.userData.animate = (t: number) => {
          crystal.position.y = baseY + Math.sin(t * 2.5) * 0.14;
          crystal.rotation.y = t * 1.2;
        };
      }
      break;
    }
    default:
      box('#d3a26a', 0, 0.5, 0, 1, 1, 1);
  }
  if (parts.length) finish();
  return root;
}
