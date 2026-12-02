import {
  ArrowRight,
  CheckCircle,
  ClockCounterClockwise,
  Code,
  Download,
  FileText,
  Play,
  ShieldCheck,
  WarningCircle,
  XCircle,
} from '@phosphor-icons/react';
import { memo, useCallback, useMemo, useState } from 'react';
import { bridge } from '../lib/bridge';
import { cx, formatDateTime, formatDuration } from '../lib/format';
import { useAppHistory } from '../state/AppContext';
import type { MigrationRecord, MigrationStatus, PageId, Tool } from '../types';
import {
  Badge,
  Button,
  ClientLogo,
  EmptyState,
  Modal,
  ProgressBar,
  SearchField,
} from '../components/ui';

type HistoryFilter = 'all' | 'running' | 'success' | 'failed' | 'rolled_back';

const statusMeta: Record<MigrationStatus, { label: string; tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }> = {
  running: { label: '运行中', tone: 'info' },
  success: { label: '成功', tone: 'success' },
  partial: { label: '部分完成', tone: 'warning' },
  failed: { label: '失败', tone: 'danger' },
  rolled_back: { label: '已回滚', tone: 'neutral' },
};

const HistoryCard = memo(function HistoryCard({
  record,
  source,
  target,
  actionId,
  onShowDetail,
  onRetry,
  onRollback,
  onNotify,
}: {
  record: MigrationRecord;
  source?: Tool;
  target?: Tool;
  actionId: string | null;
  onShowDetail: (record: MigrationRecord) => void;
  onRetry: (record: MigrationRecord) => void;
  onRollback: (record: MigrationRecord) => void;
  onNotify: (message: string, tone?: 'info' | 'success' | 'warning' | 'danger') => void;
}) {
  const meta = statusMeta[record.status];
  const StatusIcon = record.status === 'success'
    ? CheckCircle
    : record.status === 'failed'
      ? XCircle
      : record.status === 'rolled_back'
        ? ClockCounterClockwise
        : record.status === 'running'
          ? ClockCounterClockwise
          : WarningCircle;
  return (
    <article className="history-card">
      <span className={cx('history-icon', meta.tone)}><StatusIcon aria-hidden="true" /></span>
      <div className="history-main">
        <div className="history-title-line">
          <h3>{record.message ?? `${record.conversationIds.length} 条对话迁移`}</h3>
          <Badge tone={meta.tone}>{meta.label}</Badge>
        </div>
        <p>{formatDateTime(record.createdAt)} · {source?.name ?? record.sourceId} → {target?.name ?? record.targetId} · 用时 {formatDuration(record.durationSeconds)}</p>
        <div className="history-route">
          {source && <ClientLogo tool={source} size="sm" />}
          <span>{source?.name ?? record.sourceId}</span>
          <ArrowRight aria-hidden="true" />
          {target && <ClientLogo tool={target} size="sm" />}
          <span>{target?.name ?? record.targetId}</span>
          <span className="muted">{record.conversationIds.length} 条对话</span>
        </div>
        {record.status === 'running' && <ProgressBar value={record.progress} label="迁移进度" />}
        {record.error && <div className="history-error"><WarningCircle aria-hidden="true" />{record.error}</div>}
      </div>
      <div className="history-actions">
        <Button size="sm" onClick={() => onShowDetail(record)}>查看详情</Button>
        {(record.status === 'failed' || record.status === 'partial') && (
          <Button size="sm" variant="primary" disabled={actionId === record.id} onClick={() => onRetry(record)}>
            {actionId === record.id ? '正在重试…' : '重试失败部分'}
          </Button>
        )}
        {record.status === 'success' && (
          <Button size="sm" variant="ghost" disabled={actionId === record.id} onClick={() => onRollback(record)}>恢复原样</Button>
        )}
        {record.backupPath && <Button size="sm" variant="ghost" onClick={() => onNotify(`备份位置：${record.backupPath}`, 'info')}>打开备份</Button>}
      </div>
    </article>
  );
});

