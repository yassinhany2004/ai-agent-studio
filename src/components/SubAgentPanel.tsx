import { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, CircleDashed, Clock, Loader2, Network, XCircle } from 'lucide-react';
import type { SubAgentBatchView, SubAgentState, SubAgentView } from '../../shared/types';
import { cx, formatCost, formatDuration } from '../lib/format';
import { useApp } from '../store';
import type { I18nKey } from '../i18n';

/**
 * The split, made visible: every fan-out the main agent started, each worker's
 * task, its state, its cost and its result.
 *
 * The panel is built from the `subagent` events on the session's own stream, so
 * it shows up while the workers are running (not only at the end) and rebuilds
 * itself when a recorded session is replayed.
 */

function stateIcon(state: SubAgentState) {
  if (state === 'running') return <Loader2 size={13} className="spin" />;
  if (state === 'done') return <CheckCircle2 size={13} />;
  if (state === 'failed' || state === 'timeout') return <XCircle size={13} />;
  if (state === 'stopped') return <CircleDashed size={13} />;
  return <Clock size={13} />;
}

const STATE_KEY: Record<SubAgentState, I18nKey> = {
  queued: 'subagent.state.queued',
  running: 'subagent.state.running',
  done: 'subagent.state.done',
  failed: 'subagent.state.failed',
  timeout: 'subagent.state.timeout',
  stopped: 'subagent.state.stopped',
};

function WorkerRow({ item }: { item: SubAgentView }) {
  const t = useApp((s) => s.t);
  const [open, setOpen] = useState(false);
  const hasBody = Boolean(item.result || item.error);
  return (
    <li className={cx('subagent-row', `is-${item.state}`)}>
      <button type="button" className="subagent-row-head" onClick={() => hasBody && setOpen((v) => !v)} aria-expanded={open}>
        <span className="subagent-state" title={t(STATE_KEY[item.state])}>
          {stateIcon(item.state)}
        </span>
        <span className="subagent-label">{item.label}</span>
        <span className="subagent-task">{item.task}</span>
        <span className="subagent-meta">
          {item.durationMs ? <span>{formatDuration(item.durationMs)}</span> : null}
          {item.steps ? <span>{t('subagent.steps', { count: item.steps })}</span> : null}
          {item.usage?.cost ? <span>{formatCost(item.usage.cost)}</span> : null}
          {hasBody ? open ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
        </span>
      </button>
      {open && hasBody ? (
        <div className="subagent-body">
          {item.result ? <div className="subagent-result">{item.result}</div> : null}
          {item.error ? <div className="subagent-error">{item.error}</div> : null}
        </div>
      ) : null}
    </li>
  );
}

function BatchCard({ batch }: { batch: SubAgentBatchView }) {
  const t = useApp((s) => s.t);
  const running = batch.items.filter((i) => i.state === 'running' || i.state === 'queued').length;
  const done = batch.items.filter((i) => i.state === 'done').length;
  return (
    <div className={cx('subagent-batch', running ? 'is-running' : 'is-settled')}>
      <div className="subagent-batch-head">
        <Network size={14} />
        <strong>{t('subagent.title')}</strong>
        <span className="subagent-batch-meta">
          {t('subagent.count', { count: batch.items.length, parallel: Math.min(batch.concurrency, batch.items.length) })}
        </span>
        {batch.wallMs ? (
          <span className="subagent-batch-meta">
            {t('subagent.timing', { wall: formatDuration(batch.wallMs), seq: formatDuration(batch.sequentialMs || 0) })}
          </span>
        ) : null}
        {batch.usage?.cost ? <span className="subagent-batch-meta">{formatCost(batch.usage.cost)}</span> : null}
        <span className="subagent-batch-status">
          {running ? `${done}/${batch.items.length}` : t('subagent.settled')}
        </span>
      </div>
      <ul className="subagent-list">
        {batch.items.map((item) => (
          <WorkerRow key={item.index} item={item} />
        ))}
      </ul>
      <div className="subagent-foot">{t('subagent.mergeNote')}</div>
    </div>
  );
}

export function SubAgentPanel({ batches }: { batches: SubAgentBatchView[] }) {
  if (!batches.length) return null;
  return (
    <div className="subagent-dock" role="region" aria-live="polite">
      {batches.map((batch) => (
        <BatchCard key={batch.batchId} batch={batch} />
      ))}
    </div>
  );
}
