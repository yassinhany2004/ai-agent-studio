import { useEffect, useRef } from 'react';
import * as THREE from 'three';

/**
 * A real 3D backdrop behind the interface: a slow field of faceted shards
 * floating in fog above a fading grid, with a drifting camera and a little
 * pointer parallax. It replaces the flat gradient layer whenever the device can
 * afford it.
 *
 * Cost control, in order of importance:
 * - two draw calls (one instanced mesh, one line grid) and about 5k triangles;
 * - pixel ratio capped (1.5 on desktop, 1.25 on phones) so fill rate, not
 *   geometry, never becomes the bottleneck on a high-DPI screen;
 * - the loop stops when the tab is hidden or the element leaves the viewport;
 * - prefers-reduced-motion or a missing WebGL context renders nothing at all
 *   and the flat CSS backdrop underneath stays in place.
 *
 * Frame timing is exposed on window.__bg3d for measurement.
 */

const SHARD_COUNT = 220;

function isReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function Background3D({ accentA, accentB }: { accentA: string; accentB: string }) {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (isReducedMotion()) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, powerPreference: 'high-performance' });
    } catch {
      return;
    }

    const dprCap = window.innerWidth <= 900 ? 1.25 : 1.5;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, dprCap));
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x05060a, 0.045);

    const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 90);
    camera.position.set(0, 1.1, 9);

    // ---- shards -----------------------------------------------------------
    const shardGeo = new THREE.IcosahedronGeometry(1, 0);
    const shardMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.5, depthWrite: false });
    const shards = new THREE.InstancedMesh(shardGeo, shardMat, SHARD_COUNT);
    shards.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    const colorA = new THREE.Color(accentA);
    const colorB = new THREE.Color(accentB);
    const seeds: Array<{ base: THREE.Vector3; scale: number; speed: number; phase: number; spin: THREE.Vector3 }> = [];
    const dummy = new THREE.Object3D();
    const tint = new THREE.Color();

    for (let i = 0; i < SHARD_COUNT; i++) {
      const base = new THREE.Vector3(
        (Math.random() - 0.5) * 34,
        (Math.random() - 0.35) * 18,
        -Math.random() * 46 - 4,
      );
      const scale = 0.09 + Math.random() * 0.34;
      seeds.push({
        base,
        scale,
        speed: 0.1 + Math.random() * 0.28,
        phase: Math.random() * Math.PI * 2,
        spin: new THREE.Vector3(Math.random() * 0.2, Math.random() * 0.24, Math.random() * 0.12),
      });
      tint.copy(colorA).lerp(colorB, Math.random());
      shards.setColorAt(i, tint);
    }
    if (shards.instanceColor) shards.instanceColor.needsUpdate = true;
    scene.add(shards);

    // ---- floor grid -------------------------------------------------------
    const grid = new THREE.GridHelper(120, 60, colorB.getHex(), colorA.getHex());
    const gridMat = grid.material as THREE.Material;
    gridMat.transparent = true;
    gridMat.opacity = 0.16;
    grid.position.set(0, -4.6, -18);
    scene.add(grid);

    // ---- motion -----------------------------------------------------------
    const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
    const onPointer = (e: PointerEvent) => {
      pointer.tx = (e.clientX / window.innerWidth - 0.5) * 2;
      pointer.ty = (e.clientY / window.innerHeight - 0.5) * 2;
    };
    window.addEventListener('pointermove', onPointer, { passive: true });

    let raf = 0;
    let last = performance.now();
    let running = false;
    const stats = { frames: 0, ms: 0, avgMs: 0, fps: 0 };
    (window as any).__bg3d = stats;

    const renderFrame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = now / 1000;

      pointer.x += (pointer.tx - pointer.x) * 0.04;
      pointer.y += (pointer.ty - pointer.y) * 0.04;

      // Slow drift, plus a few degrees of parallax from the pointer.
      camera.position.x = Math.sin(t * 0.045) * 1.6 + pointer.x * 0.9;
      camera.position.y = 1.1 + Math.sin(t * 0.06) * 0.35 - pointer.y * 0.5;
      camera.lookAt(pointer.x * 0.6, 0.4 - pointer.y * 0.3, -14);

      for (let i = 0; i < SHARD_COUNT; i++) {
        const s = seeds[i];
        dummy.position.set(
          s.base.x + Math.sin(t * s.speed + s.phase) * 0.9,
          s.base.y + Math.cos(t * s.speed * 0.8 + s.phase) * 0.7,
          s.base.z + Math.sin(t * s.speed * 0.5 + s.phase) * 1.4,
        );
        dummy.rotation.set(t * s.spin.x + s.phase, t * s.spin.y, t * s.spin.z);
        dummy.scale.setScalar(s.scale);
        dummy.updateMatrix();
        shards.setMatrixAt(i, dummy.matrix);
      }
      shards.instanceMatrix.needsUpdate = true;

      const start = performance.now();
      renderer.render(scene, camera);
      const cost = performance.now() - start;
      stats.frames += 1;
      stats.ms += cost;
      stats.avgMs = stats.ms / stats.frames;
      stats.fps = 1 / Math.max(0.0001, dt);
      void raf;
      void dt;
    };

    const loop = (now: number) => {
      if (!running) return;
      renderFrame(now);
      raf = requestAnimationFrame(loop);
    };

    const startLoop = () => {
      if (running) return;
      running = true;
      last = performance.now();
      raf = requestAnimationFrame(loop);
    };

    const stopLoop = () => {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };

    const onVisibility = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };
    document.addEventListener('visibilitychange', onVisibility);

    // Only draw while the backdrop is actually on screen.
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) startLoop();
        else stopLoop();
      }
    });
    io.observe(host);

    const onResize = () => {
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, window.innerWidth <= 900 ? 1.25 : 1.5));
      renderer.setSize(window.innerWidth, window.innerHeight, false);
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
    };
    window.addEventListener('resize', onResize);

    startLoop();

    return () => {
      stopLoop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pointermove', onPointer);
      window.removeEventListener('resize', onResize);
      io.disconnect();
      shardGeo.dispose();
      shardMat.dispose();
      shards.dispose();
      grid.geometry.dispose();
      gridMat.dispose();
      renderer.dispose();
      host.innerHTML = '';
      delete (window as any).__bg3d;
    };
  }, [accentA, accentB]);

  return <div ref={hostRef} className="bg3d" aria-hidden="true" />;
}
