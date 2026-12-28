import { Modal } from './Modal';
import { useApp } from '../store';
import type { I18nKey } from '../i18n';

const ROWS: Array<{ keys: string[]; label: I18nKey }> = [
  { keys: ['Enter'], label: 'shortcuts.send' },
  { keys: ['Shift', 'Enter'], label: 'shortcuts.newline' },
  { keys: ['Ctrl', 'N'], label: 'shortcuts.newChat' },
  { keys: ['Ctrl', 'K'], label: 'shortcuts.search' },
  { keys: ['Ctrl', 'B'], label: 'shortcuts.sidebar' },
  { keys: ['Ctrl', 'L'], label: 'shortcuts.live' },
  { keys: ['Alt', '1…8'], label: 'shortcuts.views' },
  { keys: ['?'], label: 'shortcuts.help' },
  { keys: ['Esc'], label: 'shortcuts.close' },
];

export function ShortcutsModal() {
  const t = useApp((s) => s.t);
  const open = useApp((s) => s.shortcutsOpen);
  const setOpen = useApp((s) => s.setShortcutsOpen);
  if (!open) return null;
  return (
    <Modal title={t('shortcuts.title')} onClose={() => setOpen(false)} size="md">
      <div className="shortcuts-list">
        {ROWS.map((row) => (
          <div key={row.label} className="shortcut-row">
            <span>{t(row.label)}</span>
            <span className="shortcut-keys">
              {row.keys.map((k, i) => (
                <kbd key={k} className="kbd">
                  {k}
                  {i < row.keys.length - 1 ? ' +' : ''}
                </kbd>
              ))}
            </span>
          </div>
        ))}
      </div>
    </Modal>
  );
}
