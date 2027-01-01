import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Smartphone } from 'lucide-react';
import { useApp } from '../store';

/**
 * The phone's own screen, in the studio.
 *
 * Frames are pushed by the Android app (MediaProjection inside a foreground
 * service) and arrive here over one SSE stream per device. Two rules keep it
 * honest and cheap:
 *
 * 1. The frame is painted straight into the <img> inside requestAnimationFrame,
 *    never through React state - a slow panel skips a frame instead of queueing
 *    a render for each one, which is what made the browser panel stutter before.
 * 2. A picture that stops arriving is dimmed and labelled. A frozen image that
 *    still says "live" is worse than no image at all: it makes a person trust a
 *    screen that is no longer true.
 */

interface DeviceRow {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  kind: 'computer' | 'phone';
  lastSeenAt: number | null;
}

interface Stats {
  fps: number;
  kbps: number;
  viewers: number;
  frames: number;
}

/** No frame for this long means the phone stopped, not that it is slow. */
const STALE_MS = 6000;

export function PhoneScreen() {
  const t = useApp((s) => s.t);
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  // Kept apart from the list: a failed request is not an empty list, and a panel
  // that answers "no phone is paired" to a 500 sends the person to pair a phone
  // that is already paired.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [device, setDevice] = useState<DeviceRow | null>(null);
  const [state, setState] = useState<'idle' | 'waiting' | 'live'>('idle');
  const [stats, setStats] = useState<Stats | null>(null);
  const [lastFrameAt, setLastFrameAt] = useState(0);
  const [reload, setReload] = useState(0);

  const esRef = useRef<EventSource | null>(null);
  const frameRef = useRef<HTMLImageElement | null>(null);
  const pendingRef = useRef('');
  const rafRef = useRef(0);
  const lastFrameRef = useRef(0);

  const paint = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = 0;
      const data = pendingRef.current;
      if (!data || !frameRef.current) return;
      pendingRef.current = '';
      // The phone sends JPEG when it has a converter and PNG when it does not, so
      // the prefix decides the type instead of assuming one. iVBOR is a PNG.
      const mime = data.startsWith('iVBOR') ? 'image/png' : 'image/jpeg';
      frameRef.current.src = `data:${mime};base64,${data}`;
    });
  }, []);

  // Which phone are we watching? The first paired one; a person with two phones
  // gets the most recently seen, which is the one they just opened the app on.
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch('/api/devices', { cache: 'no-store' });
        if (!res.ok) {
          if (alive) setLoadError(`HTTP ${res.status}`);
          return;
        }
        const data = await res.json();
        const list: DeviceRow[] = Array.isArray(data?.devices) ? data.devices : [];
        if (!alive) return;
        setDevices(list);
        setLoadError(null);
        const phones = list.filter((d) => d.kind === 'phone');
        phones.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
        setDevice(phones[0] || null);
      } catch (err) {
        if (alive) setLoadError((err as Error)?.message || 'network');
      }
    };
    void load();
    const timer = window.setInterval(load, 15_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [reload]);

  useEffect(() => {
    if (!device) return;
    const es = new EventSource(`/api/devices/${encodeURIComponent(device.id)}/screen/stream`);
    esRef.current = es;
    es.addEventListener('ready', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data);
        if (typeof data?.lastFrameAt === 'number' && data.lastFrameAt > 0) {
          lastFrameRef.current = data.lastFrameAt;
          setLastFrameAt(data.lastFrameAt);
        }
        setState(data?.sharing ? 'live' : 'waiting');
      } catch {
        /* header only */
      }
    });
    es.addEventListener('frame', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data);
        if (!data?.d) return;
        pendingRef.current = data.d;
        lastFrameRef.current = Date.now();
        setLastFrameAt(lastFrameRef.current);
        setState('live');
        if (!document.hidden) paint();
      } catch {
        /* skip a malformed frame */
      }
    });
    es.addEventListener('stats', (ev) => {
      try {
        setStats(JSON.parse((ev as MessageEvent).data) as Stats);
      } catch {
        /* ignore a bad stats line */
      }
    });
    es.onerror = () => {
      // EventSource retries by itself; the label just has to stop claiming live.
      setState((prev) => (prev === 'live' ? 'waiting' : prev));
    };
    return () => {
      es.close();
      esRef.current = null;
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      pendingRef.current = '';
    };
  }, [device, paint]);

  // A stream can stay open while the phone goes quiet; notice that on its own.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (state !== 'live') return;
      if (lastFrameRef.current && Date.now() - lastFrameRef.current > STALE_MS) setState('waiting');
    }, 2000);
    return () => window.clearInterval(timer);
  }, [state]);

  // Still nothing back: say whether we are loading or why it failed. This is the
  // state that used to sit on a dark frame labelled "waiting" forever.
  if (devices === null) {
    return (
      <div className="chat-screen">
        <div className="chat-screen-empty">
          <Smartphone size={22} />
          <strong>{loadError ? t('phone.screen.error') : t('phone.screen.loading')}</strong>
          <p>{loadError || ''}</p>
          {loadError ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReload((n) => n + 1)}>
              <RefreshCw size={13} /> {t('screen.reconnect')}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  // A paired computer is not a paired phone: the phone tab has nothing to show
  // until a phone is in the list, and saying so beats a dark frame.
  if (!devices.some((d) => d.kind === 'phone')) {
    return (
      <div className="chat-screen">
        <div className="chat-screen-empty">
          <Smartphone size={22} />
          <strong>{t('phone.screen.none')}</strong>
          <p>{t('phone.screen.noneHint')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="chat-screen">
      <div className="chat-screen-bar">
        <span className="chat-screen-label">
          <Smartphone size={13} /> {device?.name || t('phone.screen.tab')}
        </span>
        <span className={state === 'live' ? 'conn-dot on' : 'conn-dot off'} />
        {stats ? (
          <span className="chat-screen-stats">
            {stats.fps} fps · {stats.kbps} kbps · {stats.viewers} {t('phone.screen.viewers')}
          </span>
        ) : null}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => setReload((n) => n + 1)}
          title={t('screen.reconnect')}
        >
          <RefreshCw size={13} /> {t('screen.reconnect')}
        </button>
      </div>
      <div className="chat-screen-body">
        <img
          ref={frameRef}
          className="chat-screen-frame"
          alt={t('phone.screen.tab')}
          style={{ opacity: state === 'live' ? 1 : 0.35 }}
        />
        {state !== 'live' ? (
          <div className="chat-screen-empty">
            <Smartphone size={22} />
            <strong>{state === 'idle' ? t('phone.screen.waiting') : t('phone.screen.off')}</strong>
            <p>{t('phone.screen.hint')}</p>
          </div>
        ) : null}
      </div>
      <div className="chat-screen-foot">
        <span>
          {lastFrameAt
            ? `${t('phone.screen.last')} ${new Date(lastFrameAt).toLocaleTimeString()}`
            : t('phone.screen.waiting')}
        </span>
      </div>
    </div>
  );
}