export function HistoryPage({ onNavigate }: { onNavigate: (page: PageId) => void }) {
  const { history, tools, recordMigration, replaceHistoryRecord, notify } = useAppHistory();
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const [query, setQuery] = useState('');
  const [detail, setDetail] = useState<MigrationRecord | null>(null);
  const [actionId, setActionId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return history.filter((record) => {
      if (filter !== 'all' && record.status !== filter) return false;
      if (!normalized) return true;
      const source = tools.find((tool) => tool.id === record.sourceId)?.name ?? record.sourceId;
      const target = tools.find((tool) => tool.id === record.targetId)?.name ?? record.targetId;
      return `${record.id} ${record.message ?? ''} ${record.error ?? ''} ${source} ${target}`
        .toLowerCase()
        .includes(normalized);
    });
  }, [filter, history, query, tools]);

  const counts = useMemo(
    () => ({
      all: history.length,
      running: history.filter((record) => record.status === 'running').length,
      success: history.filter((record) => record.status === 'success').length,
      failed: history.filter((record) => record.status === 'failed' || record.status === 'partial').length,
      rolled_back: history.filter((record) => record.status === 'rolled_back').length,
    }),
    [history],
  );

  const retry = useCallback(async (record: MigrationRecord) => {
    setActionId(record.id);
    try {
      const target = tools.find((tool) => tool.id === record.targetId);
      if (target?.running) await bridge.closeTarget(target.id);
      const failedIds = record.failedConversationIds?.length
        ? record.failedConversationIds
        : record.items?.filter((item) => item.status === 'failed').map((item) => item.conversationId) ?? [];
      const retryIds = failedIds.length > 0 ? failedIds : record.conversationIds;
      const next = await bridge.startMigration({
        sourceId: record.sourceId,
        targetId: record.targetId,
        conversationIds: retryIds,
        options: {
          duplicatePolicy: 'copy',
          backup: true,
          sensitiveInfo: 'prompt',
          concurrency: 2,
          failurePolicy: 'pause',
        },
      });
      recordMigration(next);
      setDetail(null);
      notify(next.message ?? '重试结束', next.status === 'success' ? 'success' : next.status === 'partial' ? 'warning' : 'danger');
    } catch (error) {
      notify(error instanceof Error ? error.message : '重试时遇到问题', 'danger');
    } finally {
      setActionId(null);
    }
  }, [tools, recordMigration, notify]);

  const rollback = useCallback(async (record: MigrationRecord) => {
    if (!window.confirm('确认恢复这次迁移前的状态吗？源对话会始终保留。')) return;
    setActionId(record.id);
    try {
      const next = await bridge.rollbackMigration(record.id);
      replaceHistoryRecord(next);
      setDetail(null);
      notify('已恢复原样', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '恢复原样时遇到问题', 'danger');
    } finally {
      setActionId(null);
    }
  }, [replaceHistoryRecord, notify]);

  const filters: Array<{ id: HistoryFilter; label: string }> = [
    { id: 'all', label: '全部' },
    { id: 'running', label: '运行中' },
    { id: 'success', label: '成功' },
    { id: 'failed', label: '失败' },
    { id: 'rolled_back', label: '已回滚' },
  ];

  return (
    <section className="page history-page" aria-labelledby="historyTitle">
      <div className="page-header">
        <div>
          <span className="page-kicker">每次迁移都有记录</span>
          <h1 id="historyTitle">迁移记录</h1>
          <p>出问题可以找回原文或重试，所有写操作都保留备份。</p>
        </div>
        <Button variant="primary" onClick={() => onNavigate('migrate')}>新建迁移 <ArrowRight aria-hidden="true" /></Button>
      </div>

      <div className="history-summary">
        <div><span className="summary-icon success"><CheckCircle aria-hidden="true" /></span><span>成功<strong>{counts.success}</strong></span></div>
        <div><span className="summary-icon warning"><WarningCircle aria-hidden="true" /></span><span>需要处理<strong>{counts.failed}</strong></span></div>
        <div><span className="summary-icon info"><ClockCounterClockwise aria-hidden="true" /></span><span>运行中<strong>{counts.running}</strong></span></div>
        <div><span className="summary-icon neutral"><ShieldCheck aria-hidden="true" /></span><span>已回滚<strong>{counts.rolled_back}</strong></span></div>
      </div>

      <div className="history-toolbar">
        <div className="filter-tabs" role="group" aria-label="按状态筛选">
          {filters.map((item) => (
            <button
              type="button"
              key={item.id}
              className={cx(filter === item.id && 'is-active')}
              aria-pressed={filter === item.id}
              onClick={() => setFilter(item.id)}
            >
              {item.label}<span>{counts[item.id]}</span>
            </button>
          ))}
        </div>
        <SearchField value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索记录、工具或任务 ID" aria-label="搜索迁移记录" />
      </div>

      <div className="history-list">
        {filtered.length === 0 && (
          <EmptyState title="这里还没有记录" description="完成一次迁移后，进度、结果和备份会显示在这里。" action={<Button onClick={() => onNavigate('migrate')}>去迁移对话</Button>} />
        )}
        {filtered.map((record) => (
          <HistoryCard
            key={record.id}
            record={record}
            source={tools.find((tool) => tool.id === record.sourceId)}
            target={tools.find((tool) => tool.id === record.targetId)}
            actionId={actionId}
            onShowDetail={setDetail}
            onRetry={retry}
            onRollback={rollback}
            onNotify={notify}
          />
        ))}
      </div>

      <Modal
        open={detail !== null}
        onClose={() => setDetail(null)}
        title={detail?.message ?? '迁移详情'}
        description={detail?.id}
        className="history-detail-modal"
      >
        {detail && (
          <>
            <div className="detail-status-row">
              <Badge tone={statusMeta[detail.status].tone}>{statusMeta[detail.status].label}</Badge>
              <span>{formatDateTime(detail.createdAt)}</span>
              <span>用时 {formatDuration(detail.durationSeconds)}</span>
            </div>
            {detail.status === 'running' && <ProgressBar value={detail.progress} label="迁移进度" />}
            <div className="stage-list">
              <div className="stage is-done"><span><CheckCircle aria-hidden="true" /></span><div><strong>预检与备份</strong><small>目标状态、格式和写前备份</small></div></div>
              <div className={cx('stage', detail.status === 'running' ? 'is-active' : 'is-done')}><span>{detail.status === 'running' ? '2' : <CheckCircle aria-hidden="true" />}</span><div><strong>读取与转换</strong><small>{detail.conversationIds.length} 条对话</small></div></div>
              <div className={cx('stage', detail.status === 'success' || detail.status === 'rolled_back' ? 'is-done' : detail.status === 'failed' ? 'is-error' : '')}><span>{detail.status === 'success' || detail.status === 'rolled_back' ? <CheckCircle aria-hidden="true" /> : '3'}</span><div><strong>写入与校验</strong><small>{detail.status === 'failed' ? detail.error : '迁移结果已记录'}</small></div></div>
            </div>
            <div className="detail-info-grid">
              <div><FileText aria-hidden="true" /><span>对话 ID<strong>{detail.conversationIds.join('、')}</strong></span></div>
              <div><Code aria-hidden="true" /><span>任务 ID<strong>{detail.id}</strong></span></div>
              {detail.backupPath && <div><Download aria-hidden="true" /><span>备份位置<strong>{detail.backupPath}</strong></span></div>}
            </div>
            <div className="modal-actions">
              {(detail.status === 'failed' || detail.status === 'partial') && <Button variant="primary" disabled={actionId === detail.id} onClick={() => retry(detail)}><Play aria-hidden="true" />重试失败部分</Button>}
              {detail.status === 'success' && <Button variant="secondary" disabled={actionId === detail.id} onClick={() => rollback(detail)}>恢复原样</Button>}
              <Button variant="ghost" onClick={() => setDetail(null)}>关闭</Button>
            </div>
          </>
        )}
      </Modal>
    </section>
  );
}
