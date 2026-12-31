import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Copy, Loader2, MonitorOff, MousePointerClick, RefreshCw, Smartphone } from 'lucide-react';
import { useActiveSession, useApp } from '../store';
import { Modal } from './Modal';

/**
 * The agent's live screen inside a chat.
 *
 * The browser the agent drives runs at the hosted provider; this panel attaches
 * to that same session (one per chat, shared with the browser tools) and shows
 * its frames. When the agent closes the browser the panel says so instead of
 * leaving a stale picture on screen.
 *
 * Two things keep this usable on a weak phone:
 * 1. The frame is painted straight into the <img> inside requestAnimationFrame,
 *    never through React state. A slow device skips frames instead of queueing
 *    a re-render for each one.
 * 2. The stream is requested at a profile (low / medium / high) that starts from
 *    what the device reports and then steps with the measured bitrate the
 *    server sends back. The server does the throttling; this panel just tells it
 *    which profile it wants by reconnecting.
 */

type Profile = 'low' | 'medium' | 'high';
const PROFILES: Profile[] = ['low', 'medium', 'high'];

interface Stats {
  fps: number;
  kbps: number;
  profile: string;
  encoding?: string;
  viewers?: number;
  dropped?: number;
}

function deviceProfile(): Profile {
  if (typeof navigator === 'undefined') return 'medium';
  const conn = (navigator as any).connection || {};
  const effective = String(conn.effectiveType || '');
  const memory = Number((navigator as any).deviceMemory || 4);
  const cores = Number(navigator.hardwareConcurrency || 4);
  if (effective === 'slow-2g' || effective === '2g' || effective === '3g') return 'low';
  if (memory <= 2 || cores <= 2) return 'low';
  return 'medium';
}

