import { Gamepad2, MessageSquare, MonitorSmartphone, Puzzle, ScanSearch, Settings, UsersRound } from 'lucide-react';
import { useApp, type View } from '../store';
import { cx } from '../lib/format';
import type { I18nKey } from '../i18n';

const ITEMS: Array<{ view: View; icon: typeof MessageSquare; key: I18nKey }> = [
  { view: 'chat', icon: MessageSquare, key: 'nav.chat' },
  { view: 're', icon: ScanSearch, key: 'nav.re' },
  { view: 'skills', icon: Puzzle, key: 'nav.skills' },
  { view: 'games', icon: Gamepad2, key: 'nav.games' },
  { view: 'pilot', icon: MonitorSmartphone, key: 'nav.pilot' },
  { view: 'settings', icon: Settings, key: 'nav.settings' },
];

export function BottomNav() {
  const view = useApp((s) => s.view);
  const setView = useApp((s) => s.setView);
  const t = useApp((s) => s.t);
  const liveActive = useApp((s) => s.live.active);
  return (
    <nav className="bottom-nav" aria-label={t('nav.more')}>
      {ITEMS.map((item) => {
        const Icon = item.icon;
        const active = view === item.view || (item.view === 'settings' && (view === 'usage' || view === 'personas'));
        return (
          <button
            key={item.view}
            type="button"
            className={cx('bottom-nav-item', active && 'active')}
            onClick={() => setView(item.view)}
            aria-current={active ? 'page' : undefined}
          >
            <span className="bottom-nav-icon">
              <Icon size={20} />
              {item.view === 'chat' && liveActive && <span className="live-pip nav-pip" />}
            </span>
            <span>{t(item.key)}</span>
          </button>
        );
      })}
    </nav>
  );
}
