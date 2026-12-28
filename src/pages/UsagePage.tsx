import { useEffect, useMemo } from 'react';
import { Activity, BarChart3, CalendarDays, Database, RefreshCw, Server, Sparkles, TrendingUp, Zap } from 'lucide-react';
import { useApp } from '../store';
import { cx, formatCost, formatNumber, formatTokens } from '../lib/format';
import type { I18nKey } from '../i18n';
import type { UsageSummary } from '../../shared/types';

function SummaryCard({ icon: Icon, label, summary, accent }: { icon: typeof Activity; label: string; summary: UsageSummary | undefined; accent?: string }) {
  const t = useApp((s) => s.t);
  return (
    <div className={cx('card usage-summary-card', accent)}>
      <div className="usage-card-icon">
        <Icon size={19} />
      </div>
      <div className="usage-card-label">{label}</div>
      <div className="usage-card-main">{formatTokens(summary?.totalTokens ?? 0)}</div>
      <div className="usage-card-sub">
        <span>{formatNumber(summary?.requests ?? 0)} {t('usage.requests')}</span>
        <span>{formatCost(summary?.cost ?? 0)}</span>
      </div>
      <div className="usage-card-detail">
        <span>
          {t('usage.prompt')}: {formatTokens(summary?.promptTokens ?? 0)}
        </span>
        <span>
          {t('usage.completion')}: {formatTokens(summary?.completionTokens ?? 0)}
        </span>
      </div>
    </div>
  );
}

function BucketTable({ title, icon: Icon, rows, keyLabel }: { title: string; icon: typeof Activity; rows: Array<{ key: string; label?: string; requests: number; totalTokens: number; promptTokens: number; completionTokens: number; cost: number }>; keyLabel: string }) {
  const t = useApp((s) => s.t);
  const known = new Set(['chat', 'title', 'compaction', 'summary', 'classification']);
  const labelFor = (key: string) => {
    if (key === 'unknown' || !key) return t('usage.other');
    if (known.has(key)) return t(`usage.purpose.${key}` as I18nKey);
    return key;
  };
  return (
    <section className="card usage-table-card">
      <h3 className="usage-card-title">
        <Icon size={16} /> {title}
      </h3>
      {rows.length === 0 ? (
        <div className="usage-empty">{t('usage.empty')}</div>
      ) : (
        <div className="usage-table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>{keyLabel}</th>
                <th>{t('usage.requests')}</th>
                <th>{t('usage.prompt')}</th>
                <th>{t('usage.completion')}</th>
                <th>{t('usage.tokens')}</th>
                <th>{t('usage.cost')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td>
                    <strong>{labelFor(r.key)}</strong>
                    {r.label && r.label !== r.key && <span className="usage-row-sub">{r.label}</span>}
                  </td>
                  <td>{formatNumber(r.requests)}</td>
                  <td>{formatTokens(r.promptTokens)}</td>
                  <td>{formatTokens(r.completionTokens)}</td>
                  <td>{formatTokens(r.totalTokens)}</td>
                  <td>{formatCost(r.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function UsagePage() {
  const t = useApp((s) => s.t);
  const usage = useApp((s) => s.usage);
  const loading = useApp((s) => s.usageLoading);
  const loadUsage = useApp((s) => s.loadUsage);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const maxDayTokens = useMemo(() => Math.max(1, ...(usage?.byDay || []).map((d) => d.totalTokens)), [usage]);

  return (
    <div className="page usage-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <BarChart3 size={24} /> {t('usage.title')}
          </h1>
          <p className="page-sub">{t('usage.subtitle')}</p>
        </div>
        <div className="page-head-actions">
          <button type="button" className="btn btn-outline btn-sm" onClick={() => void loadUsage()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> {t('usage.refresh')}
          </button>
        </div>
      </div>

      {!usage && loading ? (
        <div className="usage-skeleton">
          <div className="skeleton sk-card" />
          <div className="skeleton sk-card" />
          <div className="skeleton sk-card" />
        </div>
      ) : (
        <>
          <div className="usage-summary-grid">
            <SummaryCard icon={CalendarDays} label={t('usage.today')} summary={usage?.today} />
            <SummaryCard icon={TrendingUp} label={t('usage.week')} summary={usage?.week} />
            <SummaryCard icon={Activity} label={t('usage.allTime')} summary={usage?.allTime} accent="accent" />
          </div>

          <section className="card usage-chart-card">
            <h3 className="usage-card-title">
              <BarChart3 size={16} /> {t('usage.byDay')}
            </h3>
            {usage && usage.byDay.length > 0 ? (
              <div className="usage-bars" role="img" aria-label={t('usage.byDay')}>
                {usage.byDay.map((d) => {
                  const pct = Math.max(2, Math.round((d.totalTokens / maxDayTokens) * 100));
                  return (
                    <div key={d.date} className="usage-bar-col" title={`${d.date} · ${formatTokens(d.totalTokens)} · ${formatCost(d.cost)} · ${d.requests} ${t('usage.requests')}`}>
                      <span className="usage-bar-value">{d.totalTokens ? formatTokens(d.totalTokens) : ''}</span>
                      <div className="usage-bar-track">
                        <div className={cx('usage-bar-fill', !d.totalTokens && 'empty')} style={{ height: `${d.totalTokens ? pct : 2}%` }} />
                      </div>
                      <span className="usage-bar-label">{d.date.slice(5)}</span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="usage-empty">{t('usage.empty')}</div>
            )}
          </section>

          <div className="usage-grid-2">
            <BucketTable title={t('usage.byProvider')} icon={Server} keyLabel={t('common.provider')} rows={usage?.byProvider || []} />
            <BucketTable title={t('usage.byPurpose')} icon={Zap} keyLabel={t('common.name')} rows={usage?.byPurpose || []} />
          </div>

          <div className="usage-grid-2">
            <BucketTable title={t('usage.byModel')} icon={Sparkles} keyLabel={t('common.model')} rows={usage?.byModel || []} />
            <section className="card usage-table-card">
              <h3 className="usage-card-title">
                <Database size={16} /> {t('usage.cache')}
              </h3>
              <div className="usage-cache">
                <div className="usage-cache-row">
                  <span>{t('settings.opt.cache')}</span>
                  <strong className={cx('pill-soft', usage?.cache.enabled ? 'ok' : 'muted')}>{usage?.cache.enabled ? t('common.enabled') : t('common.disabled')}</strong>
                </div>
                <div className="usage-cache-row">
                  <span>{t('settings.opt.cacheEntries', { count: usage?.cache.entries ?? 0 })}</span>
                  <strong>{formatNumber(usage?.cache.hits ?? 0)} hits</strong>
                </div>
                <p className="hint">{t('usage.cacheInfo')}</p>
                <p className="hint">{t('usage.estimatedNote')}</p>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    useApp.getState().openSettings('optimization');
                  }}
                >
                  {t('settings.tab.optimization')} →
                </button>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
