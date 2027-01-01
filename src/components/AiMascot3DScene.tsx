import { BrandGlyph } from './BrandGlyph';
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';

export interface AiMascot3DProps {
  /** Rendered height/width in CSS pixels. */
  size?: number;
  /** Whether pointer movement tilts the character and clicks make it jump. */
  interactive?: boolean;
  className?: string;
  /** Called when the mascot is poked. */
  onPoke?: () => void;
}

function disposeObject(root: THREE.Object3D) {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(material)) material.forEach((m) => m.dispose());
    else if (material) material.dispose();
  });
}

/**
 * A tiny friendly robot built from primitives in Three.js. Rendered with a
 * transparent canvas so the page's aurora background shows through.
 */
export default function AiMascot3DScene({ size = 220, interactive = true, className = '', onPoke }: AiMascot3DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pokeRef = useRef<(() => void) | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    pokeRef.current = onPoke || null;
  }, [onPoke]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'high-performance' });
    } catch {
      setFailed(true);
      return;
    }

    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.18;

    const canvas = renderer.domElement;
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    container.appendChild(canvas);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(33, 1, 0.1, 40);
    camera.position.set(0, 0.25, 7.6);
    camera.lookAt(0, -0.02, 0);

    // ------------------------------------------------------------------
    // Studio environment — a tiny gradient cube used as a pre-filtered
    // environment map. This is what gives the clearcoat shell and the visor
    // real specular reflections (volume) instead of a flat gradient.
    // ------------------------------------------------------------------
    const envCanvas = document.createElement('canvas');
    envCanvas.width = 256;
    envCanvas.height = 128;
    const envCtx = envCanvas.getContext('2d');
    let envRT: THREE.WebGLRenderTarget | null = null;
    if (envCtx) {
      const grad = envCtx.createLinearGradient(0, 0, 0, envCanvas.height);
      grad.addColorStop(0, '#efbc9e');
      grad.addColorStop(0.42, '#864c2a');
      grad.addColorStop(0.72, '#141a33');
      grad.addColorStop(1, '#05070f');
      envCtx.fillStyle = grad;
      envCtx.fillRect(0, 0, envCanvas.width, envCanvas.height);
      const glows: Array<[number, number, number, string]> = [
        [56, 40, 58, 'rgba(231, 152, 107, 0.95)'],
        [196, 52, 46, 'rgba(34, 211, 238, 0.85)'],
        [128, 96, 40, 'rgba(244, 114, 182, 0.7)'],
        [18, 78, 34, 'rgba(255, 255, 255, 0.55)'],
      ];
      for (const [x, y, r, color] of glows) {
        const halo = envCtx.createRadialGradient(x, y, 0, x, y, r);
        halo.addColorStop(0, color);
        halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
        envCtx.fillStyle = halo;
        envCtx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      const envTexture = new THREE.CanvasTexture(envCanvas);
      envTexture.mapping = THREE.EquirectangularReflectionMapping;
      envTexture.colorSpace = THREE.SRGBColorSpace;
      const pmrem = new THREE.PMREMGenerator(renderer);
      envRT = pmrem.fromEquirectangular(envTexture);
      scene.environment = envRT.texture;
      scene.environmentIntensity = 0.75;
      envTexture.dispose();
      pmrem.dispose();
    }

    // ------------------------------------------------------------------
    // Lights — pearl key light with violet / cyan / pink rims.
    // ------------------------------------------------------------------
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x2a1b5e, 1.6);
    scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 3.1);
    key.position.set(3.5, 5, 6);
    scene.add(key);

    const violet = new THREE.PointLight(0x8b5cf6, 32, 14, 2);
    violet.position.set(-3.4, 1.5, 3.2);
    scene.add(violet);

    const cyan = new THREE.PointLight(0x22d3ee, 26, 14, 2);
    cyan.position.set(3.3, -1.2, 2.6);
    scene.add(cyan);

    const pink = new THREE.PointLight(0xf472b6, 16, 12, 2);
    pink.position.set(0.5, -2.6, 2.2);
    scene.add(pink);

    // ------------------------------------------------------------------
    // Materials
    // ------------------------------------------------------------------
    const shellMat = new THREE.MeshPhysicalMaterial({
      color: 0xeef4ff,
      roughness: 0.24,
      metalness: 0.08,
      clearcoat: 1,
      clearcoatRoughness: 0.16,
      sheen: 1,
      sheenColor: new THREE.Color(0xa5b4fc),
      sheenRoughness: 0.5,
    });
    const bodyMat = new THREE.MeshPhysicalMaterial({
      color: 0x7c6cff,
      roughness: 0.26,
      metalness: 0.18,
      clearcoat: 1,
      clearcoatRoughness: 0.2,
      sheen: 0.8,
      sheenColor: new THREE.Color(0x67e8f9),
    });
    const visorMat = new THREE.MeshPhysicalMaterial({
      color: 0x0a1024,
      roughness: 0.12,
      metalness: 0.35,
      clearcoat: 1,
      clearcoatRoughness: 0.08,
    });
    const earMat = new THREE.MeshStandardMaterial({
      color: 0x6d5dfc,
      roughness: 0.28,
      metalness: 0.4,
      emissive: 0x3b2bb8,
      emissiveIntensity: 0.55,
    });
    const metalMat = new THREE.MeshStandardMaterial({
      color: 0xc7d2fe,
      roughness: 0.25,
      metalness: 0.85,
    });
    const eyeMat = new THREE.MeshStandardMaterial({
      color: 0xa5f3fc,
      emissive: 0x22d3ee,
      emissiveIntensity: 2.4,
      roughness: 0.2,
      metalness: 0.1,
    });
    const whiteGlow = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const cheekMat = new THREE.MeshBasicMaterial({
      color: 0xfb7185,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
    });
    const smileMat = new THREE.MeshStandardMaterial({
      color: 0xfda4af,
      emissive: 0xfb7185,
      emissiveIntensity: 1.1,
      roughness: 0.3,
    });
    const orbMat = new THREE.MeshStandardMaterial({
      color: 0xf9a8d4,
      emissive: 0xf472b6,
      emissiveIntensity: 2.2,
      roughness: 0.2,
    });
    const cyanGlowMat = new THREE.MeshStandardMaterial({
      color: 0x99f6e4,
      emissive: 0x22d3ee,
      emissiveIntensity: 2.1,
      roughness: 0.25,
    });
    const amberGlowMat = new THREE.MeshStandardMaterial({
      color: 0xfde68a,
      emissive: 0xfbbf24,
      emissiveIntensity: 2,
      roughness: 0.25,
    });
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xa5b4fc,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    const ringMat2 = new THREE.MeshBasicMaterial({
      color: 0x67e8f9,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
    });

    // ------------------------------------------------------------------
    // Character
    // ------------------------------------------------------------------
    const root = new THREE.Group();
    scene.add(root);

    const mascot = new THREE.Group();
    root.add(mascot);

    // Torso
    const body = new THREE.Mesh(new THREE.SphereGeometry(0.62, 36, 28), bodyMat);
    body.scale.set(0.96, 0.82, 0.72);
    body.position.set(0, -1.02, -0.1);
    mascot.add(body);

    const badge = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.035, 12, 40), cyanGlowMat);
    badge.position.set(0, -0.98, 0.42);
    mascot.add(badge);

    const badgeCore = new THREE.Mesh(new THREE.SphereGeometry(0.075, 20, 16), amberGlowMat);
    badgeCore.position.set(0, -0.98, 0.43);
    mascot.add(badgeCore);

    // Arms
    const armGeo = new THREE.SphereGeometry(0.2, 24, 18);
    const leftArm = new THREE.Mesh(armGeo, bodyMat);
    leftArm.position.set(-0.74, -0.9, 0.1);
    leftArm.scale.set(0.95, 1.12, 0.9);
    mascot.add(leftArm);

    const rightArm = new THREE.Mesh(armGeo, bodyMat);
    rightArm.position.set(0.74, -0.9, 0.1);
    rightArm.scale.set(0.95, 1.12, 0.9);
    mascot.add(rightArm);

    // Head
    const head = new THREE.Group();
    head.position.set(0, 0.34, 0);
    mascot.add(head);

    const headMesh = new THREE.Mesh(new THREE.SphereGeometry(1.08, 48, 36), shellMat);
    headMesh.scale.set(1.06, 0.96, 0.92);
    head.add(headMesh);

    const visor = new THREE.Mesh(new THREE.SphereGeometry(0.86, 40, 28), visorMat);
    visor.scale.set(0.96, 0.66, 0.42);
    visor.position.set(0, -0.04, 0.6);
    head.add(visor);

    // Eyes (flattened glowing ovals inside the visor)
    const eyes = new THREE.Group();
    eyes.position.set(0, 0.03, 0);
    head.add(eyes);

    const eyeGeo = new THREE.SphereGeometry(0.108, 24, 18);
    for (const side of [-1, 1]) {
      const eye = new THREE.Mesh(eyeGeo, eyeMat);
      eye.position.set(side * 0.26, 0, 0.945);
      eye.scale.set(1, 1.32, 0.56);
      eyes.add(eye);

      const glint = new THREE.Mesh(new THREE.SphereGeometry(0.034, 12, 10), whiteGlow);
      glint.position.set(side * 0.26 + 0.038, 0.05, 1.01);
      eyes.add(glint);
    }

    // Cheeks
    for (const side of [-1, 1]) {
      const cheek = new THREE.Mesh(new THREE.SphereGeometry(0.105, 16, 12), cheekMat);
      cheek.position.set(side * 0.47, -0.16, 0.9);
      cheek.scale.set(1.2, 0.55, 0.2);
      head.add(cheek);
    }

    // Smile (lower half torus)
    const smile = new THREE.Mesh(new THREE.TorusGeometry(0.145, 0.03, 10, 32, Math.PI), smileMat);
    smile.rotation.z = Math.PI;
    smile.position.set(0, -0.2, 0.975);
    head.add(smile);

    // Headphones / ears
    for (const side of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.27, 0.16, 32), earMat);
      ear.rotation.z = Math.PI / 2;
      ear.position.set(side * 1.1, 0.02, -0.02);
      head.add(ear);

      const earRing = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.042, 12, 32), cyanGlowMat);
      earRing.rotation.y = Math.PI / 2;
      earRing.position.set(side * 1.19, 0.02, -0.02);
      head.add(earRing);
    }

    // Antenna
    const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.045, 0.44, 16), metalMat);
    antenna.position.set(0, 1.24, 0);
    head.add(antenna);

    const antennaBase = new THREE.Mesh(new THREE.TorusGeometry(0.12, 0.03, 10, 24), earMat);
    antennaBase.rotation.x = Math.PI / 2;
    antennaBase.position.set(0, 1.04, 0);
    head.add(antennaBase);

    const orb = new THREE.Mesh(new THREE.SphereGeometry(0.135, 24, 20), orbMat);
    orb.position.set(0, 1.55, 0);
    head.add(orb);

    const orbHalo = new THREE.Mesh(
      new THREE.TorusGeometry(0.22, 0.016, 8, 32),
      new THREE.MeshBasicMaterial({ color: 0xf472b6, transparent: true, opacity: 0.75 }),
    );
    orbHalo.position.copy(orb.position);
    head.add(orbHalo);

    // Orbit rings + tiny planets
    const orbits = new THREE.Group();
    orbits.position.set(0, 0.15, -0.15);
    mascot.add(orbits);

    const ringA = new THREE.Mesh(new THREE.TorusGeometry(1.78, 0.017, 12, 120), ringMat);
    ringA.rotation.x = 1.12;
    ringA.rotation.y = 0.16;
    orbits.add(ringA);

    const ringB = new THREE.Mesh(new THREE.TorusGeometry(2.08, 0.011, 12, 120), ringMat2);
    ringB.rotation.x = 1.32;
    ringB.rotation.y = -0.34;
    orbits.add(ringB);

    const planets = [
      { mesh: new THREE.Mesh(new THREE.SphereGeometry(0.085, 16, 12), cyanGlowMat), radius: 1.78, speed: 0.55, tilt: 1.12, offset: 0.3 },
      { mesh: new THREE.Mesh(new THREE.SphereGeometry(0.07, 16, 12), orbMat), radius: 1.78, speed: 0.55, tilt: 1.12, offset: 2.5 },
      { mesh: new THREE.Mesh(new THREE.SphereGeometry(0.06, 16, 12), amberGlowMat), radius: 2.08, speed: -0.38, tilt: 1.32, offset: 4.1 },
    ];
    for (const planet of planets) orbits.add(planet.mesh);

    // Sparkles
    const sparkleGeo = new THREE.OctahedronGeometry(0.075, 0);
    const sparkleMats = [cyanGlowMat, orbMat, amberGlowMat];
    const sparkles = Array.from({ length: 7 }, (_, i) => {
      const mesh = new THREE.Mesh(sparkleGeo, sparkleMats[i % sparkleMats.length]);
      const angle = (i / 7) * Math.PI * 2;
      const radius = 1.9 + (i % 3) * 0.22;
      mesh.position.set(Math.cos(angle) * radius, Math.sin(angle * 1.7) * 1.25, Math.sin(angle) * radius * 0.55);
      mesh.userData.baseY = mesh.position.y;
      mesh.userData.angle = angle;
      mesh.userData.radius = radius;
      mesh.userData.phase = i * 1.3;
      mascot.add(mesh);
      return mesh;
    });

    // ------------------------------------------------------------------
    // Animation state
    // ------------------------------------------------------------------
    let raf = 0;
    let last = 0;
    let running = true;
    let inView = true;
    let docVisible = document.visibilityState !== 'hidden';
    let pokeUntil = 0;
    let pointerX = 0;
    let pointerY = 0;
    let smoothX = 0;
    let smoothY = 0;
    let eyeScale = 1;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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
    const onVisibility = () => {
      docVisible = document.visibilityState !== 'hidden';
      last = 0;
    };

    const resize = () => {
      const rect = container.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      // Keep the character comfortably framed at any aspect ratio.
      camera.position.z = w < h ? 7.5 : 7.0;
      camera.updateProjectionMatrix();
    };

    const render = (timeMs: number) => {
      const t = timeMs * 0.001;
      smoothX += (pointerX - smoothX) * 0.055;
      smoothY += (pointerY - smoothY) * 0.055;
      const excited = timeMs < pokeUntil;

      const bob = Math.sin(t * 1.65) * 0.11;
      const hop = excited ? Math.abs(Math.sin((pokeUntil - timeMs) * 0.0105)) * 0.32 : 0;
      root.position.y = bob + hop + 0.08;
      root.rotation.z = Math.sin(t * 0.8) * 0.022;
      const breath = 1 + Math.sin(t * 1.15) * 0.014;
      mascot.scale.set(breath, 1 / breath, breath);
      mascot.rotation.y = smoothX * 0.34 + Math.sin(t * 0.42) * 0.07 + (excited ? (pokeUntil - timeMs) * 0.0045 : 0);
      mascot.rotation.x = smoothY * 0.11 + Math.sin(t * 0.63) * 0.018;
      head.rotation.z = Math.sin(t * 0.9) * 0.026 + smoothX * -0.07;

      // Waving arm + gentle idle sway
      rightArm.position.y = -0.9 + Math.sin(t * 2.1) * 0.045;
      rightArm.position.x = 0.74 + Math.sin(t * 2.1) * 0.035;
      rightArm.rotation.z = 0.25 + Math.sin(t * 2.1) * 0.25;
      leftArm.position.y = -0.9 + Math.sin(t * 1.7 + 1.2) * 0.03;

      // Blink roughly every 4 seconds
      const blinkCycle = t % 4.4;
      const wantBlink = excited ? 1.18 : blinkCycle > 4.26 ? 0.12 : blinkCycle > 4.18 ? 0.55 : 1;
      eyeScale += (wantBlink - eyeScale) * 0.42;
      eyes.scale.y = eyeScale;
      smile.scale.setScalar(excited ? 1.15 : 1 + Math.sin(t * 1.3) * 0.03);
      eyeMat.emissiveIntensity = 2.2 + Math.sin(t * 2.4) * 0.35 + (excited ? 1.2 : 0);

      // Antenna pulse + halo spin
      orb.position.y = 1.55 + Math.sin(t * 2.8) * 0.035;
      orbHalo.position.y = orb.position.y;
      orbHalo.rotation.x = t * 1.4;
      orbHalo.rotation.y = t * 1.1;
      orbHalo.scale.setScalar(1 + Math.sin(t * 3.2) * 0.08);
      orbMat.emissiveIntensity = 2.1 + Math.sin(t * 3.1) * 0.5;

      // Orbiting rings & planets
      ringA.rotation.z = t * 0.16;
      ringB.rotation.z = -t * 0.12;
      for (const planet of planets) {
        const a = t * planet.speed + planet.offset;
        const x = Math.cos(a) * planet.radius;
        const z = Math.sin(a) * planet.radius * Math.cos(planet.tilt);
        const y = Math.sin(a) * planet.radius * Math.sin(planet.tilt);
        planet.mesh.position.set(x, y, z);
      }

      // Sparkles drift and spin
      for (const sparkle of sparkles) {
        const angle = (sparkle.userData.angle as number) + t * 0.1;
        const radius = sparkle.userData.radius as number;
        sparkle.position.x = Math.cos(angle) * radius;
        sparkle.position.z = Math.sin(angle) * radius * 0.5 - 0.3;
        sparkle.position.y = (sparkle.userData.baseY as number) * 0.7 + Math.sin(t * 1.2 + (sparkle.userData.phase as number)) * 0.16;
        sparkle.rotation.x = t * 0.7 + (sparkle.userData.phase as number);
        sparkle.rotation.y = t * 0.5;
        const s = 0.8 + Math.sin(t * 2 + (sparkle.userData.phase as number)) * 0.22;
        sparkle.scale.setScalar(s);
      }

      violet.position.x = -3.4 + Math.sin(t * 0.5) * 0.5;
      cyan.position.y = -1.2 + Math.cos(t * 0.6) * 0.5;

      renderer.render(scene, camera);
    };

    const loop = (now: number) => {
      if (!running) return;
      last = now;
      if (docVisible && inView) render(now);
      raf = requestAnimationFrame(loop);
    };

    resize();
    const handleResize = () => {
      resize();
      if (reduced) render(1800);
    };
    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(container);

    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        inView = entries.some((entry) => entry.isIntersecting);
        last = 0;
      },
      { threshold: 0.02 },
    );
    intersectionObserver.observe(container);

    if (interactive) {
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      canvas.addEventListener('pointerdown', onPointerDown);
    }
    document.addEventListener('visibilitychange', onVisibility);

    if (reduced) render(1800);
    else raf = requestAnimationFrame(loop);

    return () => {
      running = false;
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      window.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('visibilitychange', onVisibility);
      disposeObject(scene);
      envRT?.dispose();
      renderer.dispose();
      if (canvas.parentElement === container) container.removeChild(canvas);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interactive]);

  return (
    <div
      ref={containerRef}
      className={`mascot3d ${failed ? 'is-fallback' : ''} ${className}`.trim()}
      style={{ width: size, height: size }}
      role="img"
      aria-label="Friendly 3D AI robot mascot"
    >
      {failed && <BrandGlyph name="mark" size={Math.round(size * 0.46)} className="mascot3d-glyph" />}
    </div>
  );
}
