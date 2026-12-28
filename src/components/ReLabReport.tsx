import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ClipboardCopy,
  Copy,
  Download,
  FileJson,
  FileText,
  Globe,
  KeyRound,
  Loader2,
  Package,
  Puzzle,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useApp } from '../store';
import { cx, downloadText, formatBytes, formatDateTime, formatNumber, formatTime } from '../lib/format';
import type { ReScanReport } from '../../shared/types';
import type { I18nKey } from '../i18n';

type Tab = 'overview' | 'endpoints' | 'sdks' | 'secrets' | 'risks' | 'markdown';

const TABS: Array<{ key: Tab; label: I18nKey }> = [
  { key: 'overview', label: 're.tab.overview' },
  { key: 'endpoints', label: 're.tab.endpoints' },
  { key: 'sdks', label: 're.tab.sdks' },
  { key: 'secrets', label: 're.tab.secrets' },
  { key: 'risks', label: 're.tab.risks' },
  { key: 'markdown', label: 're.tab.markdown' },
];

function CopyRow({ value }: { value: string }) {
  const t = useApp((s) => s.t);
  const pushToast = useApp((s) => s.pushToast);
  const [copied, setCopied] = useState(false);
  return (
    <div className="re-copy-row">
      <code dir="ltr">{value}</code>
      <button
        type="button"
        className="icon-btn sm"
        title={t('common.copy')}
        aria-label={t('common.copy')}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            pushToast('success', t('re.report.copiedUrl'));
            window.setTimeout(() => setCopied(false), 1200);
          } catch {
            pushToast('error', t('toast.copyFailed'));
          }
        }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
    </div>
  );
}

function MetaCell({ label, value, mono }: { label: string; value: string | number | undefined | null; mono?: boolean }) {
  const empty = value === undefined || value === null || value === '';
  return (
    <div className="re-meta-cell">
      <span className="re-meta-label">{label}</span>
      <span className={cx('re-meta-value', mono && 'mono', empty && 'empty')} dir="auto">
        {empty ? '—' : value}
      </span>
    </div>
  );
}

function ExpandableList({ items, limit = 40, mono = true }: { items: string[]; limit?: number; mono?: boolean }) {
  const t = useApp((s) => s.t);
  const [all, setAll] = useState(false);
  if (!items.length) return <div className="re-empty">{t('common.none')}</div>;
  const shown = all ? items : items.slice(0, limit);
  return (
    <div className="re-expand">
      <div className={cx('re-chip-list', mono && 'mono-list')}>
        {shown.map((item) => (
          <span key={item} className="re-chip" dir="auto" title={item}>
            {item}
          </span>
        ))}
      </div>
      {items.length > limit && (
        <button type="button" className="link-btn" onClick={() => setAll((v) => !v)}>
          {all ? t('re.report.showList') + ' ↑' : `${t('re.report.showList')} (${items.length - limit}+)`}
        </button>
      )}
    </div>
  );
}

export interface ReLabReportProps {
  report: ReScanReport;
  markdown: string;
  base?: string;
  uploadedPath?: string;
  onAnalyze: () => void;
  canAnalyze: boolean;
  analyzingBusy?: boolean;
}

