import { Component, Suspense, lazy, type ReactNode } from 'react';
import type { AiMascot3DProps } from './AiMascot3DScene';

export type { AiMascot3DProps };

// Three.js is heavy (~550 kB minified), so the scene is loaded on demand.
// The tiny orb placeholder occupies the exact same box and keeps layout stable.
const LazyScene = lazy(() => import('./AiMascot3DScene'));

function EmojiFallback({ size, className }: { size: number; className: string }) {
  return (
    <div
      className={`mascot3d is-fallback ${className}`.trim()}
      style={{ width: size, height: size }}
      role="img"
      aria-label="Friendly AI robot mascot"
    >
      <span className="mascot3d-emoji">🤖</span>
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

export function AiMascot3D(props: AiMascot3DProps) {
  const { size = 220, className = '' } = props;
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
        <LazyScene {...props} />
      </Suspense>
    </MascotErrorBoundary>
  );
}
