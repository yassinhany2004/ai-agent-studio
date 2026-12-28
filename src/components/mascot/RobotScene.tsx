import { BrandGlyph } from '../BrandGlyph';
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import type { MascotSceneProps } from './HoloScene';

/**
 * The studio companion, rendered from a real 3D model instead of primitives.
 *
 * The asset is RobotExpressive.glb (CC0 1.0, Tomas Laulhe / Quaternius, with
 * Don McCurdy's modifications) served from /models. It ships with a full
 * animation set, so the character idles, waves when poked and reacts while the
 * agent is working.
 *
 * Cost control: the GLB is fetched once and shared by every instance, the
 * render loop pauses when the canvas leaves the screen, and prefers-reduced-
 * motion renders a single still frame instead of animating.
 */

let gltfPromise: Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }> | null = null;

async function loadRobot() {
  if (!gltfPromise) {
    gltfPromise = (async () => {
      const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
      const loader = new GLTFLoader();
      const gltf = await loader.loadAsync('/models/RobotExpressive.glb');
      return { scene: gltf.scene as THREE.Group, animations: gltf.animations || [] };
    })().catch((err) => {
      gltfPromise = null;
      throw err;
    });
  }
  return gltfPromise;
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export default function RobotScene({ size = 220, interactive = true, className = '', onPoke, mood = 'idle' }: MascotSceneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const pokeRef = useRef<(() => void) | null>(onPoke || null);
  const waveRef = useRef<(() => void) | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    pokeRef.current = onPoke || null;
  }, [onPoke]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let raf = 0;
    let renderer: THREE.WebGLRenderer | null = null;

    const reduce = prefersReducedMotion();

    (async () => {
      let loaded: { scene: THREE.Group; animations: THREE.AnimationClip[] };
      try {
        loaded = await loadRobot();
      } catch {
        if (!disposed) setFailed(true);
        return;
      }
      if (disposed) return;

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
      camera.position.set(0, 1.35, 4.6);
      camera.lookAt(0, 1.05, 0);

      // Soft key + rim, so the model reads on a dark and a light backdrop.
      const key = new THREE.DirectionalLight(0xffffff, 2.1);
      key.position.set(2.4, 4, 3);
      const rim = new THREE.DirectionalLight(0x9db4ff, 1.1);
      rim.position.set(-3, 2, -2.5);
      scene.add(key, rim);
      scene.add(new THREE.AmbientLight(0xffffff, 0.85));

      // Each instance gets its own copy so two avatars never share a skeleton.
      const model = loaded.scene.clone(true);
      model.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.castShadow = false;
          mesh.receiveShadow = false;
          const mat = mesh.material as THREE.MeshStandardMaterial;
          if (mat && 'envMapIntensity' in mat) mat.envMapIntensity = 0.8;
        }
      });
      scene.add(model);

      const mixer = new THREE.AnimationMixer(model);
      const clips = loaded.animations;
      const findClip = (name: string) => clips.find((c) => c.name.toLowerCase() === name.toLowerCase());
      const idle = findClip('Idle') || clips[0];
      const wave = findClip('Wave') || findClip('ThumbsUp');
      let idleAction: THREE.AnimationAction | null = idle ? mixer.clipAction(idle) : null;
      idleAction?.play();

      waveRef.current = () => {
        if (!wave || reduce) return;
        const action = mixer.clipAction(wave);
        action.reset();
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = true;
        action.play();
        window.setTimeout(() => {
          action.stop();
          idleAction?.reset().play();
        }, Math.min(2400, wave.duration * 1000));
      };

      try {
        renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
      } catch {
        setFailed(true);
        return;
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(size, size, false);
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      host.innerHTML = '';
      host.appendChild(renderer.domElement);

      const clock = new THREE.Clock();
      const frame = () => {
        if (disposed) return;
        raf = requestAnimationFrame(frame);
        const dt = clock.getDelta();
        mixer.update(dt);
        renderer!.render(scene, camera);
      };

      // A still frame is enough when motion is unwelcome.
      if (reduce) {
        mixer.update(0.4);
        renderer.render(scene, camera);
      } else {
        frame();
      }

      // Stop drawing when the avatar is off screen.
      const io = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            if (!reduce && !raf) frame();
          } else if (raf) {
            cancelAnimationFrame(raf);
            raf = 0;
          }
        }
      });
      io.observe(host);

      const onResize = () => {
        if (!renderer) return;
        renderer.setSize(size, size, false);
        renderer.render(scene, camera);
      };
      window.addEventListener('resize', onResize);

      (host as any).__cleanup = () => {
        io.disconnect();
        window.removeEventListener('resize', onResize);
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
      };
    })();

    return () => {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      try {
        (host as any).__cleanup?.();
      } catch {
        /* ignore */
      }
      waveRef.current = null;
      renderer?.dispose();
      host.innerHTML = '';
    };
  }, [size, mood]);

  // A slow turn toward the pointer: cheap, and it makes the character feel alive.
  useEffect(() => {
    if (!interactive) return;
    const host = hostRef.current;
    if (!host) return;
    const onMove = (e: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      const dx = (e.clientX - (rect.left + rect.width / 2)) / rect.width;
      host.style.setProperty('--robot-tilt', `${Math.max(-1, Math.min(1, dx)) * 6}deg`);
    };
    host.addEventListener('pointermove', onMove);
    return () => host.removeEventListener('pointermove', onMove);
  }, [interactive]);

  if (failed) {
    return (
      <div className={`robot-scene is-fallback ${className}`.trim()} style={{ width: size, height: size }} aria-hidden="true">
        <BrandGlyph name="mark" size={Math.round(size * 0.46)} className="robot-scene-glyph" />
      </div>
    );
  }

  return (
    <div
      ref={hostRef}
      className={`robot-scene ${className}`.trim()}
      style={{ width: size, height: size, transform: 'rotateY(var(--robot-tilt, 0deg))' }}
      onClick={() => {
        waveRef.current?.();
        pokeRef.current?.();
      }}
      role="img"
      aria-label="Robo, the studio companion"
    />
  );
}
