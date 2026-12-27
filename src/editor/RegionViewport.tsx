import { useEffect, useRef, useState } from 'react';
import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { encodeTriangles } from '../engine/representation';

interface Point {
  x: number;
  y: number;
}

interface Viewport {
  fit(): void;
  display(faces: Set<number>): void;
  pick(start: Point, end: Point, apply: (face: number) => void): void;
  dispose(): void;
}

/** Bake just this mesh's displayed pose. Both picking and highlighting keep source face order. */
function createViewport(canvas: HTMLCanvasElement, source: T.Mesh): Viewport {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(40);
  const controls = new OrbitControls(camera, canvas);
  const position = new T.BufferAttribute(
    new Float32Array(source.geometry.getAttribute('position').count * 3),
    3,
  );
  const point = new T.Vector3();
  for (let i = 0; i < position.count; i++) {
    source.getVertexPosition(i, point).applyMatrix4(source.matrixWorld);
    position.setXYZ(i, point.x, point.y, point.z);
  }
  const geometry = new T.BufferGeometry();
  const index = source.geometry.index;
  geometry.setAttribute('position', position);
  geometry.setIndex(index);
  geometry.computeBoundingSphere();
  const { center, radius } = geometry.boundingSphere!;
  const surface = new T.Mesh(geometry, new T.MeshStandardMaterial({
    color: 0x9cacc3, flatShading: true, side: T.DoubleSide,
  }));
  const highlight = new T.BufferGeometry();
  const count = index?.count ?? position.count;
  const selected = new T.BufferAttribute(new Uint32Array(count), 1).setUsage(T.DynamicDrawUsage);
  highlight.setAttribute('position', position);
  highlight.setIndex(selected);
  highlight.setDrawRange(0, 0);
  const overlay = new T.Mesh(highlight, new T.MeshBasicMaterial({
    color: 0x4ee7ca, side: T.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  }));
  overlay.frustumCulled = false;
  overlay.renderOrder = 1;
  const sun = new T.DirectionalLight(0xffffff, 2.4);
  sun.position.set(3, 4, 5);
  scene.add(surface, overlay, sun, new T.HemisphereLight(0xffffff, 0xa1accc, 1.6));
  const render = () => renderer.render(scene, camera);
  controls.addEventListener('change', render);
  controls.minDistance = radius * 0.01;
  controls.maxDistance = radius * 50;
  camera.near = radius * 0.001;
  camera.far = radius * 100;
  const fit = () => {
    const halfAngle = T.MathUtils.degToRad(camera.fov / 2);
    const angle = Math.min(halfAngle, Math.atan(Math.tan(halfAngle) * camera.aspect));
    controls.target.copy(center);
    camera.position.copy(center);
    camera.position.z += radius * 1.05 / Math.sin(angle);
    controls.update();
  };
  let fitted = false;
  const resize = new ResizeObserver(() => {
    const { clientWidth, clientHeight } = canvas;
    if (!clientWidth || !clientHeight) return;
    renderer.setSize(clientWidth, clientHeight, false);
    camera.aspect = clientWidth / clientHeight;
    camera.updateProjectionMatrix();
    if (!fitted) fit();
    fitted = true;
    render();
  });
  resize.observe(canvas);
  return {
    fit,
    display(faces: Set<number>) {
      let cursor = 0;
      for (const face of faces) {
        const offset = face * 3;
        for (let i = offset; i < offset + 3; i++) selected.setX(cursor++, index ? index.getX(i) : i);
      }
      highlight.setDrawRange(0, cursor);
      if (cursor) {
        selected.clearUpdateRanges();
        selected.addUpdateRange(0, cursor);
        selected.needsUpdate = true;
      }
      render();
    },
    pick(start: Point, end: Point, apply: (face: number) => void) {
      const rect = canvas.getBoundingClientRect();
      const x = (pixel: number) => (pixel / rect.width) * 2 - 1;
      const y = (pixel: number) => 1 - (pixel / rect.height) * 2;
      if (Math.hypot(start.x - end.x, start.y - end.y) < 4) {
        const ray = new T.Raycaster();
        ray.setFromCamera(new T.Vector2(x(end.x), y(end.y)), camera);
        const hit = ray.intersectObject(surface, false)[0];
        if (hit?.faceIndex != null) apply(hit.faceIndex);
        return;
      }
      // Project centers through the entire mesh so one drag can select both sides.
      const left = x(Math.min(start.x, end.x));
      const right = x(Math.max(start.x, end.x));
      const top = y(Math.min(start.y, end.y));
      const bottom = y(Math.max(start.y, end.y));
      const vertex = new T.Vector3();
      for (let i = 0; i < count; i += 3) {
        point.set(0, 0, 0);
        for (let j = i; j < i + 3; j++) {
          point.add(vertex.fromBufferAttribute(position, index ? index.getX(j) : j));
        }
        point.multiplyScalar(1 / 3).project(camera);
        if (point.z >= -1 && point.z <= 1 && point.x >= left && point.x <= right &&
            point.y >= bottom && point.y <= top) apply(i / 3);
      }
    },
    dispose() {
      resize.disconnect();
      controls.removeEventListener('change', render);
      controls.dispose();
      geometry.dispose();
      highlight.dispose();
      surface.material.dispose();
      overlay.material.dispose();
      renderer.dispose();
    },
  };
}