/** The link on the address the browser is actually using, not the one the API saw. */
function pairUrlFor(code: string, fromServer: string): string {
  if (!code) return fromServer;
  // Only an ordinary web origin is trusted here: inside a webview with a
  // file:// or a custom scheme the server's own link is the better answer.
  const origin = window.location.origin;
  if (!/^https?:\/\//i.test(origin)) return fromServer;
  try {
    return new URL(`/p/${encodeURIComponent(code)}`, origin).toString();
  } catch {
    return fromServer;
  }
}

/**
 * The link, cut into the part that may wrap (the host) and the part that may
 * not (the code). A person reading it off the screen must see the six digits
 * together, so only the origin is allowed to break.
 */
function splitPairUrl(url: string): { origin: string; path: string } {
  try {
    const parsed = new URL(url, window.location.origin);
    return { origin: parsed.origin, path: parsed.pathname + parsed.search };
  } catch {
    return { origin: '', path: url };
  }
}

export function ChatScreen() {
  const t = useApp((s) => s.t);
  const activeSession = useActiveSession();
  const autoFollow = useApp((s) => s.screenAutoFollow);
  const setAutoFollow = useApp((s) => s.setScreenAutoFollow);
  const [state, setState] = useState<'idle' | 'connecting' | 'live' | 'closed' | 'error'>('idle');
  const [label, setLabel] = useState('');
  const [message, setMessage] = useState('');
  const [takeover, setTakeover] = useState(false);
  const [stats, setStats] = useState<Stats | null>(null);
  const [profile, setProfile] = useState<Profile>(() => deviceProfile());
  const [autoQuality, setAutoQuality] = useState(true);
  const [pair, setPair] = useState<{ code: string; url: string; expiresAt: number; control: boolean } | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  // The server's answer about that code: has a phone opened it, and is it still checking in.
  const [pairLink, setPairLink] = useState<{ paired: boolean; connected: boolean; device: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const esRef = useRef<EventSource | null>(null);
  const frameRef = useRef<HTMLImageElement | null>(null);
  const pendingRef = useRef<string>('');
  const rafRef = useRef<number>(0);
  const retryRef = useRef<number>(0);
  const retryTimer = useRef<number>(0);
  const profileRef = useRef<Profile>(profile);
  const autoRef = useRef<boolean>(true);
  const unmounted = useRef(false);

  const sessionId = activeSession?.id || '';

  profileRef.current = profile;
  autoRef.current = autoQuality;

  const paint = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = 0;
      const data = pendingRef.current;
      if (!data || !frameRef.current) return;
      pendingRef.current = '';
      frameRef.current.src = `data:image/jpeg;base64,${data}`;
    });
  }, []);

  const connect = useCallback(
    (next?: Profile) => {
      if (!sessionId) return;
      const wanted = next || profileRef.current;
      esRef.current?.close();
      setState('connecting');
      setMessage('');
      const es = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/screen/stream?profile=${wanted}`);
      esRef.current = es;
      es.addEventListener('ready', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data);
          setLabel(String(data.title || data.url || ''));
        } catch {
          /* header only */
        }
        retryRef.current = 0;
        setState('live');
      });
      es.addEventListener('frame', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data);
          if (data?.d) {
            pendingRef.current = data.d;
            if (document.hidden) return;
            paint();
          }
        } catch {
          /* skip a malformed frame */
        }
      });
      es.addEventListener('stats', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as Stats;
          setStats(data);
          if (!autoRef.current) return;
          const idx = PROFILES.indexOf(profileRef.current);
          const heavy = data.kbps > 320 || (data.dropped || 0) > 40;
          const light = data.kbps > 0 && data.kbps < 90 && data.fps >= 3;
          if (heavy && idx > 0) {
            const lower = PROFILES[idx - 1];
            profileRef.current = lower;
            setProfile(lower);
            connect(lower);
          } else if (light && idx < PROFILES.length - 1) {
            const higher = PROFILES[idx + 1];
            profileRef.current = higher;
            setProfile(higher);
            connect(higher);
          }
        } catch {
          /* ignore a bad stats line */
        }
      });
      es.addEventListener('closed', (ev) => {
        let reason = '';
        try {
          reason = JSON.parse((ev as MessageEvent).data)?.reason || '';
        } catch {
          /* ignore */
        }
        es.close();
        esRef.current = null;
        pendingRef.current = '';
        setStats(null);
        if (reason === 'no_browser' || reason === 'The agent closed the browser.') {
          setState('closed');
        } else {
          setState('closed');
        }
      });
      es.onerror = () => {
        if (unmounted.current) return;
        es.close();
        esRef.current = null;
        // Reconnect with a backoff instead of spinning: the browser may simply
        // not be open yet, and the panel says so after a few tries.
        retryRef.current += 1;
        if (retryRef.current > 6) {
          setState('closed');
          setMessage(t('screen.noBrowser'));
          return;
        }
        const wait = Math.min(12_000, 900 * retryRef.current);
        setState('connecting');
        window.clearTimeout(retryTimer.current);
        retryTimer.current = window.setTimeout(() => {
          if (!unmounted.current) connect();
        }, wait);
      };
    },
    [sessionId, t, paint],
  );

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      window.clearTimeout(retryTimer.current);
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
      esRef.current?.close();
      esRef.current = null;
    };
  }, []);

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
          pendingRef.current = '';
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

  useEffect(() => {
    if (!sessionId || (!pair && !pairLink?.paired)) {
      if (!pair) setPairLink(null);
      return;
    }
    let stopped = false;
    const read = async () => {
      try {
        const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/pair`, { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (stopped) return;
        setPairLink({
          paired: !!data.paired,
          connected: !!data.connected,
          device: String(data.device || ''),
        });
      } catch {
        /* keep the last answer; the next tick asks again */
      }
    };
    void read();
    const timer = setInterval(() => void read(), 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [pair, sessionId]);

  // The dialog is a step, not a destination: once the phone is in, it closes
  // itself and the chat shows the connected state in its toolbar.
  useEffect(() => {
    if (!pair || !pairLink?.paired || !pairLink.connected) return;
    const timer = window.setTimeout(() => setPair(null), 1600);
    return () => window.clearTimeout(timer);
  }, [pair, pairLink]);

  const openPairing = async (withControl: boolean) => {
    if (!sessionId) return;
    setPairBusy(true);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ control: withControl }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      setPair({ code: data.code, url: pairUrlFor(data.code, data.url), expiresAt: data.expiresAt, control: !!data.control });
      setCopied(false);
    } catch {
      setMessage(t('screen.pairFailed'));
    } finally {
      setPairBusy(false);
    }
  };

  const copyPairLink = async () => {
    if (!pair) return;
    try {
      await navigator.clipboard.writeText(pair.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const regeneratePair = async () => {
    if (!sessionId) return;
    setPairBusy(true);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/pair/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ control: !!pair?.control }),
      });
      if (res.ok) {
        const data = await res.json();
        setPair({ code: data.code, url: pairUrlFor(data.code, data.url), expiresAt: data.expiresAt, control: !!data.control });
        setPairLink(null);
      }
    } finally {
      setPairBusy(false);
    }
  };

  const unpair = async () => {
    if (!sessionId) return;
    setPairBusy(true);
    try {
      await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/pair`, { method: 'DELETE' });
      setPair(null);
      setPairLink(null);
    } finally {
      setPairBusy(false);
    }
  };

  const cycleQuality = () => {
    const next = PROFILES[(PROFILES.indexOf(profile) + 1) % PROFILES.length];
    setAutoQuality(false);
    setProfile(next);
    profileRef.current = next;
    connect(next);
  };

  if (!sessionId) return null;

  const statsLabel = stats ? `${stats.profile} · ${stats.fps}fps · ${stats.kbps}KB/s` : '';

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
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void openPairing(takeover)}
          title={t('screen.pairHint')}
          disabled={pairBusy}
        >
          <Smartphone size={13} /> {t('screen.pair')}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => connect()} title={t('screen.reconnect')}>
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="chat-screen-body">
        {state === 'live' && (
          <img
            ref={frameRef}
            className="chat-screen-frame"
            alt={label}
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

      <div className="chat-screen-foot">
        {pairLink?.paired && (
          <span className={`chat-screen-link ${pairLink.connected ? 'on' : 'off'}`} title={pairLink.device || ''}>
            <Smartphone size={12} /> {pairLink.connected ? t('screen.pairLive') : t('screen.pairOffline')}
            {pairLink.device ? ` · ${pairLink.device}` : ''}
          </span>
        )}
        <button type="button" className="chip-btn" onClick={cycleQuality} title={t('screen.qualityHint')}>
          {autoQuality ? t('screen.qualityAuto') : t('screen.qualityFixed', { profile })}
        </button>
        <span className="chat-screen-stats">{statsLabel}</span>
        {stats?.viewers !== undefined && <span className="chat-screen-stats">{t('screen.viewers', { n: stats.viewers })}</span>}
      </div>

      {pair && (
        <Modal
          title={t('screen.pairTitle')}
          subtitle={t('screen.pairSubtitle')}
          onClose={() => setPair(null)}
          size="sm"
        >
          {pairLink?.paired ? (
            <div className="pair-box">
              <div className={`pair-ok ${pairLink.connected ? 'on' : 'off'}`} role="status" aria-live="polite">
                <CheckCircle2 size={20} />
                <div className="pair-ok-text">
                  <strong>{t('screen.pairConnected')}</strong>
                  <small>
                    {t('screen.pairDevice', { device: pairLink.device || t('screen.pairDeviceUnknown') })}
                  </small>
                </div>
                <span className={`pair-live ${pairLink.connected ? 'on' : 'off'}`}>
                  <span className="conn-dot" /> {pairLink.connected ? t('screen.pairLive') : t('screen.pairOffline')}
                </span>
              </div>
              {!pairLink.connected && (
                <>
                  <p className="pair-note">{t('screen.pairOfflineHint')}</p>
                  <div className="pair-url" dir="ltr">
                    <span className="pair-url-origin">{splitPairUrl(pair.url).origin}</span>
                    <span className="pair-url-path">{splitPairUrl(pair.url).path}</span>
                  </div>
                  <div className="pair-actions">
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void copyPairLink()}>
                      <Copy size={13} /> {copied ? t('screen.pairCopied') : t('screen.pairCopy')}
                    </button>
                    <a className="btn btn-ghost btn-sm" href={pair.url} target="_blank" rel="noopener noreferrer">
                      {t('screen.pairOpen')}
                    </a>
                  </div>
                </>
              )}
              <div className="pair-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void regeneratePair()} disabled={pairBusy}>
                  {t('screen.pairRegenerate')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void unpair()} disabled={pairBusy}>
                  {t('screen.unpair')}
                </button>
              </div>
            </div>
          ) : (
          <div className="pair-box">
            <div className="pair-purpose">
              <strong>{t('screen.pairCodeFor')}</strong>
              <span>{t('screen.pairCodeNotApp')}</span>
            </div>
            <div className="pair-code" dir="ltr">
              {pair.code}
            </div>
            <div className="pair-url" dir="ltr">
              <span className="pair-url-origin">{splitPairUrl(pair.url).origin}</span>
              <span className="pair-url-path">{splitPairUrl(pair.url).path}</span>
            </div>
            <div className="pair-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void copyPairLink()}>
                <Copy size={13} /> {copied ? t('screen.pairCopied') : t('screen.pairCopy')}
              </button>
              <a className="btn btn-ghost btn-sm" href={pair.url} target="_blank" rel="noopener noreferrer">
                {t('screen.pairOpen')}
              </a>
            </div>
            <label className="pair-toggle">
              <input
                type="checkbox"
                checked={pair.control}
                onChange={(e) => void openPairing(e.target.checked)}
                disabled={pairBusy}
              />
              {t('screen.pairControl')}
            </label>
            <p className="pair-note">{t('screen.pairNote', { minutes: Math.max(1, Math.round((pair.expiresAt - Date.now()) / 60000)) })}</p>
            <div className="pair-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void regeneratePair()} disabled={pairBusy}>
                {t('screen.pairRegenerate')}
              </button>
            </div>
          </div>
          )}
        </Modal>
      )}
    </div>
  );
}
