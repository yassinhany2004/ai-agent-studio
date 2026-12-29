import { useEffect, useMemo, useState } from 'react';
import { Check, Coffee, Copy, ExternalLink, Heart, Loader2, Plus, Wallet } from 'lucide-react';
import { api, type SupporterPublic, type SupportMethodPublic, type SupportPayload } from '../api';
import { useApp } from '../store';
import { copyText, cx, formatDateTime } from '../lib/format';

function handleFor(method: SupportMethodPublic, lang: 'en' | 'ar'): string {
  return lang === 'ar' ? method.handleLabelAr : method.handleLabelEn;
}

export function SupportPage() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const auth = useApp((s) => s.auth);
  const pushToast = useApp((s) => s.pushToast);
  const [data, setData] = useState<SupportPayload | null>(null);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState('');
  const [adminOpen, setAdminOpen] = useState(false);
  const [adminRows, setAdminRows] = useState<SupporterPublic[] | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      setData(await api.getSupport());
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const methods = data?.methods ?? [];
  const supporters = data?.supporters ?? [];

  const copyHandle = async (method: SupportMethodPublic) => {
    try {
      await copyText(method.handle);
      setCopiedId(method.id);
      pushToast('success', t('support.copied'));
      window.setTimeout(() => setCopiedId(''), 1800);
    } catch {
      pushToast('error', t('support.copyFailed'));
    }
  };

  const openAdmin = async () => {
    setAdminOpen((v) => !v);
    if (adminRows || !auth.user?.isOwner) return;
    try {
      const res = await api.listSupportersAdmin();
      setAdminRows(res.supporters);
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const addName = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      await api.addSupporter({ name: name.trim() });
      setName('');
      await load();
      const res = await api.listSupportersAdmin();
      setAdminRows(res.supporters);
      pushToast('success', t('support.adminAdded'));
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const hideName = async (row: SupporterPublic, hidden: boolean) => {
    setBusy(true);
    try {
      await api.setSupporterHidden(row.id, hidden);
      await load();
      const res = await api.listSupportersAdmin();
      setAdminRows(res.supporters);
      pushToast('success', hidden ? t('support.adminHidden') : t('support.adminShown'));
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const purpose = useMemo(() => (data ? (lang === 'ar' ? data.purpose.ar : data.purpose.en) : ''), [data, lang]);
  const amountsNote = useMemo(() => (data ? (lang === 'ar' ? data.amountsNote.ar : data.amountsNote.en) : ''), [data, lang]);

  return (
    <div className="page support-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <Heart size={24} /> {t('support.title')}
          </h1>
          <p className="page-sub">{t('support.subtitle')}</p>
        </div>
      </div>

      {error && <p className="support-error">{error}</p>}

      <section className="support-purpose card">
        <p>{purpose || t('support.purposeFallback')}</p>
        {amountsNote && <p className="support-muted">{amountsNote}</p>}
      </section>

      <section className={cx('support-methods', methods.length === 1 && 'single')} aria-label={t('support.methodsTitle')}>
        {!data && (
          <div className="support-empty card">
            <Loader2 size={18} className="spin" />
            <span>{t('support.loading')}</span>
          </div>
        )}
        {data && methods.length === 0 && (
          <div className="support-empty card">
            <Wallet size={20} />
            <div>
              <strong>{t('support.noneTitle')}</strong>
              <p className="support-muted">{t('support.noneBody')}</p>
            </div>
          </div>
        )}
        {methods.map((m) => (
          <article key={m.id} className="support-method card">
            <header className="support-method-head">
              <h2>{lang === 'ar' ? m.labelAr : m.labelEn}</h2>
              <span className="support-kind">{handleFor(m, lang)}</span>
            </header>
            <p className="support-muted">{lang === 'ar' ? m.noteAr : m.noteEn}</p>
            <div className="support-handle" dir="ltr">
              <code>{m.handle}</code>
              {m.kind === 'link' ? (
                <a className="btn btn-secondary btn-sm" href={m.handle} target="_blank" rel="noreferrer noopener">
                  <ExternalLink size={14} /> {t('support.open')}
                </a>
              ) : (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyHandle(m)}>
                  {copiedId === m.id ? <Check size={14} /> : <Copy size={14} />} {copiedId === m.id ? t('support.copiedShort') : t('support.copy')}
                </button>
              )}
            </div>
            <div className="support-presets">
              {m.presets.map((amount) => (
                <span key={amount} className="support-preset">
                  {amount} {lang === 'ar' ? m.currencyAr : m.currencyEn}
                </span>
              ))}
            </div>
          </article>
        ))}
      </section>

      <section className="support-wall card">
        <header className="support-wall-head">
          <h2>
            <Coffee size={16} /> {t('support.wallTitle')}
          </h2>
          {auth.user?.isOwner && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openAdmin()}>
              <Plus size={14} /> {t('support.adminToggle')}
            </button>
          )}
        </header>
        {supporters.length === 0 ? (
          <div className="support-wall-empty">
            <p>{t('support.wallEmpty')}</p>
            <p className="support-muted">{t('support.wallEmptyHint')}</p>
          </div>
        ) : (
          <ul className="support-wall-list">
            {supporters.map((s) => (
              <li key={s.id} className="support-wall-item">
                <Heart size={13} />
                <span className="support-wall-name">{s.name}</span>
                <time className="support-muted">{new Date(s.createdAt).toLocaleDateString(lang === 'ar' ? 'ar-EG' : 'en-GB')}</time>
              </li>
            ))}
          </ul>
        )}

        {auth.user?.isOwner && adminOpen && (
          <div className="support-admin">
            <div className="support-admin-add">
              <input
                className="input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('support.adminPlaceholder')}
                maxLength={60}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void addName();
                }}
              />
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void addName()} disabled={busy || !name.trim()}>
                {busy ? <Loader2 size={14} className="spin" /> : <Plus size={14} />} {t('support.adminAdd')}
              </button>
            </div>
            <p className="support-muted">{t('support.adminNote')}</p>
            {(adminRows ?? []).map((row) => (
              <div key={row.id} className="support-admin-row">
                <span className={cx('support-wall-name', adminRows?.find((r) => r.id === row.id) && '')}>{row.name}</span>
                <span className="support-muted">{formatDateTime(row.createdAt)}</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void hideName(row, true)} disabled={busy}>
                  {t('support.adminHide')}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
