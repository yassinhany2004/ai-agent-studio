import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, MonitorOff, MousePointerClick, RefreshCw } from 'lucide-react';
import { useActiveSession, useApp } from '../store';

/**
 * The agent's live screen inside a chat.
 *
 * The browser the agent drives runs at the hosted provider; this panel attaches
 * to that same session (one per chat, shared with the browser tools) and shows
 * its frames. When the agent closes the browser the panel says so instead of
 * leaving a stale picture on screen.
 */
export function ChatScreen() {
  const t = useApp((s) => s.t);
  const activeSession = useActiveSession();
  const autoFollow = useApp((s) => s.screenAutoFollow);
  const setAutoFollow = useApp((s) => s.setScreenAutoFollow);
  const [frame, setFrame] = useState('');
  const [state, setState] = useState<'idle' | 'connecting' | 'live' | 'closed' | 'error'>('idle');
  const [label, setLabel] = useState('');
  const [message, setMessage] = useState('');
  const [takeover, setTakeover] = useState(false);
  const esRef = useRef<EventSource | null>(null);
  const frameRef = useRef<HTMLImageElement | null>(null);

  const sessionId = activeSession?.id || '';

  const connect = useCallback(() => {
    if (!sessionId) return;
    esRef.current?.close();
    setState('connecting');
    setMessage('');
    const es = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/screen/stream`);
    esRef.current = es;
    es.addEventListener('ready', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data);
        setLabel(String(data.title || data.url || ''));
      } catch {
        /* header only */
      }
      setState('live');
    });
    es.addEventListener('frame', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data);
        if (data?.d) {
          setFrame(data.d);
          setState('live');
        }
      } catch {
        /* skip a malformed frame */
      }
    });
    es.addEventListener('error', () => {
      setState((prev) => (prev === 'live' ? 'closed' : 'error'));
      setFrame('');
      setMessage(t('screen.noBrowser'));
    });
    es.onerror = () => {
      setState((prev) => (prev === 'live' ? 'closed' : 'error'));
      setFrame('');
    };
  }, [sessionId, t]);

  useEffect(() => {
    if (!sessionId) return;
    // Ask first: a chat with no browser open should say so, not spin forever.
    let alive = true;
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}/screen`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!alive || !data) return;
        if (data.browser?.open) {
          setLabel(String(data.browser.title || data.browser.url || ''));
          connect();
        } else {
          setState('idle');
        }
      })
      .catch(() => {
        if (alive) setState('idle');
      });
    return () => {
      alive = false;
      esRef.current?.close();
      esRef.current = null;
    };
  }, [sessionId, connect]);

  // A fresh page (or a new run) re-attaches: the server sends browser_active.
  useEffect(() => {
    const unsub = useApp.subscribe((s, prev) => {
      if (!sessionId) return;
      if (s.live !== prev.live) {
        const evs = s.live.events;
        const last = evs[evs.length - 1];
        if (last?.type === 'browser_active') {
          setLabel(String(last.data?.title || last.data?.url || ''));
          if (!esRef.current) connect();
        }
        if (last?.type === 'browser_closed') {
          esRef.current?.close();
          esRef.current = null;
          setFrame('');
          setState('closed');
        }
      }
    });
    return unsub;
  }, [sessionId, connect]);

  const send = async (payload: Record<string, unknown>) => {
    if (!sessionId) return;
    await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/screen/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  };

  const framePoint = (e: React.MouseEvent<HTMLImageElement>) => {
    if (!takeover || !frameRef.current) return null;
    const rect = frameRef.current.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * 1280);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * 800);
    return { x, y };
  };

  if (!sessionId) return null;

  return (
    <div className="chat-screen">
      <div className="chat-screen-bar">
        <span className={state === 'live' ? 'conn-dot on' : 'conn-dot off'} />
        <span className="chat-screen-label" title={label}>
          {state === 'live' ? label || t('screen.live') : state === 'closed' ? t('screen.closed') : state === 'connecting' ? t('screen.connecting') : t('screen.idle')}
        </span>
        <label className="chat-screen-toggle" title={t('screen.autoFollowHint')}>
          <input type="checkbox" checked={autoFollow} onChange={(e) => setAutoFollow(e.target.checked)} />
          {t('screen.autoFollow')}
        </label>
        <label className="chat-screen-toggle" title={t('screen.takeoverHint')}>
          <input type="checkbox" checked={takeover} onChange={(e) => setTakeover(e.target.checked)} />
          {t('screen.takeover')}
        </label>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => connect()} title={t('screen.reconnect')}>
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="chat-screen-body">
        {state === 'live' && frame && (
          <img
            ref={frameRef}
            className="chat-screen-frame"
            alt={label}
            src={`data:image/jpeg;base64,${frame}`}
            style={{ cursor: takeover ? 'crosshair' : 'default' }}
            onClick={(e) => {
              const point = framePoint(e);
              if (point) void send({ type: 'click', ...point });
            }}
          />
        )}
        {state === 'connecting' && (
          <div className="chat-screen-empty">
            <Loader2 size={18} className="spin" />
            <span>{t('screen.connecting')}</span>
          </div>
        )}
        {(state === 'idle' || state === 'closed' || state === 'error') && (
          <div className="chat-screen-empty">
            <MonitorOff size={20} />
            <div>
              <strong>{state === 'closed' ? t('screen.closed') : t('screen.idle')}</strong>
              <p>{state === 'closed' ? t('screen.closedHint') : message || t('screen.idleHint')}</p>
            </div>
          </div>
        )}
        {takeover && state === 'live' && (
          <div className="chat-screen-takeover">
            <MousePointerClick size={13} /> {t('screen.takeoverOn')}
          </div>
        )}
      </div>
    </div>
  );
}
