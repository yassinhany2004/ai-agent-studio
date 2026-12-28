import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import HoloScene from './components/mascot/HoloScene';
import PipScene from './components/mascot/PipScene';
import '@fontsource-variable/space-grotesk/index.css';
import '@fontsource-variable/manrope/index.css';
import './styles/index.css';
import './styles/premium.css';

/**
 * Internal design harness: renders both mascot directions side by side in the
 * idle and working states so they can be compared on one screen.
 */
function ComparePage() {
  const [poke, setPoke] = useState(0);
  const columns: Array<{ key: 'idle' | 'waiting'; label: string; note: string }> = [
    { key: 'idle', label: 'Idle', note: 'resting, blinking, looking around' },
    { key: 'waiting', label: 'App waiting', note: 'the app is working / loading' },
  ];

  return (
    <div className="mascot-compare">
      <header>
        <h1>Mascot directions</h1>
        <p>Two character directions, each rendered in the idle state and the working state.</p>
      </header>

      {[
        { name: 'A — HALO', sub: 'holographic assistant', Scene: HoloScene },
        { name: 'B — PIP', sub: 'expressive companion', Scene: PipScene },
      ].map(({ name, sub, Scene }) => (
        <section key={name} className="mascot-compare-row">
          <div className="mascot-compare-title">
            <h2>{name}</h2>
            <span>{sub}</span>
          </div>
          <div className="mascot-compare-cells">
            {columns.map((col) => (
              <figure key={col.key}>
                <div className="mascot-compare-stage" onClick={() => setPoke((n) => n + 1)}>
                  <Scene key={`${name}-${col.key}-${poke}`} size={300} mood={col.key} />
                </div>
                <figcaption>
                  <strong>{col.label}</strong>
                  <span>{col.note}</span>
                </figcaption>
              </figure>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<ComparePage />);
