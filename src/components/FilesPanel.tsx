import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Code2,
  Eye,
  File as FileIcon,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import { api, ApiError, apiErrorText, type FileEntry } from '../api';
import { useApp } from '../store';
import { cx, formatBytes, formatDateTime } from '../lib/format';

function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name;
}

function parentPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

function isHtmlFile(name: string): boolean {
  return /\.(html?|htm)$/i.test(name);
}

export function FilesPanel() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const filesVersion = useApp((s) => s.filesVersion);
  const pushToast = useApp((s) => s.pushToast);

  const [cwd, setCwd] = useState('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [workspace, setWorkspace] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [openFile, setOpenFile] = useState<{ path: string; content: string; size: number; mtime: number } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<{ code: string; message: string } | null>(null);
  const [previewMode, setPreviewMode] = useState(false);
  const [previewNonce, setPreviewNonce] = useState(0);

  const loadDir = useCallback(
    async (path: string) => {
      if (!activeSessionId) return;
      setLoading(true);
      setError(null);
      try {
        const res = await api.listFiles(activeSessionId, path);
        setEntries(res.entries);
        setTotal(res.total);
        setWorkspace(res.workspace);
        setCwd(res.path || '');
      } catch (err) {
        setError(apiErrorText(err, lang));
      } finally {
        setLoading(false);
      }
    },
    [activeSessionId, lang],
  );

  // Reset when switching sessions.
  useEffect(() => {
    setCwd('');
    setEntries([]);
    setOpenFile(null);
    setFileError(null);
    setPreviewMode(false);
    setError(null);
    if (activeSessionId) void loadDir('');
  }, [activeSessionId, loadDir]);

  // Refresh on file changes emitted by the agent (debounced by the filesVersion counter).
  useEffect(() => {
    if (!activeSessionId || filesVersion === 0) return;
    if (openFile) {
      void (async () => {
        try {
          const res = await api.readFile(activeSessionId, openFile.path);
          setOpenFile({ path: res.path, content: res.content, size: res.size, mtime: res.mtime });
          setFileError(null);
        } catch {
          /* file may have been deleted by the agent */
        }
      })();
    }
    void loadDir(cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filesVersion]);

  const openEntry = async (entry: FileEntry) => {
    if (!activeSessionId) return;
    if (entry.type === 'dir') {
      setOpenFile(null);
      setFileError(null);
      void loadDir(entry.path);
      return;
    }
    setFileLoading(true);
    setFileError(null);
    setPreviewMode(false);
    try {
      const res = await api.readFile(activeSessionId, entry.path);
      setOpenFile({ path: res.path, content: res.content, size: res.size, mtime: res.mtime });
    } catch (err) {
      setOpenFile(null);
      if (err instanceof ApiError) {
        setFileError({ code: err.code, message: lang === 'ar' && err.messageAr ? err.messageAr : err.message });
      } else {
        setFileError({ code: 'ERROR', message: String(err) });
      }
    } finally {
      setFileLoading(false);
    }
  };

  const sorted = useMemo(
    () =>
      [...entries].sort((a, b) => {
        if ((a.type === 'dir') !== (b.type === 'dir')) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
    [entries],
  );

  const htmlPreviewable = openFile && isHtmlFile(openFile.path) && activeSessionId;
  const previewSrc = htmlPreviewable ? `${api.previewUrl(activeSessionId!, openFile!.path)}?t=${previewNonce}` : '';

  if (!activeSessionId) {
    return (
      <div className="files-panel">
        <div className="live-empty">
          <div className="live-empty-icon">
            <FolderOpen size={26} />
          </div>
          <strong>{t('files.title')}</strong>
          <p>{t('files.empty')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="files-panel">
      <div className="files-toolbar">
        <div className="files-crumbs" title={cwd || '.'}>
          <FolderOpen size={14} />
          <span className="files-cwd">{cwd ? `/${cwd}` : '/'}</span>
        </div>
        {cwd && (
          <button type="button" className="icon-btn sm" onClick={() => void loadDir(parentPath(cwd))} title={t('files.parent')} aria-label={t('files.parent')}>
            <ArrowLeft size={15} className="rtl-flip" />
          </button>
        )}
        <button type="button" className="icon-btn sm" onClick={() => void loadDir(cwd)} title={t('files.refresh')} aria-label={t('files.refresh')}>
          <RefreshCw size={14} className={loading ? 'spin' : ''} />
        </button>
      </div>
      {workspace && (
        <div className="files-workspace" title={workspace}>
          {t('files.workspace')}: <code>{workspace}</code>
        </div>
      )}

      {openFile ? (
        <div className="file-viewer">
          <div className="file-viewer-head">
            <div className="file-viewer-title" title={openFile.path}>
              <FileText size={15} />
              <span>{openFile.path}</span>
            </div>
            <div className="file-viewer-actions">
              {htmlPreviewable && (
                <button
                  type="button"
                  className={cx('btn btn-xs', previewMode ? 'btn-ghost' : 'btn-outline')}
                  onClick={() => {
                    setPreviewMode((v) => !v);
                    setPreviewNonce((n) => n + 1);
                  }}
                >
                  {previewMode ? <Code2 size={13} /> : <Eye size={13} />} {previewMode ? t('common.edit') : t('files.previewHtml')}
                </button>
              )}
              <button
                type="button"
                className="icon-btn sm"
                onClick={() => {
                  setOpenFile(null);
                  setFileError(null);
                  setPreviewMode(false);
                }}
                title={t('files.back')}
                aria-label={t('files.back')}
              >
                <X size={15} />
              </button>
            </div>
          </div>
          <div className="file-viewer-meta">
            {formatBytes(openFile.size)} · {formatDateTime(openFile.mtime, lang)}
          </div>
          {htmlPreviewable && previewMode ? (
            <iframe className="file-preview-frame" src={previewSrc} title={openFile.path} sandbox="allow-scripts allow-forms allow-modals allow-popups" />
          ) : (
            <pre className="file-content" dir="auto">
              {openFile.content.length > 120_000 ? `${openFile.content.slice(0, 120_000)}\n…` : openFile.content}
            </pre>
          )}
          {htmlPreviewable && !previewMode && (
            <div className="file-viewer-foot">
              <a className="link-btn" href={api.previewUrl(activeSessionId, openFile.path)} target="_blank" rel="noopener noreferrer">
                <ArrowUpRight size={13} /> {t('live.preview.newTab')}
              </a>
            </div>
          )}
        </div>
      ) : (
        <div className="files-list">
          {error && (
            <div className="files-error">
              {error}
              <button type="button" className="link-btn" onClick={() => void loadDir(cwd)}>
                {t('common.retry')}
              </button>
            </div>
          )}
          {fileError && (
            <div className="files-error">
              {fileError.code === 'FILE_BINARY' || fileError.code === 'FILE_TOO_LARGE' ? t('files.binary') : fileError.message}
            </div>
          )}
          {loading && sorted.length === 0 ? (
            <div className="skeleton-list">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="skeleton sk-row" />
              ))}
            </div>
          ) : sorted.length === 0 && !loading ? (
            <div className="files-empty">
              <Folder size={22} />
              <p>{t('files.empty')}</p>
            </div>
          ) : (
            sorted.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className={cx('file-row', entry.type === 'dir' && 'is-dir')}
                onClick={() => void openEntry(entry)}
                title={entry.path}
              >
                <span className="file-icon">
                  {entry.type === 'dir' ? <Folder size={16} /> : <FileIcon size={16} />}
                </span>
                <span className="file-name">{entry.name}</span>
                {entry.type !== 'dir' && <span className="file-size">{formatBytes(entry.size)}</span>}
              </button>
            ))
          )}
          {fileLoading && (
            <div className="files-loading">
              <Loader2 size={16} className="spin" /> {t('common.loading')}
            </div>
          )}
          {total > 0 && <div className="files-total">{total} {t('files.folder')}</div>}
        </div>
      )}
    </div>
  );
}
