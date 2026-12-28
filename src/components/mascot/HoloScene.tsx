import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { createStage } from './stage';
import { BrandGlyph } from '../BrandGlyph';

export interface MascotSceneProps {
  size?: number;
  interactive?: boolean;
  className?: string;
  onPoke?: () => void;
  /** 'waiting' is the app-is-working state: the character reacts to it. */
  mood?: 'idle' | 'waiting';
}

/**
 * Direction A — "HALO", a holographic assistant.
 * A faceted projection core with a scan ring, orbiting data shards and a
 * banded face that emits a waveform while the app is working.
 */
export default function HoloScene({ size = 220, interactive = true, className = '', onPoke, mood = 'idle' }: MascotSceneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pokeRef = useRef<(() => void) | null>(null);
  const moodRef = useRef(mood);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    pokeRef.current = onPoke || null;
  }, [onPoke]);

  useEffect(() => {
    moodRef.current = mood;
  }, [mood]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let stage: ReturnType<typeof createStage>;
    try {
      stage = createStage(container, { fov: 34, z: 6.6, portraitZ: 7.1 });
    } catch {
      setFailed(true);
      return;
    }
    const { scene, camera, renderer, onFrame, dispose, reduced } = stage;

    scene.add(new THREE.HemisphereLight(0x9fd8ff, 0x1a1040, 1.1));
    const rimCyan = new THREE.PointLight(0x22d3ee, 26, 14, 2);
    rimCyan.position.set(2.8, 1.6, 3.2);
    scene.add(rimCyan);
    const rimViolet = new THREE.PointLight(0x8b5cf6, 24, 14, 2);
    rimViolet.position.set(-3, -1.2, 2.4);
    scene.add(rimViolet);

    // --- core -----------------------------------------------------------
    const root = new THREE.Group();
    scene.add(root);

    const core = new THREE.Group();
    root.add(core);

    const coreMat = new THREE.MeshStandardMaterial({
      color: 0x6fe7ff,
      emissive: 0x22d3ee,
      emissiveIntensity: 0.55,
      metalness: 0.6,
      roughness: 0.25,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    const coreMesh = new THREE.Mesh(new THREE.IcosahedronGeometry(0.92, 1), coreMat);
    core.add(coreMesh);

    const edgeMat = new THREE.LineBasicMaterial({ color: 0x8ef2ff, transparent: true, opacity: 0.85 });
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.IcosahedronGeometry(0.92, 1)), edgeMat);
    core.add(edges);

    const glowMat = new THREE.MeshBasicMaterial({
      color: 0x22d3ee,
      transparent: true,
      opacity: 0.5,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const glow = new THREE.Mesh(new THREE.SphereGeometry(0.42, 24, 18), glowMat);
    core.add(glow);

    // --- face: two eye slits and a waveform mouth -----------------------
    const face = new THREE.Group();
    face.position.set(0, 0.06, 0.78);
    core.add(face);

    const eyeMat = new THREE.MeshBasicMaterial({
      color: 0xd8feff,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const eyeGeo = new THREE.CapsuleGeometry(0.035, 0.2, 4, 8);
    const leftEye = new THREE.Mesh(eyeGeo, eyeMat);
    leftEye.rotation.z = Math.PI / 2;
    leftEye.position.set(-0.22, 0.1, 0);
    face.add(leftEye);
    const rightEye = new THREE.Mesh(eyeGeo, eyeMat);
    rightEye.rotation.z = Math.PI / 2;
    rightEye.position.set(0.22, 0.1, 0);
    face.add(rightEye);

    const bars: THREE.Mesh[] = [];
    const barMat = new THREE.MeshBasicMaterial({
      color: 0x9df6ff,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    for (let i = 0; i < 5; i += 1) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.09, 0.02), barMat);
      bar.position.set((i - 2) * 0.075, -0.14, 0);
      bars.push(bar);
      face.add(bar);
    }

    // --- scan ring that sweeps the core ---------------------------------
    const scanMat = new THREE.MeshBasicMaterial({
      color: 0x67e8f9,
      transparent: true,
      opacity: 0.55,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const scanRing = new THREE.Mesh(new THREE.TorusGeometry(1.12, 0.008, 8, 90), scanMat);
    scanRing.rotation.x = Math.PI / 2;
    root.add(scanRing);

    // --- ground halo + data shards --------------------------------------
    const haloMat = new THREE.MeshBasicMaterial({
      color: 0x8b74ff,
      transparent: true,
      opacity: 0.4,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const halo = new THREE.Mesh(new THREE.TorusGeometry(1.42, 0.006, 8, 110), haloMat);
    halo.rotation.x = Math.PI / 2.1;
    halo.position.y = -1.15;
    root.add(halo);

    const shardMat = new THREE.MeshBasicMaterial({
      color: 0xa5f3fc,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const shardGeo = new THREE.TetrahedronGeometry(0.075, 0);
    const shards = Array.from({ length: 9 }, (_, i) => {
      const mesh = new THREE.Mesh(shardGeo, shardMat.clone());
      mesh.userData.angle = (i / 9) * Math.PI * 2;
      mesh.userData.radius = 1.35 + (i % 3) * 0.18;
      mesh.userData.tilt = (i % 2 === 0 ? 1 : -1) * (0.4 + (i % 4) * 0.12);
      mesh.userData.speed = 0.32 + (i % 5) * 0.05;
      root.add(mesh);
      return mesh;
    });

    // --- interaction + animation ----------------------------------------
    let pointerX = 0;
    let pointerY = 0;
    let smoothX = 0;
    let smoothY = 0;
    let pokeUntil = 0;
    let waiting = 0;
    let blinkUntil = 0;

    const onPointerMove = (event: PointerEvent) => {
      if (!interactive) return;
      pointerX = (event.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      pointerY = (event.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
    };
    const onPointerDown = () => {
      if (!interactive) return;
      pokeUntil = performance.now() + 900;
      pokeRef.current?.();
    };
    if (interactive) {
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      renderer.domElement.addEventListener('pointerdown', onPointerDown);
    }

    onFrame((timeMs, dt) => {
      const t = timeMs * 0.001;
      const target = moodRef.current === 'waiting' ? 1 : 0;
      waiting += (target - waiting) * Math.min(1, dt * 3.2);
      smoothX += (pointerX - smoothX) * Math.min(1, dt * 4);
      smoothY += (pointerY - smoothY) * Math.min(1, dt * 4);
      const excited = timeMs < pokeUntil;

      // levitation and presence
      root.position.y = Math.sin(t * 1.1) * 0.07 + 0.05;
      root.rotation.y = smoothX * 0.28 + Math.sin(t * 0.35) * 0.06;
      root.rotation.x = smoothY * 0.08;

      // core spin: faster and tighter while the app is working
      core.rotation.y = t * (0.22 + waiting * 0.5);
      core.rotation.x = Math.sin(t * 0.42) * 0.12;
      const pulse = 0.5 + Math.sin(t * (1.6 + waiting * 2.4)) * 0.12 + waiting * 0.18;
      coreMat.opacity = 0.3 + pulse * 0.16 + (excited ? 0.12 : 0);
      coreMat.emissiveIntensity = 0.5 + pulse * 0.5;
      glowMat.opacity = 0.32 + pulse * 0.32;
      glow.scale.setScalar(0.9 + Math.sin(t * 2.1) * 0.06 + waiting * 0.1);
      edgeMat.opacity = 0.7 + Math.sin(t * 2.6) * 0.1;

      // holographic flicker: rare, short, and never while reduced motion
      const flicker = reduced ? 1 : Math.sin(t * 37.7) > 0.995 ? 0.72 : 1;
      coreMesh.scale.setScalar(flicker);

      // scan ring sweeps top to bottom
      const sweep = ((t * (0.35 + waiting * 0.55)) % 1) * 2 - 1;
      scanRing.position.y = sweep * 1.05;
      scanRing.scale.setScalar(1 - Math.abs(sweep) * 0.16);
      scanMat.opacity = 0.24 + (1 - Math.abs(sweep)) * 0.4;

      // eyes: slow blink, narrow while working
      if (timeMs > blinkUntil && Math.sin(t * 0.7) > 0.985) blinkUntil = timeMs + 140;
      const blink = timeMs < blinkUntil ? 0.12 : 1;
      leftEye.scale.y = blink * (1 - waiting * 0.35);
      rightEye.scale.y = blink * (1 - waiting * 0.35);
      face.position.x = smoothX * 0.05;
      face.position.y = 0.06 - smoothY * 0.03;

      // waveform mouth: alive, and clearly "speaking" while waiting
      bars.forEach((bar, i) => {
        const phase = t * (2.4 + waiting * 4.2) + i * 0.8;
        const amp = 0.5 + waiting * 1.5 + (excited ? 0.8 : 0);
        bar.scale.y = 0.5 + Math.abs(Math.sin(phase)) * amp;
        barMat.opacity = 0.55 + waiting * 0.35;
      });

      // halo + shards
      halo.rotation.z = t * 0.3;
      haloMat.opacity = 0.22 + waiting * 0.24;
      for (const shard of shards) {
        const angle = (shard.userData.angle as number) + t * (shard.userData.speed as number) * (1 + waiting * 1.6);
        const radius = shard.userData.radius as number;
        const tilt = shard.userData.tilt as number;
        shard.position.set(Math.cos(angle) * radius, Math.sin(angle * 1.3) * 0.7 * tilt, Math.sin(angle) * radius * 0.6);
        shard.rotation.x = t * 1.1;
        shard.rotation.y = t * 0.8;
        const depthFade = 0.45 + (shard.position.z + 1.2) / 2.4 * 0.55;
        (shard.material as THREE.MeshBasicMaterial).opacity = depthFade;
        shard.scale.setScalar(0.8 + Math.sin(t * 2.4 + angle) * 0.16 + waiting * 0.1);
      }

      camera.lookAt(0, 0, 0);
      renderer.render(scene, camera);
    });

    return () => {
      if (interactive) {
        window.removeEventListener('pointermove', onPointerMove);
        renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      }
      dispose();
    };
  }, [interactive]);

  return (
    <div
      ref={containerRef}
      className={`mascot3d ${failed ? 'is-fallback' : ''} ${className}`.trim()}
      style={{ width: size, height: size }}
      role="img"
      aria-label="Holographic AI assistant mascot"
    >
      {failed && <BrandGlyph name="spark" size={Math.round(size * 0.46)} className="mascot3d-glyph" />}
    </div>
  );
}
