import { createRoot } from 'react-dom/client';
import { BackgroundFX, type BgMood } from './components/BackgroundFX';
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
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
