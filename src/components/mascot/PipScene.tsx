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
 * Direction B — "PIP", an expressive companion.
 * Soft pearl body, big eyes that look around and squint while the app is
 * working, squash-and-stretch breathing and a waving arm.
 */
export default function PipScene({ size = 220, interactive = true, className = '', onPoke, mood = 'idle' }: MascotSceneProps) {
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
      stage = createStage(container, { fov: 32, z: 7.2, portraitZ: 7.7, env: true, exposure: 1.2 });
    } catch {
      setFailed(true);
      return;
    }
    const { scene, camera, renderer, onFrame, dispose } = stage;

    scene.add(new THREE.HemisphereLight(0xdbeafe, 0x2a1b5e, 1.4));
    const key = new THREE.DirectionalLight(0xffffff, 2.6);
    key.position.set(3.2, 4.6, 5.4);
    scene.add(key);
    const violet = new THREE.PointLight(0x8b5cf6, 22, 14, 2);
    violet.position.set(-3.2, 1.4, 3);
    scene.add(violet);
    const cyan = new THREE.PointLight(0x22d3ee, 16, 14, 2);
    cyan.position.set(3.2, -1.4, 2.4);
    scene.add(cyan);

    const root = new THREE.Group();
    scene.add(root);
    const body = new THREE.Group();
    root.add(body);

    const shell = new THREE.MeshPhysicalMaterial({
      color: 0xf3f6ff,
      roughness: 0.22,
      metalness: 0.06,
      clearcoat: 1,
      clearcoatRoughness: 0.14,
      sheen: 1,
      sheenColor: new THREE.Color(0xb6c2ff),
      sheenRoughness: 0.45,
    });
    const accent = new THREE.MeshPhysicalMaterial({
      color: 0x7c6cff,
      roughness: 0.24,
      metalness: 0.2,
      clearcoat: 1,
      clearcoatRoughness: 0.18,
      sheen: 0.7,
      sheenColor: new THREE.Color(0x67e8f9),
    });

    // torso + arms + feet
    const torso = new THREE.Mesh(new THREE.SphereGeometry(0.62, 40, 30), accent);
    torso.scale.set(0.94, 0.86, 0.74);
    torso.position.set(0, -1.06, -0.06);
    body.add(torso);

    const chest = new THREE.Mesh(new THREE.TorusGeometry(0.15, 0.032, 12, 40), new THREE.MeshStandardMaterial({
      color: 0x99f6e4,
      emissive: 0x22d3ee,
      emissiveIntensity: 2,
      roughness: 0.25,
    }));
    chest.position.set(0, -1.02, 0.4);
    body.add(chest);

    const armGeo = new THREE.SphereGeometry(0.19, 26, 20);
    const leftArm = new THREE.Mesh(armGeo, accent);
    leftArm.position.set(-0.72, -0.94, 0.06);
    leftArm.scale.set(0.9, 1.1, 0.85);
    body.add(leftArm);
    const rightArm = new THREE.Mesh(armGeo, accent);
    rightArm.position.set(0.72, -0.94, 0.06);
    rightArm.scale.set(0.9, 1.1, 0.85);
    body.add(rightArm);

    const footGeo = new THREE.SphereGeometry(0.2, 24, 18);
    const leftFoot = new THREE.Mesh(footGeo, shell);
    leftFoot.position.set(-0.32, -1.6, 0.12);
    leftFoot.scale.set(1, 0.6, 1.1);
    body.add(leftFoot);
    const rightFoot = new THREE.Mesh(footGeo, shell);
    rightFoot.position.set(0.32, -1.6, 0.12);
    rightFoot.scale.set(1, 0.6, 1.1);
    body.add(rightFoot);

    // head
    const head = new THREE.Group();
    head.position.set(0, 0.32, 0);
    body.add(head);

    const skull = new THREE.Mesh(new THREE.SphereGeometry(1.02, 48, 36), shell);
    skull.scale.set(1.05, 0.97, 0.94);
    head.add(skull);

    // visor band
    const visor = new THREE.Mesh(new THREE.SphereGeometry(0.84, 40, 28), new THREE.MeshPhysicalMaterial({
      color: 0x0b1226,
      roughness: 0.1,
      metalness: 0.4,
      clearcoat: 1,
      clearcoatRoughness: 0.06,
    }));
    visor.scale.set(1.0, 0.52, 0.42);
    visor.position.set(0, -0.06, 0.58);
    head.add(visor);

    // eyes: white sclera, dark pupil, glowing iris
    const eyes = new THREE.Group();
    head.add(eyes);
    const eyeWhiteMat = new THREE.MeshStandardMaterial({ color: 0xf8fbff, roughness: 0.35, metalness: 0.05 });
    const pupilMat = new THREE.MeshStandardMaterial({ color: 0x0a1024, roughness: 0.25 });
    const irisMat = new THREE.MeshStandardMaterial({ color: 0x22d3ee, emissive: 0x22d3ee, emissiveIntensity: 1.4, roughness: 0.2 });

    const makeEye = (x: number) => {
      const group = new THREE.Group();
      group.position.set(x, 0.02, 0.78);
      const white = new THREE.Mesh(new THREE.SphereGeometry(0.235, 32, 24), eyeWhiteMat);
      white.scale.set(1, 1.08, 0.62);
      group.add(white);
      const iris = new THREE.Mesh(new THREE.SphereGeometry(0.105, 24, 18), irisMat);
      iris.scale.set(1, 1, 0.55);
      iris.position.set(0, 0, 0.115);
      group.add(iris);
      const pupil = new THREE.Mesh(new THREE.SphereGeometry(0.055, 20, 16), pupilMat);
      pupil.scale.set(1, 1, 0.6);
      pupil.position.set(0, 0, 0.15);
      group.add(pupil);
      const shine = new THREE.Mesh(new THREE.SphereGeometry(0.026, 14, 12), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      shine.position.set(0.055, 0.07, 0.165);
      group.add(shine);
      eyes.add(group);
      return { group, iris, pupil };
    };
    const leftEye = makeEye(-0.34);
    const rightEye = makeEye(0.34);

    // eyelids (spheres that scale down over the eye)
    const lidMat = new THREE.MeshPhysicalMaterial({ color: 0xf3f6ff, roughness: 0.25, metalness: 0.05, clearcoat: 1 });
    const makeLid = (x: number) => {
      const lid = new THREE.Mesh(new THREE.SphereGeometry(0.28, 28, 20), lidMat);
      lid.position.set(x, 0.02, 0.76);
      lid.scale.set(0.98, 0.02, 0.6);
      head.add(lid);
      return lid;
    };
    const leftLid = makeLid(-0.34);
    const rightLid = makeLid(0.34);

    // cheeks + smile
    const cheekMat = new THREE.MeshBasicMaterial({ color: 0xfb7185, transparent: true, opacity: 0.5, depthWrite: false });
    for (const x of [-0.58, 0.58]) {
      const cheek = new THREE.Mesh(new THREE.CircleGeometry(0.13, 24), cheekMat);
      cheek.position.set(x, -0.26, 0.72);
      cheek.rotation.y = x > 0 ? -0.62 : 0.62;
      head.add(cheek);
    }
    const smile = new THREE.Mesh(
      new THREE.TorusGeometry(0.17, 0.026, 10, 32, Math.PI),
      new THREE.MeshStandardMaterial({ color: 0xfda4af, emissive: 0xfb7185, emissiveIntensity: 1, roughness: 0.3 }),
    );
    smile.position.set(0, -0.3, 0.84);
    smile.rotation.z = Math.PI;
    smile.rotation.x = -0.32;
    head.add(smile);

    // antenna
    const antenna = new THREE.Group();
    antenna.position.set(0, 1.0, 0);
    head.add(antenna);
    const stalk = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.34, 10), new THREE.MeshStandardMaterial({ color: 0xc7d2fe, metalness: 0.8, roughness: 0.3 }));
    stalk.position.y = 0.17;
    antenna.add(stalk);
    const bulbMat = new THREE.MeshStandardMaterial({ color: 0xf9a8d4, emissive: 0xf472b6, emissiveIntensity: 2.2, roughness: 0.2 });
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.11, 20, 16), bulbMat);
    bulb.position.y = 0.38;
    antenna.add(bulb);

    let pointerX = 0;
    let pointerY = 0;
    let smoothX = 0;
    let smoothY = 0;
    let pokeUntil = 0;
    let waiting = 0;
    let lookX = 0;
    let lookY = 0;
    let nextSaccade = 0;
    let blinkUntil = 0;
    let lid = 0.02;

    const onPointerMove = (event: PointerEvent) => {
      if (!interactive) return;
      pointerX = (event.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      pointerY = (event.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
    };
    const onPointerDown = () => {
      if (!interactive) return;
      pokeUntil = performance.now() + 950;
      pokeRef.current?.();
    };
    if (interactive) {
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      renderer.domElement.addEventListener('pointerdown', onPointerDown);
    }

    onFrame((timeMs, dt) => {
      const t = timeMs * 0.001;
      const target = moodRef.current === 'waiting' ? 1 : 0;
      waiting += (target - waiting) * Math.min(1, dt * 3);
      smoothX += (pointerX - smoothX) * Math.min(1, dt * 4);
      smoothY += (pointerY - smoothY) * Math.min(1, dt * 4);
      const excited = timeMs < pokeUntil;

      // breathing: squash and stretch rather than a plain bob
      const breath = Math.sin(t * 1.35);
      const squash = 1 + breath * 0.022 + (excited ? 0.03 : 0);
      body.scale.set(1 / squash, squash, 1 / squash);
      const hop = excited ? Math.abs(Math.sin((pokeUntil - timeMs) * 0.011)) * 0.3 : 0;
      root.position.y = Math.sin(t * 1.1) * 0.045 + hop + 0.12;

      // head: follows the pointer a little, tilts while thinking
      const thinkTilt = waiting * Math.sin(t * 0.9) * 0.09;
      head.rotation.y = smoothX * 0.26 + Math.sin(t * 0.33) * 0.05;
      head.rotation.x = smoothY * 0.1;
      head.rotation.z = thinkTilt + Math.sin(t * 0.7) * 0.02;
      body.rotation.z = Math.sin(t * 0.55) * 0.018;

      // eyes: saccades when idle, fixed and narrowed when working
      if (timeMs > nextSaccade) {
        nextSaccade = timeMs + 900 + Math.random() * 1600;
        lookX = (Math.random() - 0.5) * (waiting > 0.5 ? 0.12 : 0.3);
        lookY = (Math.random() - 0.5) * 0.18;
      }
      const lookTargetX = waiting > 0.5 ? smoothX * 0.06 : lookX + smoothX * 0.12;
      const lookTargetY = waiting > 0.5 ? -0.06 : lookY + smoothY * 0.06;
      for (const eye of [leftEye, rightEye]) {
        eye.pupil.position.x += (lookTargetX - eye.pupil.position.x) * Math.min(1, dt * 9);
        eye.pupil.position.y += (lookTargetY - eye.pupil.position.y) * Math.min(1, dt * 9);
        eye.iris.position.x += (lookTargetX * 0.7 - eye.iris.position.x) * Math.min(1, dt * 9);
        eye.iris.position.y += (lookTargetY * 0.7 - eye.iris.position.y) * Math.min(1, dt * 9);
      }

      // blink, and a squint while waiting
      if (timeMs > blinkUntil && Math.sin(t * 0.62) > 0.982) blinkUntil = timeMs + 130;
      const blinking = timeMs < blinkUntil;
      const lidTarget = blinking ? 0.9 : 0.02 + waiting * 0.3;
      lid += (lidTarget - lid) * Math.min(1, dt * (blinking ? 26 : 7));
      leftLid.scale.y = lid;
      rightLid.scale.y = lid;
      irisMat.emissiveIntensity = 1.1 + waiting * 0.9 + Math.sin(t * 2.2) * 0.15;

      // mouth: a small happy bounce while working
      smile.scale.setScalar(1 + waiting * 0.16 + (excited ? 0.14 : 0));
      smile.position.y = -0.3 - waiting * 0.02;

      // waving arm, and both arms lift a little while waiting
      const wave = Math.sin(t * (1.7 + waiting * 1.1));
      rightArm.position.y = -0.94 + wave * 0.05 + waiting * 0.06;
      rightArm.position.x = 0.72 + wave * 0.03;
      rightArm.rotation.z = -0.15 - wave * 0.35 - waiting * 0.25;
      leftArm.position.y = -0.94 + Math.sin(t * 1.4 + 1.1) * 0.035 + waiting * 0.06;
      leftArm.rotation.z = 0.1 + waiting * 0.2;

      // feet tap when excited
      leftFoot.position.y = -1.6 + (excited ? Math.abs(Math.sin(t * 12)) * 0.05 : 0);
      rightFoot.position.y = -1.6 + (excited ? Math.abs(Math.sin(t * 12 + 1)) * 0.05 : 0);

      // antenna: pulses faster while waiting
      bulbMat.emissiveIntensity = 1.9 + Math.sin(t * (2.2 + waiting * 3)) * 0.6;
      antenna.rotation.z = Math.sin(t * 1.3) * 0.08 - smoothX * 0.1;
      chest.rotation.z = t * 0.4;
      (chest.material as THREE.MeshStandardMaterial).emissiveIntensity = 1.6 + waiting * 1.2;

      camera.lookAt(0, -0.1, 0);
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
      aria-label="Friendly expressive AI companion mascot"
    >
      {failed && <BrandGlyph name="mark" size={Math.round(size * 0.46)} className="mascot3d-glyph" />}
    </div>
  );
}
