import { useEffect, useRef } from 'react';
import type { Theme } from '../lib/dom';

interface Particle {
  x: number;
  y: number;
  radius: number;
  speedX: number;
  speedY: number;
  color: string;
  alpha: number;
  phase: number;
  twinkle: number;
}

interface ShootingStar {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
}

const DARK_COLORS = ['139, 92, 246', '34, 211, 238', '244, 114, 182', '251, 191, 36', '165, 180, 252'];
const LIGHT_COLORS = ['91, 91, 247', '8, 145, 178', '219, 39, 119', '217, 119, 6', '79, 70, 229'];

/**
 * Layered animated backdrop: aurora blobs, blueprint grid, drifting particles
 * and a subtle film-grain overlay. Pauses when hidden and respects reduced motion.
 */
export function BackgroundFX({ theme }: { theme: Theme }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const palette = theme === 'dark' ? DARK_COLORS : LIGHT_COLORS;
    let width = 0;
    let height = 0;
    let particles: Particle[] = [];
    let shootingStars: ShootingStar[] = [];
    let raf = 0;
    let last = 0;
    let nextStar = 2600;
    let running = true;
    let visible = document.visibilityState !== 'hidden';
    const pointer = { x: 0, y: 0 };
    const smooth = { x: 0, y: 0 };

    const random = (min: number, max: number) => min + Math.random() * (max - min);

    const seed = () => {
      const count = Math.min(70, Math.max(24, Math.round((width * height) / 30000)));
      particles = Array.from({ length: count }, () => {
        const radius = random(0.5, 2.1);
        return {
          x: Math.random() * width,
          y: Math.random() * height,
          radius,
          speedX: random(-0.014, 0.014),
          speedY: random(-0.03, -0.006),
          color: palette[Math.floor(Math.random() * palette.length)],
          alpha: random(0.22, 0.72),
          phase: Math.random() * Math.PI * 2,
          twinkle: random(0.6, 1.9),
        };
      });
    };

    const resize = () => {
      const rect = canvas.parentElement?.getBoundingClientRect();
      width = Math.max(1, Math.round(rect?.width || window.innerWidth));
      height = Math.max(1, Math.round(rect?.height || window.innerHeight));
      const dpr = Math.min(window.devicePixelRatio || 1, 1.6);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      seed();
      if (reduced) draw(0, performance.now());
    };

    const draw = (dt: number, now: number) => {
      ctx.clearRect(0, 0, width, height);

      smooth.x += (pointer.x - smooth.x) * 0.04;
      smooth.y += (pointer.y - smooth.y) * 0.04;

      for (const p of particles) {
        if (!reduced) {
          p.x += p.speedX * dt + Math.sin(now * 0.00012 + p.phase) * 0.015;
          p.y += p.speedY * dt;
          if (p.y < -12) {
            p.y = height + 12;
            p.x = Math.random() * width;
          }
          if (p.x < -12) p.x = width + 12;
          else if (p.x > width + 12) p.x = -12;
        }
        const twinkle = reduced ? 1 : 0.62 + Math.sin(now * 0.001 * p.twinkle + p.phase) * 0.38;
        const px = p.x + smooth.x * (p.radius * 6);
        const py = p.y + smooth.y * (p.radius * 6);
        const alpha = Math.max(0.05, p.alpha * twinkle);

        ctx.beginPath();
        ctx.fillStyle = `rgba(${p.color}, ${alpha * 0.28})`;
        ctx.arc(px, py, p.radius * 2.6, 0, Math.PI * 2);
        ctx.fill();

        ctx.beginPath();
        ctx.fillStyle = `rgba(${p.color}, ${alpha})`;
        ctx.arc(px, py, p.radius, 0, Math.PI * 2);
        ctx.fill();
      }

      if (!reduced) {
        nextStar -= dt;
        if (nextStar <= 0) {
          nextStar = random(2600, 6200);
          shootingStars.push({
            x: random(width * 0.15, width * 0.9),
            y: random(-40, height * 0.35),
            vx: random(-0.55, -0.32),
            vy: random(0.22, 0.4),
            life: 0,
            maxLife: random(620, 1050),
          });
        }
        shootingStars = shootingStars.filter((star) => {
          star.life += dt;
          star.x += star.vx * dt;
          star.y += star.vy * dt;
          const progress = star.life / star.maxLife;
          if (progress >= 1) return false;
          const fade = Math.sin(progress * Math.PI);
          const tailX = star.x - star.vx * 120;
          const tailY = star.y - star.vy * 120;
          const gradient = ctx.createLinearGradient(star.x, star.y, tailX, tailY);
          gradient.addColorStop(0, `rgba(255,255,255,${0.65 * fade})`);
          gradient.addColorStop(0.3, `rgba(125,211,252,${0.35 * fade})`);
          gradient.addColorStop(1, 'rgba(125,211,252,0)');
          ctx.strokeStyle = gradient;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(star.x, star.y);
          ctx.lineTo(tailX, tailY);
          ctx.stroke();
          return true;
        });
      }
    };

    const loop = (now: number) => {
      if (!running) return;
      const dt = last ? Math.min(now - last, 48) : 16;
      last = now;
      if (visible) draw(dt, now);
      raf = requestAnimationFrame(loop);
    };

    const onPointer = (event: PointerEvent) => {
      pointer.x = (event.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      pointer.y = (event.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
    };
    const onVisibility = () => {
      visible = document.visibilityState !== 'hidden';
      last = 0;
    };

    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointer, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    if (reduced) {
      draw(0, performance.now());
    } else {
      raf = requestAnimationFrame(loop);
    }

    return () => {
      running = false;
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [theme]);

  return (
    <div className="bg-fx" aria-hidden="true">
      <div className="bg-aurora">
        <span className="bg-blob blob-1" />
        <span className="bg-blob blob-2" />
        <span className="bg-blob blob-3" />
        <span className="bg-blob blob-4" />
      </div>
      <div className="bg-grid" />
      <canvas ref={canvasRef} className="bg-canvas" />
      <div className="bg-vignette" />
      <div className="bg-noise" />
    </div>
  );
}
