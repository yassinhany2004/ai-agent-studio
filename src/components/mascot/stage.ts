import * as THREE from 'three';

/**
 * Shared plumbing for the mascot scenes: renderer, camera, resize handling,
 * visibility / viewport pausing and the frame loop. Each character only has to
 * describe its geometry and its per-frame motion.
 */
export interface Stage {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  reduced: boolean;
  onFrame: (cb: (t: number, dt: number) => void) => void;
  dispose: () => void;
}

export interface StageOptions {
  fov?: number;
  z?: number;
  portraitZ?: number;
  env?: boolean;
  exposure?: number;
}

/** A tiny gradient "studio" used as a pre-filtered environment map. */
function buildEnvironment(renderer: THREE.WebGLRenderer, scene: THREE.Scene): THREE.WebGLRenderTarget | null {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
  grad.addColorStop(0, '#f2c6ac');
  grad.addColorStop(0.42, '#864c2a');
  grad.addColorStop(0.72, '#131a33');
  grad.addColorStop(1, '#05070f');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const glows: Array<[number, number, number, string]> = [
    [56, 40, 58, 'rgba(231, 152, 107, 0.95)'],
    [196, 52, 46, 'rgba(34, 211, 238, 0.85)'],
    [128, 96, 40, 'rgba(244, 114, 182, 0.7)'],
    [18, 78, 34, 'rgba(255, 255, 255, 0.55)'],
  ];
  for (const [x, y, r, color] of glows) {
    const halo = ctx.createRadialGradient(x, y, 0, x, y, r);
    halo.addColorStop(0, color);
    halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = halo;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const target = pmrem.fromEquirectangular(texture);
  scene.environment = target.texture;
  scene.environmentIntensity = 0.8;
  texture.dispose();
  pmrem.dispose();
  return target;
}

function disposeTree(root: THREE.Object3D) {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(material)) material.forEach((m) => m.dispose());
    else if (material) material.dispose();
  });
}

export function createStage(container: HTMLElement, options: StageOptions = {}): Stage {
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'high-performance' });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = options.exposure ?? 1.15;

  const canvas = renderer.domElement;
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  container.appendChild(canvas);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(options.fov ?? 32, 1, 0.1, 60);
  camera.position.set(0, 0, options.z ?? 7);
  camera.lookAt(0, 0, 0);

  const envTarget = options.env ? buildEnvironment(renderer, scene) : null;

  const resize = () => {
    const rect = container.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.position.z = w < h ? options.portraitZ ?? (options.z ?? 7) * 1.07 : options.z ?? 7;
    camera.updateProjectionMatrix();
  };

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);

  let inView = true;
  const intersectionObserver = new IntersectionObserver(
    (entries) => {
      inView = entries.some((entry) => entry.isIntersecting);
    },
    { threshold: 0.02 },
  );
  intersectionObserver.observe(container);

  let docVisible = document.visibilityState !== 'hidden';
  const onVisibility = () => {
    docVisible = document.visibilityState !== 'hidden';
  };
  document.addEventListener('visibilitychange', onVisibility);

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let frame: ((t: number, dt: number) => void) | null = null;
  let running = true;
  let raf = 0;
  let last = 0;

  const loop = (now: number) => {
    if (!running) return;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
    last = now;
    if (docVisible && inView && frame) frame(now, dt);
    raf = requestAnimationFrame(loop);
  };

  resize();

  return {
    scene,
    camera,
    renderer,
    reduced,
    onFrame(cb) {
      frame = cb;
      if (reduced) cb(1600, 1 / 60);
      else if (!raf) raf = requestAnimationFrame(loop);
    },
    dispose() {
      running = false;
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      disposeTree(scene);
      envTarget?.dispose();
      renderer.dispose();
      if (canvas.parentElement === container) container.removeChild(canvas);
    },
  };
}
