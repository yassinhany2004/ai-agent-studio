import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  ClipboardCopy,
  Clock,
  Code2,
  Download,
  FileArchive,
  FileCode2,
  FileJson,
  FileText,
  Globe,
  KeyRound,
  Loader2,
  Package,
  Play,
  RefreshCw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
  XCircle,
} from 'lucide-react';
import { api, apiErrorText, type ReReportSummary } from '../api';
import { useApp, useActiveSession } from '../store';
import { ReLabReportView } from '../components/ReLabReport';
import { cx, downloadText } from '../lib/format';
import type { ReScanReport, ReToolStatus } from '../../shared/types';
import type { I18nKey } from '../i18n';
import { toolLabel } from '../i18n';

const ACCEPT = '.apk,.xapk,.apks,.apkm,.jar,.aar,.ipa,.zip,.dex';

interface LoadedReport {
  report: ReScanReport;
  markdown: string;
  base?: string;
  workspaceDir?: string;
  uploadedPath?: string;
}

export function ReLabPage() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const pushToast = useApp((s) => s.pushToast);
  const personas = useApp((s) => s.personas);
  const setView = useApp((s) => s.setView);
  const selectSession = useApp((s) => s.selectSession);
  const refreshSessions = useApp((s) => s.refreshSessions);
  const setDraft = useApp((s) => s.setDraft);
  const models = useApp((s) => s.models);
  const draftModel = useApp((s) => s.draftModel);
  const setDraftPersonaId = useApp((s) => s.setDraftPersonaId);

  // Report scope: session workspace when a chat is active, otherwise the shared RE workspace.
  const sessionId = activeSessionId || undefined;

  const [tools, setTools] = useState<ReToolStatus[] | null>(null);
  const [reports, setReports] = useState<ReReportSummary[]>([]);
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [loaded, setLoaded] = useState<LoadedReport | null>(null);
  const [busy, setBusy] = useState<'upload' | 'inspect' | 'scan' | 'report' | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [pathInput, setPathInput] = useState('');
  const [inspectMd, setInspectMd] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadTools = useCallback(async () => {
    try {
      const res = await api.getReTools();
      setTools(res.tools);
    } catch {
      setTools([]);
    }
  }, []);

  const loadReports = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const res = await api.reListReports(sessionId);
      setReports(res.reports);
      setWorkspaceDir(res.workspaceDir);
    } catch {
      setReports([]);
    } finally {
      setHistoryLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  useEffect(() => {
    void loadReports();
    setInspectMd(null);
    setError(null);
  }, [loadReports]);

  const handleUpload = async (file: File | undefined) => {
    if (!file || busy) return;
    const lower = file.name.toLowerCase();
    const okExt = ACCEPT.split(',').some((e) => lower.endsWith(e));
    if (!okExt) {
      setError(t('re.error.unsupported'));
      return;
    }
    setError(null);
    setInspectMd(null);
    setBusy('upload');
    setProgress(0);
    try {
      const res = await api.reScanUpload(file, sessionId, setProgress);
      setLoaded({ report: res.report, markdown: res.markdown, base: res.reportBase, workspaceDir: res.workspaceDir, uploadedPath: res.uploadedPath });
      setWorkspaceDir(res.workspaceDir);
      pushToast('success', t('toast.reportSaved'));
      await loadReports();
    } catch (err) {
      setError(apiErrorText(err, lang));
    } finally {
      setBusy(null);
      setProgress(0);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleInspect = async () => {
    const path = pathInput.trim();
    if (!path || busy) return;
    setBusy('inspect');
    setError(null);
    try {
      const res = await api.reInspect({ path, sessionId });
      setInspectMd(res.markdown);
    } catch (err) {
      setError(apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  const handleScan = async () => {
    const path = pathInput.trim();
    if (!path || busy) return;
    setBusy('scan');
    setError(null);
    setInspectMd(null);
    try {
      const res = await api.reScan({ path, sessionId });
      setLoaded({ report: res.report, markdown: res.markdown, base: res.reportBase, workspaceDir: res.workspaceDir, uploadedPath: path });
      pushToast('success', t('toast.reportSaved'));
      await loadReports();
    } catch (err) {
      setError(apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  const openReport = async (base: string) => {
    if (busy) return;
    setBusy('report');
    setError(null);
    setInspectMd(null);
    try {
      const res = await api.reGetReport(base, sessionId);
      setLoaded({ report: res.report, markdown: res.markdown, base: res.base, workspaceDir: res.workspaceDir, uploadedPath: res.report.workspacePath });
    } catch (err) {
      setError(apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  const deleteReport = async (base: string, name: string) => {
    const ok = await useApp.getState().confirm({
      title: t('re.report.delete'),
      message: t('re.report.deleteConfirm', { name }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.reDeleteReport(base, sessionId);
      if (loaded?.base === base) setLoaded(null);
      await loadReports();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    }
  };

  const analyzeWithAgent = async () => {
    if (!loaded) return;
    const rePersona = personas.find((p) => p.id.startsWith('builtin-reverse-engineer')) || personas.find((p) => /reverse/i.test(p.name));
    const r = loaded.report;
    const pathRef = loaded.uploadedPath || r.workspacePath || r.file;
    const pkg = r.inspection.packageName || r.inspection.type;
    const prompt =
      lang === 'ar'
        ? `حلّل تقرير الهندسة العكسية للملف \`${pathRef}\` (الحزمة: ${pkg}). التقرير محفوظ في \`re-reports/${loaded.base ? `${loaded.base}.md` : ''}\` داخل مساحة العمل. لخّص ما يفعله التطبيق، معماره، حِزم SDK الخارجية، نقاط النهاية الشبكية، الأسرار والمخاطر الأمنية، ثم اقترح الخطوات التالية للتحليل العميق (بما في ذلك فك التجميع إن لزم).`
        : `Analyze the reverse-engineering report for \`${pathRef}\` (package: ${pkg}). The report is saved at \`re-reports/${loaded.base ? `${loaded.base}.md` : ''}\` in the workspace. Summarize what the app does, its architecture, third-party SDKs, network endpoints, secrets and security risks, then suggest the next deep-dive steps (including decompilation if useful).`;
    try {
      const personaId = rePersona?.id;
      let sid = activeSessionId;
      if (!sid) {
        const model = draftModel;
        const session = await api.createSession({
          personaId,
          mode: 'build',
          providerId: model?.providerId || null,
          modelId: model?.modelId || null,
        });
        await refreshSessions();
        sid = session.id;
      } else if (personaId) {
        await api.updateSession(sid, { personaId, mode: 'build' });
      }
      await selectSession(sid);
      if (personaId) setDraftPersonaId(personaId);
      setDraft(prompt);
      setView('chat');
      pushToast('info', t('re.report.analyzeStarted'));
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.composer-input')?.focus());
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    }
  };

  const availableCount = tools?.filter((x) => x.available).length ?? 0;
  const hasModels = models.length > 0;

  return (
    <div className="page re-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <ScanSearch size={24} /> {t('re.title')}
          </h1>
          <p className="page-sub">{t('re.subtitle')}</p>
        </div>
        <div className="page-head-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadTools()} title={t('common.refresh')}>
            <RefreshCw size={14} className={busy ? 'spin' : ''} /> {t('re.tools.title')}
          </button>
        </div>
      </div>

      {/* Tools status */}
      <section className="card re-tools-card">
        <div className="re-tools-head">
          <strong>{t('re.tools.title')}</strong>
          {tools && (
            <span className={cx('tools-summary', availableCount === (tools?.length ?? 0) ? 'ok' : availableCount > 0 ? 'warn' : 'bad')}>
              {availableCount}/{tools?.length ?? 0} {t('re.tools.available')}
            </span>
          )}
        </div>
        <div className="re-tools-list">
          {(tools || []).map((tool) => (
            <div key={tool.name} className={cx('re-tool-chip', tool.available ? 'ok' : 'missing')} title={`${tool.purpose}${tool.version ? ` · ${tool.version}` : ''}`}>
              {tool.available ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
              <span className="re-tool-name">{toolLabel(t, tool.name)}</span>
              <span className="re-tool-ver">{tool.available ? tool.version : t('re.tools.missing')}</span>
            </div>
          ))}
          {tools === null && <div className="skeleton sk-row" />}
        </div>
        <p className="hint">{t('re.tools.note')}</p>
      </section>

      <div className="re-grid">
        <div className="re-col-main">
          {/* Upload */}
          <section
            className={cx('re-drop', dragOver && 'over', busy === 'upload' && 'busy')}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void handleUpload(e.dataTransfer?.files?.[0]);
            }}
          >
            <input
              ref={fileRef}
              type="file"
              accept={ACCEPT}
              hidden
              onChange={(e) => void handleUpload(e.target.files?.[0])}
            />
            {busy === 'upload' ? (
              <div className="re-uploading">
                <Loader2 size={28} className="spin" />
                <strong>
                  {t('re.uploading')} {progress > 0 ? `· ${progress}%` : ''}
                </strong>
                <div className="progress-bar">
                  <span style={{ width: `${progress}%` }} />
                </div>
                <small>{t('re.uploadingHint')}</small>
              </div>
            ) : (
              <>
                <div className="re-drop-icon">
                  <UploadCloud size={30} />
                </div>
                <strong className="re-drop-title">{t('re.dropTitle')}</strong>
                <p className="re-drop-hint">{t('re.dropHint')}</p>
                <button type="button" className="btn btn-primary" onClick={() => fileRef.current?.click()} disabled={!!busy}>
                  <UploadCloud size={16} /> {t('common.upload')}
                </button>
                <div className="re-drop-formats">APK · XAPK · APKS · APKM · JAR · AAR · IPA · ZIP · DEX</div>
              </>
            )}
          </section>

          {/* Existing workspace file */}
          <section className="card re-path-card">
            <div className="re-path-label">{t('re.pathLabel')}</div>
            <div className="re-path-row">
              <input
                className="input"
                dir="ltr"
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                placeholder={t('re.pathPlaceholder')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleScan();
                }}
              />
              <button type="button" className="btn btn-outline" onClick={() => void handleInspect()} disabled={!pathInput.trim() || !!busy}>
                {busy === 'inspect' ? <Loader2 size={15} className="spin" /> : <FileText size={15} />} {t('re.inspectExisting')}
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void handleScan()} disabled={!pathInput.trim() || !!busy}>
                {busy === 'scan' ? <Loader2 size={15} className="spin" /> : <ScanSearch size={15} />} {t('re.scanExisting')}
              </button>
            </div>
            {workspaceDir && (
              <div className="re-workspace">
                {t('files.workspace')}: <code dir="ltr">{workspaceDir}</code>
                {sessionId ? <span className="pill-soft">session</span> : <span className="pill-soft">shared</span>}
              </div>
            )}
          </section>

          {error && (
            <div className="inline-error" role="alert">
              <AlertTriangle size={16} />
              <span>{error}</span>
              <button type="button" className="icon-btn sm" onClick={() => setError(null)} aria-label={t('common.close')}>
                <X size={14} />
              </button>
            </div>
          )}

          {inspectMd && (
            <section className="card re-inspect-card">
              <div className="re-card-head">
                <strong>
                  <FileText size={16} /> {t('re.inspectExisting')}
                </strong>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => {
                    void navigator.clipboard?.writeText(inspectMd);
                    pushToast('success', t('toast.copied'));
                  }}
                >
                  <ClipboardCopy size={13} /> {t('common.copy')}
                </button>
              </div>
              <pre className="re-inspect-pre" dir="auto">
                {inspectMd}
              </pre>
            </section>
          )}

          {busy === 'report' && !loaded && (
            <div className="card re-loading">
              <Loader2 size={20} className="spin" /> {t('common.loading')}
            </div>
          )}

          {loaded && (
            <ReLabReportView
              report={loaded.report}
              markdown={loaded.markdown}
              base={loaded.base}
              uploadedPath={loaded.uploadedPath}
              onAnalyze={() => void analyzeWithAgent()}
              canAnalyze={hasModels}
              analyzingBusy={!hasModels}
            />
          )}

          {!loaded && !inspectMd && (
            <section className="card re-intro">
              <div className="re-intro-grid">
                <div className="re-intro-item">
                  <Package size={18} />
                  <div>
                    <strong>{t('re.tab.overview')}</strong>
                    <p>
                      {t('re.report.meta.package')} · {t('re.report.meta.version')} · {t('re.report.permissions')} · {t('re.report.meta.dex')} · {t('re.report.certs')} · {t('re.report.meta.flags')}
                    </p>
                  </div>
                </div>
                <div className="re-intro-item">
                  <Globe size={18} />
                  <div>
                    <strong>{t('re.tab.endpoints')}</strong>
                    <p>URLs, endpoints &amp; domains harvested from DEX strings, resources and assets.</p>
                  </div>
                </div>
                <div className="re-intro-item">
                  <FileCode2 size={18} />
                  <div>
                    <strong>{t('re.tab.sdks')}</strong>
                    <p>Third-party SDKs, frameworks and packers/protectors by signature.</p>
                  </div>
                </div>
                <div className="re-intro-item">
                  <ShieldAlert size={18} />
                  <div>
                    <strong>{t('re.tab.secrets')} &amp; {t('re.tab.risks')}</strong>
                    <p>Masked key/secret findings and static security risk signals.</p>
                  </div>
                </div>
              </div>
            </section>
          )}
        </div>

        {/* History */}
        <aside className="re-col-side">
          <section className="card re-history">
            <div className="re-card-head">
              <strong>
                <Clock size={16} /> {t('re.report.history')}
              </strong>
              <button type="button" className="icon-btn sm" onClick={() => void loadReports()} title={t('common.refresh')} aria-label={t('common.refresh')}>
                <RefreshCw size={14} className={historyLoading ? 'spin' : ''} />
              </button>
            </div>
            {reports.length === 0 ? (
              <div className="re-history-empty">{historyLoading ? t('common.loading') : t('re.report.historyEmpty')}</div>
            ) : (
              <div className="re-history-list">
                {reports.map((rep) => (
                  <div key={rep.base} className={cx('re-history-item', loaded?.base === rep.base && 'active')}>
                    <button type="button" className="re-history-main" onClick={() => void openReport(rep.base)} disabled={!!busy}>
                      <span className="re-history-name">
                        <FileArchive size={15} />
                        <span>{rep.name}</span>
                      </span>
                      <span className="re-history-sub">
                        {rep.packageName || '—'} {rep.versionName ? `· v${rep.versionName}` : ''}
                      </span>
                      <span className="re-history-counts">
                        <span title={t('re.report.meta.sdk')}>{rep.counts.sdks} SDK</span>
                        <span title={t('re.report.endpoints')}>{rep.counts.endpoints} EP</span>
                        <span title={t('re.report.urls')}>{rep.counts.urls} URL</span>
                        {rep.counts.secrets > 0 && <span className="warn">{rep.counts.secrets} !</span>}
                        {rep.counts.risks > 0 && <span className="warn">{rep.counts.risks} risk</span>}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn sm danger-ghost"
                      onClick={() => void deleteReport(rep.base, rep.name)}
                      title={t('re.report.delete')}
                      aria-label={t('re.report.delete')}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="re-history-note">
              <Sparkles size={13} /> {t('re.report.analysisHint')}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

export default ReLabPage;
