import { useCallback, useEffect, useState } from 'react';
import { Download, Folder, FileText } from 'lucide-react';
import { useApp } from '../store';

/**
 * An agent's own files.
 *
 * The agent writes into its own workspace, and until now that workspace had no
 * door: the output existed on the server and nobody could open it. This lists
 * the folder, shows a text file in place, and downloads anything else. Every
 * path goes back through the server's workspace guard, so the browser cannot
 * walk out of the agent's folder.
 */

interface Entry {
  name: string;
  dir: boolean;
  size: number;
  modifiedAt: number;
  path: string;
}

const dim: React.CSSProperties = { color: 'var(--text-dim)' };

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AgentFiles({ agentId }: { agentId: string }) {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [open, setOpen] = useState<{ path: string; text: string; binary: boolean; size: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/agents/${encodeURIComponent(agentId)}/files`;

  const load = useCallback(
    async (next: string) => {
      try {
        const res = await fetch(`${base}?path=${encodeURIComponent(next)}`);
        if (!res.ok) return;
        const data = (await res.json()) as { path: string; entries: Entry[] };
        setPath(data.path || '');
        setEntries(Array.isArray(data.entries) ? data.entries : []);
        setError(null);
      } catch {
        /* the panel is optional: a failed read leaves the last good listing */
      }
    },
    [base],
  );

  useEffect(() => {
    void load('');
  }, [load]);

  const openFile = async (entry: Entry) => {
    try {
      const res = await fetch(`${base}/content?path=${encodeURIComponent(entry.path)}`);
      const data = (await res.json().catch(() => null)) as
        | { path: string; text: string; binary: boolean; size: number }
        | null;
      if (!res.ok || !data) {
        setError(L('Could not open that file.', 'مش قادر أفتح الملف ده.'));
        return;
      }
      setOpen(data);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

  return (
    <section>
      <h3 style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, ...dim, margin: '0 0 8px' }}>
        {L('Files', 'الملفات')}
      </h3>
      {path && (
        <button className="btn btn-ghost btn-xs" style={{ marginBottom: 6 }} onClick={() => void load(parent)}>
          ← {L('up', 'لفوق')}
        </button>
      )}
      <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 4 }}>
        {entries.map((entry) => (
          <li key={entry.path} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            {entry.dir ? <Folder size={13} style={dim} /> : <FileText size={13} style={dim} />}
            <button
              className="btn btn-ghost btn-xs"
              style={{ padding: 0, textAlign: 'left', flex: 1, minWidth: 0, wordBreak: 'break-all' }}
              onClick={() => (entry.dir ? void load(entry.path) : void openFile(entry))}
            >
              {entry.name}
            </button>
            {!entry.dir && <span style={dim}>{size(entry.size)}</span>}
            {!entry.dir && (
              <a
                className="btn btn-ghost btn-xs"
                href={`${base}/content?path=${encodeURIComponent(entry.path)}&download=1`}
                aria-label={L('Download', 'تحميل')}
              >
                <Download size={13} />
              </a>
            )}
          </li>
        ))}
        {!entries.length && (
          <li className="hint" style={{ fontSize: 12 }}>
            {L('Nothing here yet.', 'مفيش حاجة هنا لسه.')}
          </li>
        )}
      </ul>
      {error && <div style={{ fontSize: 12, color: '#f87171', marginTop: 6 }}>{error}</div>}
      {open && (
        <div style={{ marginTop: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, ...dim, marginBottom: 4 }}>
            <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>{open.path}</span>
            <button className="btn btn-ghost btn-xs" onClick={() => setOpen(null)}>
              ×
            </button>
          </div>
          {open.binary || !open.text ? (
            <div style={{ fontSize: 12, ...dim }}>
              {L('Binary file,', 'ملف ثنائي،')} {size(open.size)}.{' '}
              <a href={`${base}/content?path=${encodeURIComponent(open.path)}&download=1`}>{L('Download', 'تحميل')}</a>
            </div>
          ) : (
            <pre
              style={{
                background: 'var(--surface-2)',
                borderRadius: 8,
                padding: 8,
                fontSize: 11,
                maxHeight: 260,
                overflow: 'auto',
                margin: 0,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {open.text}
            </pre>
          )}
        </div>
      )}
    </section>
  );
}
