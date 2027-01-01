import { createRoot } from 'react-dom/client';
import { BackgroundFX, type BgMood } from './components/BackgroundFX';
import { BrandGlyph, type GlyphName } from './components/BrandGlyph';
import '@fontsource-variable/space-grotesk/index.css';
import '@fontsource-variable/manrope/index.css';
import './styles/index.css';
import './styles/premium.css';
import './styles/background.css';

const MOODS: Array<{ mood: BgMood; title: string; where: string; copy: string }> = [
  { mood: 'aurora', title: 'Aurora', where: 'chat', copy: 'Violet and cyan ribbons drifting behind the conversation.' },
  { mood: 'nebula', title: 'Nebula', where: 'reverse-engineering lab', copy: 'A deeper field with a slow star drift for analysis work.' },
  { mood: 'grid', title: 'Grid', where: 'settings and usage', copy: 'A faint blueprint grid that pans, for configuration and numbers.' },
  { mood: 'ember', title: 'Ember', where: 'games and pilot', copy: 'Warmer magenta and amber light for the playful surfaces.' },
];

const GLYPHS: Array<{ name: GlyphName; label: string }> = [
  { name: 'mark', label: 'brand mark' },
  { name: 'spark', label: 'spark' },
  { name: 'ring', label: 'tic-tac-toe' },
  { name: 'disc', label: 'connect four' },
  { name: 'puzzle', label: '2048' },
];

function Page() {
  return (
    <div className="wrap">
      <h1>Background moods</h1>
      <p className="lede">One backdrop system, four atmospheres. All CSS gradients and transform-only motion: sharp at 4K, still under reduced motion.</p>
      <div className="grid">
        {MOODS.map((item) => (
          <section key={item.mood}>
            <p className="pane-label">
              <strong>{item.title}</strong>
              <span>{item.where}</span>
            </p>
            <div className="bg-preview-pane">
              <BackgroundFX theme="dark" mood={item.mood} />
              <div className="pane-copy">
                <b>{item.title}</b>
                <small>{item.copy}</small>
              </div>
            </div>
          </section>
        ))}
      </div>

      <h2 style={{ margin: '38px 0 4px', fontFamily: "'Space Grotesk', system-ui, sans-serif", fontSize: '1.15rem', letterSpacing: '-0.02em' }}>
        Custom icon set
      </h2>
      <p style={{ margin: '0 0 18px', color: '#d7b29c', fontSize: '0.875rem' }}>
        Drawn on one 24px grid to replace the emoji the app used as UI icons.
      </p>
      <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap' }}>
        {GLYPHS.map((glyph) => (
          <div
            key={glyph.name}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '8px',
              width: '128px',
              padding: '16px 10px 12px',
              borderRadius: '18px',
              background: 'rgba(12, 17, 34, 0.72)',
              border: '1px solid rgba(240, 191, 163, 0.2)',
            }}
          >
            <BrandGlyph name={glyph.name} size={40} />
            <small style={{ color: '#c89578', fontSize: '0.75rem' }}>{glyph.label}</small>
          </div>
        ))}
      </div>
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
