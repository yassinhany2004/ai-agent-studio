import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import { useApp } from '../store';
import { formatRelative } from '../lib/format';

/**
 * The agent's trail.
 *
 * The Live Screen shows what an agent is doing while it happens, and closes
 * with the tab. This is the record: one row per tool call the agent made, what
 * it was asked to do, whether a person approved it, and how it ended. It is the
 * half of computer use that makes it auditable afterwards, which is the idea
 * worth taking from NOCA: propose, approve, act, and keep the receipt.
 *
 * Arguments are shown as the server kept them - a short digest, never a payload
 * and never a secret.
 */

interface ActionRow {
  id: string;
  runId?: string;
  tool: string;
  kind: string;
  argsDigest: string;
  status: 'denied' | 'awaiting_approval' | 'running' | 'done' | 'failed' | 'skipped' | string;
  approvedBy?: string;
  outputDigest?: string;
  durationMs: number;
  createdAt: number;
}

interface Props {
  agentId: string;
}

const STATUS_COLOR: Record<string, string> = {
  done: 'var(--accent)',
  running: '#3b82f6',
  awaiting_approval: '#f59e0b',
  denied: '#ef4444',
  failed: '#ef4444',
  skipped: 'var(--text-dim)',
};

const dim: React.CSSProperties = { color: 'var(--text-dim)' };

export function AgentTrail({ agentId }: Props) {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);
  const [rows, setRows] = useState<ActionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await fetch(`/api/agents/${agentId}/actions?limit=60`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { actions?: ActionRow[] };
        setRows(body.actions || []);
        setError('');
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [agentId],
  );

  useEffect(() => {
    void load();
    // A running agent writes rows while the panel is open; a slow poll keeps the
    // trail honest without opening a second stream.
    const timer = window.setInterval(() => void load(true), 15000);
    return () => window.clearInterval(timer);
  }, [load]);

  return (
    <section>
      <h3
        style={{
          fontSize: 11,
          textTransform: 'uppercase',
          letterSpacing: 0.6,
          ...dim,
          margin: '0 0 8px',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <ShieldCheck size={12} />
        {L('Trail', 'السجل')}
        <button
          className="btn btn-ghost btn-xs"
          style={{ marginInlineStart: 'auto' }}
          onClick={() => void load()}
          aria-label={L('Refresh', 'تحديث')}
        >
          <RefreshCw size={12} />
        </button>
      </h3>

      {loading && <div className="hint">{L('Loading…', 'جارٍ التحميل…')}</div>}
      {!loading && error && <div className="hint">{L('Could not load the trail: ', 'تعذّر تحميل السجل: ')}{error}</div>}
      {!loading && !error && !rows.length && (
        <div className="hint">{L('Nothing done yet. Every tool call lands here.', 'لا يوجد شيء بعد. كل استدعاء أداة يُسجَّل هنا.')}</div>
      )}

      <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
        {rows.map((r) => (
          <li
            key={r.id}
            style={{ background: 'var(--surface-2)', borderRadius: 8, padding: '6px 8px', fontSize: 12, display: 'grid', gap: 3 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontFamily: 'var(--mono, monospace)' }}>{r.tool}</span>
              <span
                style={{
                  border: `1px solid ${STATUS_COLOR[r.status] || 'var(--border)'}`,
                  color: STATUS_COLOR[r.status] || undefined,
                  borderRadius: 999,
                  padding: '0 7px',
                  fontSize: 10,
                }}
              >
                {r.status}
              </span>
              <span style={{ ...dim, fontSize: 11 }}>{r.kind}</span>
              {r.approvedBy && <span style={{ ...dim, fontSize: 11 }}>· {r.approvedBy}</span>}
              <span style={{ ...dim, fontSize: 11, marginInlineStart: 'auto' }}>
                {r.durationMs ? `${r.durationMs} ms` : formatRelative(r.createdAt, lang)}
              </span>
            </div>
            {r.argsDigest && (
              <div style={{ ...dim, fontSize: 11, fontFamily: 'var(--mono, monospace)', wordBreak: 'break-all' }}>{r.argsDigest}</div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
