import { Component, Suspense, lazy, type ComponentType, type ReactNode } from 'react';
import { BrandGlyph } from './BrandGlyph';
import type { MascotSceneProps } from './mascot/HoloScene';

export type MascotVariant = 'pip' | 'holo' | 'classic' | 'robot';

export interface AiMascot3DProps extends MascotSceneProps {
  /** Which character direction to render. */
  variant?: MascotVariant;
}

export type { MascotSceneProps };

// Three.js is heavy (~550 kB minified), so the scene is loaded on demand.
// The tiny orb placeholder occupies the exact same box and keeps layout stable.
const scenes: Record<MascotVariant, () => Promise<{ default: ComponentType<MascotSceneProps> }>> = {
  pip: () => import('./mascot/PipScene'),
  holo: () => import('./mascot/HoloScene'),
  classic: () => import('./AiMascot3DScene') as unknown as Promise<{ default: ComponentType<MascotSceneProps> }>,
  // A real GLB character (CC0) rather than a primitive build.
  robot: () => import('./mascot/RobotScene') as unknown as Promise<{ default: ComponentType<MascotSceneProps> }>,
};

function EmojiFallback({ size, className }: { size: number; className: string }) {
  return (
    <div
      className={`mascot3d is-fallback ${className}`.trim()}
      style={{ width: size, height: size }}
      role="img"
      aria-label="Friendly AI robot mascot"
    >
      <BrandGlyph name="mark" size={Math.round(size * 0.46)} className="mascot3d-glyph" />
    </div>
  );
}

/** Keeps a failed WebGL/chunk load from taking down the whole application. */
class MascotErrorBoundary extends Component<
  { size: number; className: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    /* decorative element: keep the rest of the UI alive */
  }

  render() {
    if (this.state.failed) {
      return <EmojiFallback size={this.props.size} className={this.props.className} />;
    }
    return this.props.children;
  }
}

export function AiMascot3D({ variant = 'pip', size = 220, className = '', ...rest }: AiMascot3DProps) {
  const Scene = lazy(scenes[variant] ?? scenes.pip);
  return (
    <MascotErrorBoundary size={size} className={className}>
      <Suspense
        fallback={
          <div
            className={`mascot3d mascot3d-loading ${className}`.trim()}
            style={{ width: size, height: size }}
            aria-hidden="true"
          >
            <span className="mascot3d-orb" />
          </div>
        }
      >
        <Scene size={size} className={className} {...rest} />
      </Suspense>
    </MascotErrorBoundary>
  );
}