export function RegionViewport({
  mesh,
  faces,
  onChange,
}: {
  mesh: T.Mesh;
  faces: Set<number>;
  onChange: (ranges: string, faces?: Set<number>) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<Viewport | null>(null);
  const [tool, setTool] = useState<'Add' | 'Erase' | 'Orbit'>('Add');
  const [drag, setDrag] = useState<{ pointer: number; start: Point; end: Point }>();
  const [error, setError] = useState('');
  useEffect(() => {
    try {
      viewport.current = createViewport(canvas.current!, mesh);
    } catch (reason) {
      setError((reason as Error).message);
    }
    return () => {
      viewport.current?.dispose();
      viewport.current = null;
    };
  }, [mesh]);
  useEffect(() => {
    viewport.current?.display(faces);
  }, [mesh, faces]);
  if (error) return <p role="alert">3D preview unavailable: {error}</p>;
  return (
    <div className="region-viewport">
      <div className="region-tools" role="group" aria-label="Selection tools">
        {(['Add', 'Erase', 'Orbit'] as const).map((mode) => (
          <button type="button" key={mode} aria-pressed={tool === mode} onClick={() => setTool(mode)}>
            {mode}
          </button>
        ))}
        <button type="button" onClick={() => viewport.current?.fit()}>Fit</button>
        <button type="button" onClick={() => onChange('')}>Clear</button>
      </div>
      <div className="region-stage">
        <canvas
          ref={canvas}
          aria-label="3D triangle selection"
          style={{ cursor: tool === 'Orbit' ? 'grab' : 'crosshair' }}
          onPointerDownCapture={(event) => {
            if (tool === 'Orbit' || event.button !== 0 || !event.isPrimary) return;
            // Keep wheel zoom and right-drag pan on OrbitControls while drawing.
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            const start = { x: event.clientX - rect.left, y: event.clientY - rect.top };
            event.currentTarget.setPointerCapture(event.pointerId);
            setDrag({ pointer: event.pointerId, start, end: start });
          }}
          onPointerMove={(event) => {
            if (event.pointerId !== drag?.pointer) return;
            const rect = event.currentTarget.getBoundingClientRect();
            setDrag({ ...drag, end: { x: event.clientX - rect.left, y: event.clientY - rect.top } });
          }}
          onLostPointerCapture={() => setDrag(undefined)}
          onPointerUp={(event) => {
            if (event.pointerId !== drag?.pointer) return;
            setDrag(undefined);
            const rect = event.currentTarget.getBoundingClientRect();
            const end = { x: event.clientX - rect.left, y: event.clientY - rect.top };
            const next = new Set(faces);
            viewport.current?.pick(drag.start, end, (face) => {
              if (tool === 'Erase') next.delete(face);
              else next.add(face);
            });
            if (faces.size !== next.size) onChange(encodeTriangles(next), next);
          }}
        />
        {drag && (
          <div
            className="region-marquee"
            style={{
              left: Math.min(drag.start.x, drag.end.x),
              top: Math.min(drag.start.y, drag.end.y),
              width: Math.abs(drag.start.x - drag.end.x),
              height: Math.abs(drag.start.y - drag.end.y),
            }}
          />
        )}
      </div>
      <p>
        {tool === 'Orbit'
          ? 'Drag to rotate.'
          : 'Click one face or drag a box through both sides of the mesh.'}{' '}
        Scroll to zoom. Right-drag to pan.
      </p>
    </div>
  );
}
