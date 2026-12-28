import { useState } from 'react';
import { AlertTriangle, Check, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import type { PendingApproval } from '../../shared/types';
import { useApp } from '../store';
import { cx } from '../lib/format';

export function kindLabelKey(kind: string): 'write' | 'shell' | 'network' | 'destructive' | 'read' {
  if (kind === 'write' || kind === 'shell' || kind === 'network' || kind === 'destructive') return kind;
  return 'read';
}

export function ApprovalCard({ approval, compact }: { approval: PendingApproval; compact?: boolean }) {
  const t = useApp((s) => s.t);
  const resolveApproval = useApp((s) => s.resolveApproval);
  const [busy, setBusy] = useState<'approve' | 'deny' | 'remember' | null>(null);
  const [showArgs, setShowArgs] = useState(false);

  const act = async (decision: 'approve' | 'deny', remember: boolean) => {
    setBusy(decision === 'deny' ? 'deny' : remember ? 'remember' : 'approve');
    try {
      await resolveApproval(approval.approvalId, decision, remember);
    } finally {
      setBusy(null);
    }
  };

  const destructive = approval.kind === 'destructive' || approval.alwaysAsk;
  const argsText = (() => {
    try {
      return JSON.stringify(approval.args, null, 2);
    } catch {
      return String(approval.args);
    }
  })();
  const hasDiff = !!approval.diff && approval.diff.trim().length > 0;

  return (
    <div className={cx('approval-card', destructive && 'destructive', compact && 'compact')} role="alertdialog" aria-label={t('chat.approveTitle')}>
      <div className="approval-head">
        <div className={cx('approval-icon', destructive && 'danger')}>
          {destructive ? <ShieldAlert size={20} /> : <ShieldCheck size={20} />}
        </div>
        <div className="approval-heading">
          <div className="approval-title-row">
            <strong>{approval.title || t('chat.approveTitle')}</strong>
            <span className={cx('kind-chip', `kind-${approval.kind}`)}>{approval.tool}</span>
          </div>
          <div className="approval-summary">{approval.summary}</div>
        </div>
      </div>

      {approval.details && <pre className="approval-details">{approval.details}</pre>}

      {hasDiff && (
        <div className="approval-diff">
          <div className="diff-title">{t('live.ev.file_diff')}</div>
          <pre className="diff-pre">
            {approval.diff!.split('\n').slice(0, 260).map((line, i) => (
              <div
                key={i}
                className={cx(
                  'diff-line',
                  line.startsWith('+') && !line.startsWith('+++') && 'add',
                  line.startsWith('-') && !line.startsWith('---') && 'del',
                  line.startsWith('@@') && 'hunk',
                )}
              >
                {line || ' '}
              </div>
            ))}
          </pre>
        </div>
      )}

      <div className="approval-args">
        <button type="button" className="link-btn" onClick={() => setShowArgs((v) => !v)}>
          {showArgs ? t('message.showLess') : `${t('message.args')} (${t('message.showMore')})`}
        </button>
        {showArgs && <pre className="args-pre">{argsText.slice(0, 6000)}</pre>}
      </div>

      {approval.alwaysAsk && (
        <div className="approval-note">
          <AlertTriangle size={14} /> {t('chat.alwaysAskNote')}
        </div>
      )}
      {destructive && !approval.alwaysAsk && (
        <div className="approval-note">
          <AlertTriangle size={14} /> {t('chat.destructiveNote')}
        </div>
      )}

      <div className="approval-actions">
        <button type="button" className="btn btn-ghost deny-btn" disabled={!!busy} onClick={() => void act('deny', false)}>
          <X size={15} /> {busy === 'deny' ? '…' : t('chat.deny')}
        </button>
        {approval.canRemember && (
          <button type="button" className="btn btn-outline" disabled={!!busy} onClick={() => void act('approve', true)}>
            {busy === 'remember' ? '…' : t('chat.approveRemember')}
          </button>
        )}
        <button type="button" className="btn btn-primary" disabled={!!busy} onClick={() => void act('approve', false)}>
          <Check size={15} /> {busy === 'approve' ? '…' : t('chat.approve')}
        </button>
      </div>
    </div>
  );
}
