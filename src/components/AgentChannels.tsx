import { useCallback, useEffect, useState } from 'react';
import { Send, X } from 'lucide-react';
import { useApp } from '../store';

/**
 * Where an agent can be reached from.
 *
 * An agent is not a page, so the app has to show the other doors onto it. Today
 * that is Telegram: the account shows a code, sends it to the bot once, and from
 * then on a message in that chat lands on the same conversation, the same memory
 * and the same workspace as this page. Nothing is copied between the two.
 *
 * The panel disappears when the server has no bot configured, rather than
 * offering a button that cannot work.
 */

interface LinkRow {
  id: string;
  linkedAt: number | null;
  chatId: string;
}

const dim: React.CSSProperties = { color: 'var(--text-dim)' };

export function AgentChannels({ agentId }: { agentId: string }) {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);
  const [enabled, setEnabled] = useState(false);
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/agents/${agentId}/channels`);
      if (!res.ok) return;
      const data = (await res.json()) as { telegram: { enabled: boolean } | null; channels: LinkRow[] };
      setEnabled(!!data.telegram?.enabled);
      setLinks(Array.isArray(data.channels) ? data.channels : []);
    } catch {
      /* the panel is optional: a failed read leaves it hidden */
    }
  }, [agentId]);

  useEffect(() => {
    void load();
  }, [load]);

  const requestCode = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${agentId}/channels/telegram/link`, { method: 'POST' });
      const data = (await res.json().catch(() => null)) as { code?: string; error?: string } | null;
      if (!res.ok || !data?.code) {
        setError(data?.error || L('Could not create a code.', 'مش قادر أعمل كود.'));
        return;
      }
      setCode(data.code);
    } finally {
      setBusy(false);
    }
  };

  const unlink = async (id: string) => {
    setBusy(true);
    try {
      await fetch(`/api/agents/${agentId}/channels/${id}`, { method: 'DELETE' });
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (!enabled) return null;

  return (
    <section>
      <h3 style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, ...dim, margin: '0 0 8px' }}>
        {L('Channels', 'القنوات')}
      </h3>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <Send size={13} style={dim} />
        <span style={{ fontSize: 12 }}>Telegram</span>
        <button className="btn btn-outline btn-xs" disabled={busy} onClick={() => void requestCode()}>
          {code ? L('New code', 'كود جديد') : L('Link a chat', 'اربط محادثة')}
        </button>
      </div>
      {code && (
        <div style={{ background: 'var(--surface-2)', borderRadius: 8, padding: '8px 10px', fontSize: 12, marginBottom: 8 }}>
          <div style={{ ...dim, marginBottom: 4 }}>
            {L('Send this to the bot in Telegram:', 'ابعت الكود ده للبوت على تيليجرام:')}
          </div>
          <code style={{ fontSize: 15, letterSpacing: 1.5 }}>/start {code}</code>
        </div>
      )}
      {error && (
        <div style={{ fontSize: 12, color: '#f87171', marginBottom: 8 }}>{error}</div>
      )}
      <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 6 }}>
        {links
          .filter((l) => l.chatId)
          .map((l) => (
            <li
              key={l.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                background: 'var(--surface-2)',
                borderRadius: 8,
                padding: '6px 8px',
                fontSize: 12,
              }}
            >
              <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>
                {L('chat', 'محادثة')} {l.chatId}
              </span>
              <button
                className="btn btn-ghost btn-xs"
                disabled={busy}
                onClick={() => void unlink(l.id)}
                aria-label={L('Unlink', 'فك الربط')}
              >
                <X size={13} />
              </button>
            </li>
          ))}
        {!links.filter((l) => l.chatId).length && (
          <li className="hint" style={{ fontSize: 12 }}>
            {L('No chat is linked to this agent yet.', 'مفيش محادثة مربوطة بالوكيل ده لسه.')}
          </li>
        )}
      </ul>
    </section>
  );
}
