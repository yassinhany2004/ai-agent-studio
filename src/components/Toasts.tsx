import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useApp } from '../store';
import { cx } from '../lib/format';

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  if (!toasts.length) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => {
        const Icon = t.kind === 'success' ? CheckCircle2 : t.kind === 'error' ? XCircle : t.kind === 'warning' ? AlertTriangle : Info;
        return (
          <div key={t.id} className={cx('toast', `toast-${t.kind}`)}>
            <Icon size={18} className="toast-icon" />
            <div className="toast-text">{t.message}</div>
            <button type="button" className="toast-close" onClick={() => dismiss(t.id)} aria-label="dismiss">
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function ConfirmHost() {
  const req = useApp((s) => s.confirmReq);
  const resolve = useApp((s) => s.resolveConfirm);
  if (!req) return null;
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) resolve(false);
      }}
    >
      <div className="modal-panel modal-sm confirm-panel" role="alertdialog" aria-modal="true">
        <div className="confirm-icon-wrap">
          <AlertTriangle size={22} />
        </div>
        <h2 className="modal-title">{req.title}</h2>
        <p className="confirm-message">{req.message}</p>
        <div className="confirm-actions">
          <button type="button" className="btn btn-ghost" onClick={() => resolve(false)} data-autofocus>
            {req.cancelLabel}
          </button>
          <button type="button" className={cx('btn', req.danger ? 'btn-danger' : 'btn-primary')} onClick={() => resolve(true)}>
            {req.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