export function ReLabReportView({ report, markdown, base, uploadedPath, onAnalyze, canAnalyze, analyzingBusy }: ReLabReportProps) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const [tab, setTab] = useState<Tab>('overview');
  const [showAllUrls, setShowAllUrls] = useState(false);
  const insp = report.inspection;
  const fileLabel = uploadedPath || report.workspacePath || report.file;
  const fileStem = (base || insp.packageName || 'report').replace(/[^\w.-]+/g, '_');

  const tabCounts = useMemo<Record<Tab, number | null>>(
    () => ({
      overview: null,
      endpoints: report.endpoints.length + report.urls.length,
      sdks: report.sdks.length,
      secrets: report.secrets.length,
      risks: report.riskSignals.length + insp.exportedComponents.length,
      markdown: null,
    }),
    [report, insp],
  );

  const downloadJson = () => {
    downloadText(`${fileStem}.report.json`, JSON.stringify(report, null, 2), 'application/json');
    pushToast('success', t('re.report.downloadJson'));
  };

  const downloadMd = () => {
    downloadText(`${fileStem}.report.md`, markdown || '', 'text/markdown;charset=utf-8');
    pushToast('success', t('re.report.downloadMd'));
  };

  const copyMd = async () => {
    try {
      await navigator.clipboard.writeText(markdown || '');
      pushToast('success', t('toast.copied'));
    } catch {
      pushToast('error', t('toast.copyFailed'));
    }
  };

  return (
    <section className="card re-report">
      <div className="re-report-head">
        <div className="re-report-title">
          <div className="re-report-icon">
            <Package size={22} />
          </div>
          <div>
            <h2>{insp.appLabel || insp.packageName || fileLabel}</h2>
            <div className="re-report-sub">
              <span className="re-report-file" dir="ltr">
                {fileLabel}
              </span>
              <span>·</span>
              <span>{t('re.report.scannedAt', { time: formatDateTime(report.scannedAt, lang) })}</span>
              {insp.type && <span className="pill-soft">{insp.type.toUpperCase()}</span>}
              {insp.versionName && <span className="pill-soft">v{insp.versionName}</span>}
            </div>
          </div>
        </div>
        <div className="re-report-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={onAnalyze}
            disabled={!canAnalyze}
            title={canAnalyze ? t('re.report.analysisHint') : t('chat.noModelTitle')}
          >
            {analyzingBusy ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />} {t('re.report.analyzeAgent')}
          </button>
          <button type="button" className="btn btn-outline btn-sm" onClick={downloadMd}>
            <Download size={14} /> {t('re.report.downloadMd')}
          </button>
          <button type="button" className="btn btn-outline btn-sm" onClick={downloadJson}>
            <FileJson size={14} /> {t('re.report.downloadJson')}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyMd()}>
            <ClipboardCopy size={14} /> {t('re.report.copyMd')}
          </button>
        </div>
      </div>

      <div className="re-stats-strip">
        <div className="re-stat">
          <strong>{formatNumber(report.urls.length)}</strong>
          <span>{t('re.report.urls')}</span>
        </div>
        <div className="re-stat">
          <strong>{formatNumber(report.endpoints.length)}</strong>
          <span>{t('re.report.endpoints')}</span>
        </div>
        <div className="re-stat">
          <strong>{formatNumber(report.domains.length)}</strong>
          <span>{t('re.report.domains')}</span>
        </div>
        <div className="re-stat">
          <strong>{formatNumber(report.sdks.length)}</strong>
          <span>{t('re.report.sdks')}</span>
        </div>
        <div className={cx('re-stat', report.secrets.length > 0 && 'warn')}>
          <strong>{formatNumber(report.secrets.length)}</strong>
          <span>{t('re.report.secrets')}</span>
        </div>
        <div className={cx('re-stat', report.riskSignals.length > 0 && 'warn')}>
          <strong>{formatNumber(report.riskSignals.length)}</strong>
          <span>{t('re.report.risks')}</span>
        </div>
      </div>

      <div className="re-tabs" role="tablist">
        {TABS.map((tb) => (
          <button
            key={tb.key}
            type="button"
            role="tab"
            aria-selected={tab === tb.key}
            className={cx('re-tab', tab === tb.key && 'active')}
            onClick={() => setTab(tb.key)}
          >
            {t(tb.label)}
            {tabCounts[tb.key] !== null && <span className="re-tab-count">{tabCounts[tb.key]}</span>}
          </button>
        ))}
      </div>

      <div className="re-tab-body">
        {tab === 'overview' && (
          <div className="re-overview">
            <div className="re-meta-grid">
              <MetaCell label={t('re.report.meta.type')} value={insp.type} />
              <MetaCell label={t('re.report.meta.size')} value={formatBytes(insp.size)} />
              <MetaCell label={t('re.report.meta.package')} value={insp.packageName} mono />
              <MetaCell label={t('re.report.meta.version')} value={insp.versionName ? `${insp.versionName}${insp.versionCode ? ` (${insp.versionCode})` : ''}` : insp.versionCode} />
              <MetaCell label={t('re.report.meta.sdk')} value={insp.minSdk || insp.targetSdk ? `${insp.minSdk ?? '?'} / ${insp.targetSdk ?? '?'}` : undefined} />
              <MetaCell label={t('re.report.meta.launch')} value={insp.launchableActivity} mono />
              <MetaCell label={t('re.report.meta.dex')} value={insp.dexCount} />
              <MetaCell label={t('re.report.meta.entries')} value={insp.zipEntries} />
              <MetaCell label={t('re.report.meta.assets')} value={insp.assetsCount} />
              <MetaCell label={t('re.report.meta.debuggable')} value={t(insp.debuggable ? 'common.yes' : 'common.no')} />
              <MetaCell label={t('re.report.meta.backup')} value={insp.allowBackup === undefined ? undefined : t(insp.allowBackup ? 'common.yes' : 'common.no')} />
              <MetaCell label={t('re.report.meta.cleartext')} value={insp.usesCleartextTraffic === undefined ? undefined : t(insp.usesCleartextTraffic ? 'common.present' : 'common.absent')} />
            </div>
            <div className="re-sha-line">
              <span className="re-meta-label">{t('re.report.meta.sha')}</span>
              <code dir="ltr">{insp.sha256}</code>
            </div>

            <div className="re-flags-row">
              <span className={cx('re-flag', insp.debuggable ? 'bad' : 'ok')}>
                {insp.debuggable ? <AlertTriangle size={13} /> : <ShieldCheck size={13} />} debuggable: {t(insp.debuggable ? 'common.yes' : 'common.no')}
              </span>
              <span className={cx('re-flag', insp.allowBackup ? 'warn' : 'ok')}>
                {insp.allowBackup ? <AlertTriangle size={13} /> : <ShieldCheck size={13} />} allowBackup: {insp.allowBackup ? t('common.yes') : t('common.no')}
              </span>
              <span className={cx('re-flag', insp.usesCleartextTraffic ? 'warn' : 'ok')}>
                {insp.usesCleartextTraffic ? <AlertTriangle size={13} /> : <ShieldCheck size={13} />} cleartext: {insp.usesCleartextTraffic ? t('common.present') : t('common.absent')}
              </span>
            </div>

            {insp.bundle && (
              <div className="re-block">
                <h3>Bundle</h3>
                <div className="re-kv">
                  <span>base</span>
                  <code dir="ltr">{insp.bundle.baseApk}</code>
                </div>
                {insp.bundle.splitApks.length > 1 && <ExpandableList items={insp.bundle.splitApks} limit={30} />}
              </div>
            )}

            <div className="re-block">
              <h3>
                <KeyRound size={15} /> {t('re.report.permissions')} <span className="count-badge">{insp.permissions.length}</span>
              </h3>
              <ExpandableList items={insp.permissions} limit={24} />
            </div>

            {insp.certificates.length > 0 && (
              <div className="re-block">
                <h3>
                  <ShieldCheck size={15} /> {t('re.report.certs')}
                </h3>
                {insp.certificates.map((c, i) => (
                  <div key={i} className="re-cert">
                    <div>
                      <span className="re-meta-label">Subject</span> <code dir="ltr">{c.subject}</code>
                    </div>
                    {c.issuer && (
                      <div>
                        <span className="re-meta-label">Issuer</span> <code dir="ltr">{c.issuer}</code>
                      </div>
                    )}
                    <div className="re-cert-row">
                      {c.algorithm && <span className="pill-soft">{c.algorithm}</span>}
                      {c.validFrom && <span className="pill-soft">from {c.validFrom}</span>}
                      {c.validUntil && <span className="pill-soft">{t('re.report.certValid')} {c.validUntil}</span>}
                      {c.sha256 && <code dir="ltr" className="re-cert-sha">{c.sha256}</code>}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {insp.nativeLibs.length > 0 && (
              <div className="re-block">
                <h3>
                  <Package size={15} /> {t('re.report.nativeLibs')} <span className="count-badge">{insp.nativeLibs.length}</span>
                </h3>
                <div className="re-native-abis">
                  {insp.nativeCode.map((a) => (
                    <span key={a} className="pill-soft">
                      {a}
                    </span>
                  ))}
                </div>
                <ExpandableList items={insp.nativeLibs.slice(0, 60).map((l) => `${l.abi}/${l.name} (${formatBytes(l.size)})`)} limit={20} />
              </div>
            )}

            <div className="re-block">
              <h3>
                <FileText size={15} /> {t('re.report.exported')} <span className="count-badge">{insp.exportedComponents.length}</span>
              </h3>
              {insp.exportedComponents.length === 0 ? (
                <div className="re-empty">{t('re.report.exportedEmpty')}</div>
              ) : (
                <div className="re-table-wrap">
                  <table className="re-table">
                    <thead>
                      <tr>
                        <th>Type</th>
                        <th>Component</th>
                        <th>Permission</th>
                      </tr>
                    </thead>
                    <tbody>
                      {insp.exportedComponents.slice(0, 80).map((c, i) => (
                        <tr key={i}>
                          <td>
                            <span className="pill-soft">{c.type}</span>
                          </td>
                          <td>
                            <code dir="ltr">{c.name}</code>
                          </td>
                          <td>{c.permission ? <code dir="ltr">{c.permission}</code> : <span className="muted">—</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="re-stats-line">
              {t('re.report.stats', {
                files: report.stats.scannedEntries,
                bytes: formatBytes(report.stats.scannedBytes),
                urls: report.stats.totalUrls,
                domains: report.stats.totalDomains,
              })}
            </div>
          </div>
        )}

        {tab === 'endpoints' && (
          <div className="re-endpoints">
            <div className="re-block">
              <h3>
                <Globe size={15} /> {t('re.report.endpoints')} <span className="count-badge">{report.endpoints.length}</span>
              </h3>
              {report.endpoints.length === 0 ? (
                <div className="re-empty">{t('re.report.endpointsEmpty')}</div>
              ) : (
                <div className="re-copy-list">
                  {report.endpoints.map((ep) => (
                    <CopyRow key={ep} value={ep} />
                  ))}
                </div>
              )}
            </div>
            <div className="re-block">
              <h3>
                {t('re.report.urls')} <span className="count-badge">{report.urls.length}</span>
              </h3>
              {report.urls.length === 0 ? (
                <div className="re-empty">{t('common.none')}</div>
              ) : (
                <>
                  <div className="re-copy-list">
                    {(showAllUrls ? report.urls : report.urls.slice(0, 80)).map((u) => (
                      <CopyRow key={u} value={u} />
                    ))}
                  </div>
                  {report.urls.length > 80 && (
                    <button type="button" className="link-btn" onClick={() => setShowAllUrls((v) => !v)}>
                      {showAllUrls ? t('re.report.showList') + ' ↑' : `+${report.urls.length - 80} more`}
                    </button>
                  )}
                </>
              )}
            </div>
            <div className="re-block">
              <h3>
                {t('re.report.domains')} <span className="count-badge">{report.domains.length}</span>
              </h3>
              <ExpandableList items={report.domains} limit={60} />
            </div>
          </div>
        )}

        {tab === 'sdks' && (
          <div className="re-sdks">
            {report.sdks.length === 0 ? (
              <div className="re-empty">{t('re.report.sdksEmpty')}</div>
            ) : (
              <div className="re-sdk-grid">
                {report.sdks.map((sdk) => (
                  <div key={sdk.id} className="re-sdk-card">
                    <div className="re-sdk-head">
                      <strong>{sdk.name}</strong>
                      <span className="pill-soft">{sdk.category}</span>
                    </div>
                    <div className="re-sdk-id" dir="ltr">
                      {sdk.id}
                    </div>
                    <ul className="re-sdk-evidence">
                      {sdk.evidence.slice(0, 6).map((ev, i) => (
                        <li key={i} dir="auto">
                          {ev}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
            {report.frameworks.length > 0 && (
              <div className="re-block">
                <h3>
                  <Puzzle size={15} /> {t('re.report.frameworks')}
                </h3>
                <ExpandableList items={report.frameworks} mono={false} />
              </div>
            )}
            {report.protectors.length > 0 && (
              <div className="re-block">
                <h3>
                  <ShieldAlert size={15} /> {t('re.report.protectors')}
                </h3>
                <ExpandableList items={report.protectors} mono={false} />
              </div>
            )}
          </div>
        )}

        {tab === 'secrets' && (
          <div className="re-secrets">
            <p className="hint">{t('re.report.secretsNote')}</p>
            {report.secrets.length === 0 ? (
              <div className="re-empty">{t('re.report.secretsEmpty')}</div>
            ) : (
              <div className="re-table-wrap">
                <table className="re-table">
                  <thead>
                    <tr>
                      <th>Type</th>
                      <th>Value (masked)</th>
                      <th>Source</th>
                      <th>Confidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.secrets.map((sec, i) => (
                      <tr key={i}>
                        <td>
                          <span className="pill-soft">{sec.type}</span>
                        </td>
                        <td>
                          <code dir="ltr">{sec.masked}</code>
                        </td>
                        <td>
                          <code dir="ltr">{sec.source}</code>
                        </td>
                        <td>
                          <span className={cx('sev-chip', `conf-${sec.confidence}`)}>{t(`re.report.confidence.${sec.confidence}` as I18nKey)}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'risks' && (
          <div className="re-risks">
            {report.riskSignals.length === 0 ? (
              <div className="re-empty">{t('re.report.risksEmpty')}</div>
            ) : (
              <div className="re-risk-list">
                {report.riskSignals.map((risk, i) => (
                  <div key={`${risk.id}-${i}`} className={cx('re-risk-card', `sev-${risk.severity}`)}>
                    <div className="re-risk-head">
                      <span className={cx('sev-chip', `sev-${risk.severity}`)}>{t(`re.report.severity.${risk.severity}` as I18nKey)}</span>
                      <strong>{risk.title}</strong>
                      <code dir="ltr" className="re-risk-id">
                        {risk.id}
                      </code>
                    </div>
                    <p>{risk.detail}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'markdown' && (
          <div className="re-markdown-tab">
            <pre className="re-md-pre" dir="auto">
              {markdown}
            </pre>
          </div>
        )}
      </div>
    </section>
  );
}

export default ReLabReportView;
