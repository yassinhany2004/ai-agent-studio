import { useCallback, useEffect, useRef, useState } from 'react';
import { Monitor, X } from 'lucide-react';
import { useApp } from '../store';

/**
 * The agent's live screen.
 *
 * Frames arrive over the same SSE transport the terminal uses; the browser
 * itself runs at the hosted provider, not in this container. Clicking the frame
 * sends the click to that remote page, so watching and taking over are the same
 * surface.
 */

interface Props {
  agentId: string;
  agentName: string;
}

export function AgentScreen({ agentId, agentName }: Props) {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);
  const [open, setOpen] = useState(false);
  const [frame, setFrame] = useState<string>('');
  const [state, setState] = useState<'idle' | 'connecting' | 'live' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [takeover, setTakeover] = useState(false);
  const esRef = useRef<EventSource | null>(null);

  const stop = useCallback(() => {
    esRef.current?.close();
    esRef.current = null;
    setState('idle');
    setFrame('');
    void fetch(`/api/agents/${agentId}/screen/close`, { method: 'POST' });
  }, [agentId]);

  const start = useCallback(() => {
    setState('connecting');
    setMessage('');
    const es = new EventSource(`/api/agents/${agentId}/screen/stream`);
    esRef.current = es;
    es.addEventListener('ready', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data);
        setExpiresAt(typeof data.expiresAt === 'number' ? data.expiresAt : null);
      } catch {
        /* header only */
      }
      setState('live');
    });
    es.addEventListener('frame', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data);
        if (data?.d) setFrame(data.d);
      } catch {
        /* skip malformed frame */
      }
    });
    es.addEventListener('error', (ev) => {
      const raw = (ev as MessageEvent).data;
      if (typeof raw === 'string' && raw.length > 2) {
        try {
          setMessage(JSON.parse(raw).message || '');
        } catch {
          setMessage('');
        }
      }
      setState('error');
      es.close();
      esRef.current = null;
    });
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) setState('error');
    };
  }, [agentId]);

  useEffect(() => () => esRef.current?.close(), []);

  const click = async (e: React.MouseEvent<HTMLImageElement>) => {
    if (!takeover) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 1280;
    const y = ((e.clientY - rect.top) / rect.height) * 800;
    await fetch(`/api/agents/${agentId}/screen/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'click', x, y }),
    });
    await fetch(`/api/agents/${agentId}/screen/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'release', x, y }),
    });
  };

  const remaining = expiresAt ? Math.max(0, Math.round((expiresAt - Date.now()) / 60000)) : null;

  return (
    <section>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <h3 style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, color: 'var(--text-dim)', margin: 0 }}>
          {L('Screen', 'الشاشة')}
        </h3>
        {state === 'live' && remaining !== null && (
          <span style={{ fontSize: 10, color: 'var(--text-dim)' }}>
            {L(`${remaining} min left`, `باقٍ ${remaining} دقيقة`)}
          </span>
        )}
        <span style={{ flex: 1 }} />
        {!open && (
          <button
            className="btn btn-outline btn-xs"
            onClick={() => {
              setOpen(true);
              start();
            }}
          >
            <Monitor size={12} /> {L('Open screen', 'فتح الشاشة')}
          </button>
        )}
        {open && (
          <>
            <label style={{ fontSize: 11, color: 'var(--text-dim)', display: 'flex', gap: 4, alignItems: 'center' }}>
              <input type="checkbox" checked={takeover} onChange={(e) => setTakeover(e.target.checked)} />
              {L('take over', 'تحكّم')}
            </label>
            <button
              className="btn btn-ghost btn-xs"
              onClick={() => {
                setOpen(false);
                stop();
              }}
            >
              <X size={12} /> {L('Close', 'إغلاق')}
            </button>
          </>
        )}
      </div>

      {open && (
        <div style={{ background: 'var(--surface-2)', borderRadius: 10, padding: 8 }}>
          {state === 'connecting' && (
            <p className="hint" style={{ margin: 0 }}>{L('Starting the agent browser…', 'جارٍ تشغيل متصفح الوكيل…')}</p>
          )}
          {state === 'error' && (
            <div style={{ fontSize: 12 }}>
              <p style={{ margin: '0 0 6px', color: 'var(--text-dim)' }}>
                {message || L('The screen stopped.', 'توقفت الشاشة.')}
              </p>
              <button className="btn btn-outline btn-xs" onClick={() => start()}>
                {L('Reconnect', 'إعادة الاتصال')}
              </button>
            </div>
          )}
          {frame && (
            <img
              src={`data:image/jpeg;base64,${frame}`}
              alt={`${agentName} screen`}
              onClick={click}
              style={{
                width: '100%',
                borderRadius: 8,
                display: 'block',
                cursor: takeover ? 'crosshair' : 'default',
                border: takeover ? '1px solid var(--accent)' : '1px solid transparent',
              }}
            />
          )}
          {state === 'live' && !frame && <p className="hint" style={{ margin: 0 }}>{L('Waiting for the first frame…', 'بانتظار أول إطار…')}</p>}
        </div>
      )}
    </section>
  );
}
