import { useEffect, useMemo, useState } from 'react';
import { Lock, LockOpen, ShieldCheck, KeyRound, AlertTriangle } from 'lucide-react';
import { useApp } from '../store';
import { apiErrorText } from '../api';
import { KDF_ROUNDS } from '../lib/seal';

/**
 * Settings → Privacy.
 *
 * Two things live here: the controls for the passphrase-derived lock, and a
 * plain statement of what this app actually stores. The numbers on the page come
 * from /api/privacy/status, so they describe the running server rather than a
 * promise written once in a template.
 */
export function PrivacyTab() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const privacy = useApp((s) => s.privacy);
  const status = useApp((s) => s.privacyStatus);
  const loadPrivacy = useApp((s) => s.loadPrivacy);
  const enableLock = useApp((s) => s.enableLock);
  const unlockPrivacy = useApp((s) => s.unlockPrivacy);
  const lockNow = useApp((s) => s.lockNow);
  const disableLock = useApp((s) => s.disableLock);
  const pushToast = useApp((s) => s.pushToast);

  const [pass, setPass] = useState('');
  const [confirmPass, setConfirmPass] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void loadPrivacy();
  }, [loadPrivacy]);

  const ar = lang === 'ar';

  const enable = async () => {
    if (pass !== confirmPass) {
      pushToast('error', ar ? 'الكلمتان مش زي بعض.' : 'The two passphrases do not match.');
      return;
    }
    setBusy(true);
    const ok = await enableLock(pass);
    setBusy(false);
    if (ok) {
      setPass('');
      setConfirmPass('');
    }
  };

  const unlock = async () => {
    setBusy(true);
    const ok = await unlockPrivacy(pass);
    setBusy(false);
    if (ok) setPass('');
  };

  const kdfRounds = status?.kdf?.iterations || KDF_ROUNDS;

  const facts = useMemo(
    () =>
      ar
        ? [
            ['المحادثات المخزّنة', `${status?.storage.sealedMessages ?? 0} رسالة مشفرة، ${status?.storage.plainMessages ?? 0} رسالة قديمة غير مشفرة`],
            ['مكان المفتاح', 'في المتصفح بس، بيتولد من كلمة السر ومش بيتبعت للسيرفر'],
            ['الملح (salt)', 'محفوظ على السيرفر، وهو مش سر: من غيره مفيش فايدة منه'],
            ['نوع التشفير', `AES-256-GCM، والمفتاح مشتق بـ PBKDF2-SHA-256 على ${kdfRounds.toLocaleString('en-US')} دورة`],
            ['قاعدة البيانات', status?.storage.engine || '—'],
            ['HTTPS', status?.transport.httpsForced ? 'إجباري، مع HSTS' : 'غير مفروض في وضع التطوير المحلي'],
            ['كوكي الجلسة', status?.transport.secureCookies ? 'Secure + HttpOnly + SameSite=Strict' : 'HttpOnly + SameSite=Strict'],
            ['محادثات في الذاكرة', `${status?.storage.privateChatsInMemory ?? 0} محادثة خاصة`],
          ]
        : [
            ['Stored chats', `${status?.storage.sealedMessages ?? 0} sealed messages, ${status?.storage.plainMessages ?? 0} older plain ones`],
            ['Key location', 'Browser only; derived from your passphrase and never sent'],
            ['Salt', 'Stored on the server, and not a secret on its own'],
            ['Cipher', `AES-256-GCM with a PBKDF2-SHA-256 key over ${kdfRounds.toLocaleString('en-US')} rounds`],
            ['Database', status?.storage.engine || '—'],
            ['HTTPS', status?.transport.httpsForced ? 'Enforced, with HSTS' : 'Not enforced in local development'],
            ['Session cookie', status?.transport.secureCookies ? 'Secure + HttpOnly + SameSite=Strict' : 'HttpOnly + SameSite=Strict'],
            ['Chats in memory', `${status?.storage.privateChatsInMemory ?? 0} private chats`],
          ],
    [ar, status, kdfRounds],
  );

  return (
    <>
      <section className="card settings-card">
        <div className="settings-card-head">
          <div>
            <h2 className="settings-card-title">
              <Lock size={16} /> {ar ? 'قفل المحادثات بكلمة سر' : 'Lock chats with a passphrase'}
            </h2>
            <p className="settings-card-sub">
              {ar
                ? 'المفتاح بيتولد من كلمة سرك جوه المتصفح. السيرفر بيحفظ نص مشفر ومش عنده أي طريقة يقراه أو يستخرج منه كلمة السر.'
                : 'The key is derived from your passphrase inside the browser. The server stores ciphertext and has no way to read it or recover the passphrase.'}
            </p>
          </div>
        </div>

        {!privacy.locked && (
          <>
            <div className="field">
              <label>{ar ? 'كلمة السر' : 'Passphrase'}</label>
              <input className="input" type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" />
            </div>
            <div className="field">
              <label>{ar ? 'تأكيد كلمة السر' : 'Confirm passphrase'}</label>
              <input className="input" type="password" value={confirmPass} onChange={(e) => setConfirmPass(e.target.value)} autoComplete="new-password" />
            </div>
            <p className="settings-card-sub" style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <AlertTriangle size={16} />
              {ar
                ? 'لو نسيت كلمة السر، المحادثات المقفولة بتضيع خلاص: مفيش كود استرجاع ومفيش نسخة عندنا. ده مش تحذير شكلي، ده تصميم.'
                : 'If you forget the passphrase the locked chats are gone: there is no recovery code and no copy here. That is the design, not a formality.'}
            </p>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void enable()} disabled={busy || !pass}>
              <ShieldCheck size={16} /> {ar ? 'فعّل القفل' : 'Turn on the lock'}
            </button>
          </>
        )}

        {privacy.locked && !privacy.unlocked && (
          <>
            <p className="settings-card-sub">
              {ar
                ? 'القفل شغال. المحادثات المخزنة مشفرة ومش مقروءة غير بعد ما تفتحها بكلمة السر في التبويب ده.'
                : 'The lock is on. Stored chats are ciphertext and stay unreadable until you open them with the passphrase in this tab.'}
            </p>
            <div className="field">
              <label>{ar ? 'كلمة السر' : 'Passphrase'}</label>
              <input
                className="input"
                type="password"
                value={pass}
                onChange={(e) => setPass(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void unlock();
                }}
                autoComplete="current-password"
              />
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void unlock()} disabled={busy || !pass}>
              <KeyRound size={16} /> {ar ? 'افتح' : 'Unlock'}
            </button>
          </>
        )}

        {privacy.locked && privacy.unlocked && (
          <>
            <p className="settings-card-sub">
              <LockOpen size={14} /> {ar ? 'مفتوح في التبويب ده. المفتاح في الذاكرة بس ومش بيتخزن.' : 'Unlocked in this tab. The key is in memory only and is not stored.'}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-sm" onClick={() => lockNow()}>
                <Lock size={16} /> {ar ? 'اقفل دلوقتي' : 'Lock now'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void disableLock()}>
                {ar ? 'الغاء القفل (الرسائل المقفولة هتفضل مقفولة)' : 'Remove the lock (sealed messages stay sealed)'}
              </button>
            </div>
          </>
        )}
      </section>

      <section className="card settings-card">
        <h2 className="settings-card-title">{ar ? 'إيه اللي بيتخزن بالظبط' : 'Exactly what is stored'}</h2>
        <table className="settings-facts">
          <tbody>
            {facts.map(([k, v]) => (
              <tr key={k}>
                <th>{k}</th>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="settings-card-sub">
          {ar
            ? 'المزوّد لازم يقرا الرسالة عشان يرد عليها. ده مش تشفير طرف لطرف: المخزن مقفول، والطلب لحظة إرساله بيوصل للمزوّد زي أي خدمة سحابية.'
            : 'The provider has to read the message to answer it. This is not end-to-end encryption: storage is locked, and the request is readable by the provider while it is being answered.'}
        </p>
      </section>

      <section className="card settings-card">
        <h2 className="settings-card-title">{ar ? 'طلب عدم الاحتفاظ من المزوّدين' : 'Zero-retention requests to providers'}</h2>
        {(status?.providers || []).length === 0 && <p className="settings-card-sub">{ar ? 'مفيش مزوّدين مضافين.' : 'No providers configured.'}</p>}
        <ul className="settings-list">
          {(status?.providers || []).map((p) => (
            <li key={p.id}>
              <strong>{p.name}</strong> <span className="muted">({p.host})</span> — {p.zeroRetentionFlag}
            </li>
          ))}
        </ul>
      </section>

      <section className="card settings-card">
        <h2 className="settings-card-title">{ar ? 'الخصوصية باختصار' : 'Privacy in short'}</h2>
        {ar ? (
          <div className="settings-prose" dir="rtl">
            <p>
              اللي بيتخزن على السيرفر: نص المحادثات (مشفر بمفتاحك)، عنوان المحادثة، اسم الموديل، وأرقام الاستخدام (عدد التوكنات والتكلفة). المحادثة الخاصة
              مش بتتخزن خالص — بتعيش في ذاكرة السيرفر وبس، وأول ما السيرفر يعيد التشغيل بتختفي.
            </p>
            <p>
              مدة التخزين: لحد ما تمسحها انت. مفيش حذف تلقائي، ومفيش نسخة تانية في أي مكان.
            </p>
            <p>
              المزوّد بيشوف: نص الرسالة والسياق اللي اتبعت معاها وقت الطلب، عشان يقدر يرد. بنبعت مع كل طلب علم عدم الاحتفاظ لو الـ API بتاعه بيدعمها
              (OpenAI: store=false)، وباقي المزوّدين الاحتفاظ عندهم بيتحدد بالحساب مش بالطلب.
            </p>
            <p>
              اللي مش بيتخزن: كلمة السر بتاعتك، المفتاح، ومحتوى المحادثات الخاصة. مفيش تحليلات ولا تتبّع في التطبيق.
            </p>
            <p>
              الحد الصريح: مفيش طريقة تخلي المزوّد ما يقراش الرسالة وهو بيرد عليها. اللي عملناه إن كل حاجة محفوظة عندنا تبقى غير مقروءة من غيرك.
            </p>
          </div>
        ) : (
          <div className="settings-prose">
            <p>
              Stored on the server: the chat text (sealed with your key), the chat title, the model name, and usage counters (tokens and cost). A private chat
              is not stored at all: it lives in the server's memory and disappears when the process restarts.
            </p>
            <p>How long: until you delete it. There is no automatic expiry and no second copy anywhere.</p>
            <p>
              What the provider sees: the message and the context sent with it at request time, because it has to read them to answer. Every request carries a
              no-retention flag where the API supports one (OpenAI: store=false); for the others, retention is set by the account, not by the request.
            </p>
            <p>What is not stored: your passphrase, the key, and the contents of private chats. There is no analytics or tracking in the app.</p>
            <p>The hard limit: there is no way to keep the provider from reading a message it must answer. What this does is make everything we store unreadable without you.</p>
          </div>
        )}
      </section>
    </>
  );
}
