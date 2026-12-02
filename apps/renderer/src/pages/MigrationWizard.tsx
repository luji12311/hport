import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle,
  ClockCounterClockwise,
  Code,
  Info,
  ListChecks,
  LockKey,
  Play,
  ShieldCheck,
  WarningCircle,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useState } from 'react';
import { bridge } from '../lib/bridge';
import { cx, formatDuration } from '../lib/format';
import { useApp } from '../state/AppContext';
import type {
  MigrationCheck,
  MigrationOptions,
  MigrationProgress,
  MigrationRecord,
  PageId,
  Tool,
} from '../types';
import { ConversationPicker } from '../components/ConversationPicker';
import { SourceProjectSummary } from '../components/SourceProjectSummary';
import { ToolPicker } from '../components/ToolPicker';
import { summarizeSourceProjects } from '../lib/projectSummary';
import {
  Badge,
  Button,
  ClientLogo,
  InlineNotice,
  Modal,
  ProgressBar,
  Switch,
  ToolStateBadge,
} from '../components/ui';

const stepCopy = [
  { title: '选择工具', description: '从哪里，搬到哪里' },
  { title: '选择对话', description: '勾选要搬走的内容' },
  { title: '检查并迁移', description: '默认选项已处理好' },
];

const defaultOptions: MigrationOptions = {
  duplicatePolicy: 'copy',
  backup: true,
  sensitiveInfo: 'prompt',
  concurrency: 2,
  failurePolicy: 'pause',
  targetMode: 'reuse-source-project',
};

export function MigrationWizard({ onNavigate }: { onNavigate: (page: PageId) => void }) {
  const {
    tools,
    conversations,
    selectedIds,
    toggleSelected,
    setManySelected,
    settings,
    refresh,
    recordMigration,
    replaceHistoryRecord,
    notify,
  } = useApp();
  const [step, setStep] = useState(1);
  const [sourceId, setSourceId] = useState(settings.defaultSourceId);
  const [targetId, setTargetId] = useState(settings.defaultTargetId);
  const [pickerSide, setPickerSide] = useState<'source' | 'target' | null>(null);
  const [options, setOptions] = useState<MigrationOptions>({
    ...defaultOptions,
    backup: settings.autoBackup,
    concurrency: settings.concurrency,
    targetMode: tools.find((tool) => tool.id === settings.defaultTargetId)?.kind === 'ide' ? 'choose-existing' : 'reuse-source-project',
  });
  const [sensitiveConfirmed, setSensitiveConfirmed] = useState(false);
  const [showSubagents, setShowSubagents] = useState(false);
  const [check, setCheck] = useState<MigrationCheck | null>(null);
  const [checkLoading, setCheckLoading] = useState(false);
  const [checkNonce, setCheckNonce] = useState(0);
  const [closingTarget, setClosingTarget] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [progress, setProgress] = useState<MigrationProgress | null>(null);
  const [result, setResult] = useState<MigrationRecord | null>(null);
  const [targetHealth, setTargetHealth] = useState<'unknown' | 'ok' | 'issue'>('unknown');
  const [confirmRollbackOpen, setConfirmRollbackOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    console.info('[migration] step-change', JSON.stringify({ step, sourceId, targetId, selected: selectedIds.size }));
  }, [step, sourceId, targetId, selectedIds.size]);

  const sourceTool = tools.find((tool) => tool.id === sourceId) ?? tools[0];
  const targetTool = tools.find((tool) => tool.id === targetId) ?? tools.find((tool) => tool.recommended) ?? tools[1];
  const sourceConversations = useMemo(
    () => conversations.filter((conversation) => conversation.sourceId === sourceId && conversation.lifecycle === "active" && (showSubagents || conversation.sessionKind !== "subagent")),
    [conversations, sourceId, showSubagents],
  );
  const selectedForSource = useMemo(
    () => sourceConversations.filter((conversation) => selectedIds.has(conversation.id) && !conversation.disabled),
    [selectedIds, sourceConversations],
  );
  const selectedOtherSource = selectedIds.size - selectedForSource.length;
  const selectedMessages = selectedForSource.reduce((sum, conversation) => sum + conversation.messageCount, 0);
  const projects = useMemo(() => {
    const map = new Map<string, { id: string; name: string; path?: string; description?: string }>();
    sourceConversations.forEach((conversation) => {
      const id = conversation.projectId ?? 'ungrouped';
      if (!map.has(id)) {
        map.set(id, {
          id,
          name: conversation.projectName ?? '未分组对话',
          path: conversation.projectPath,
          description: id === 'ungrouped' ? '没有项目信息，也可以单独迁移' : undefined,
        });
      }
    });
    return Array.from(map.values());
  }, [sourceConversations]);
  const targetProjects = useMemo(() => {
    const map = new Map<string, { id: string; name: string; path?: string }>();
    conversations.forEach((conversation) => {
      if (conversation.sourceId !== targetId || conversation.lifecycle !== "active") return;
      const id = conversation.projectId ?? 'ungrouped';
      if (id === 'ungrouped' || map.has(id)) return;
      map.set(id, {
        id,
        name: conversation.projectName ?? id,
        path: conversation.projectPath,
      });
    });
    return Array.from(map.values());
  }, [conversations, targetId]);
  const selectedTargetProject = targetProjects.find((project) => project.id === options.targetProjectId);
  const sourceProjectSummary = useMemo(() => summarizeSourceProjects(selectedForSource), [selectedForSource]);
  const targetLocationError = options.targetMode === 'custom-path' && !options.targetPath?.trim()
    ? '请填写自定义目标路径'
    : options.targetMode === 'choose-existing' && !options.targetProjectId
      ? '请选择一个已有的目标项目'
      : undefined;

  useEffect(() => {
    if (!tools.some((tool) => tool.id === sourceId) && tools[0]) setSourceId(tools[0].id);
  }, [sourceId, tools]);

  useEffect(() => {
    if (!tools.some((tool) => tool.id === targetId)) {
      const recommended = tools.find((tool) => tool.recommended && tool.writable && tool.id !== sourceId);
      setTargetId(recommended?.id ?? tools.find((tool) => tool.writable && tool.id !== sourceId)?.id ?? tools[0]?.id);
    }
  }, [sourceId, targetId, tools]);

  useEffect(() => {
    setOptions((current) => {
      if (current.targetMode !== 'choose-existing') return current;
      if (current.targetProjectId && targetProjects.some((project) => project.id === current.targetProjectId)) return current;
      return {
        ...current,
        targetMode: targetTool?.kind === 'ide' ? 'custom-path' : 'reuse-source-project',
        targetProjectId: undefined,
        targetPath: targetTool?.kind === 'ide' ? current.targetPath ?? '' : undefined,
      };
    });
  }, [targetProjects, targetTool?.kind]);

  const selectTargetMode = (targetMode: NonNullable<MigrationOptions['targetMode']>) => {
    setOptions((current) => {
      if (targetMode === 'reuse-source-project') {
        return { ...current, targetMode, targetProjectId: undefined, targetPath: undefined };
      }
      if (targetMode === 'custom-path') {
        return { ...current, targetMode, targetProjectId: undefined, targetPath: current.targetPath ?? '' };
      }
      const project = targetProjects.find((item) => item.id === current.targetProjectId) ?? targetProjects[0];
      return { ...current, targetMode, targetProjectId: project?.id, targetPath: project?.path };
    });
    setError(null);
  };

  const requestKey = `${sourceId}:${targetId}:${selectedForSource.map((item) => item.id).sort().join(',')}:${JSON.stringify(options)}`;

  useEffect(() => {
    if (step !== 3 || result || selectedForSource.length === 0) return;
    let cancelled = false;
    console.info('[migration] inspect-start', JSON.stringify({ sourceId, targetId, count: selectedForSource.length }));
    setCheckLoading(true);
    setCheck(null);
    bridge
      .inspectMigration({
        sourceId,
        targetId,
        conversationIds: selectedForSource.map((item) => item.id),
        options,
      })
      .then((next) => {
        console.info('[migration] inspect-complete', JSON.stringify({ canStart: next.canStart, warnings: next.warnings }));
        if (!cancelled) setCheck(next);
      })
      .catch((reason: unknown) => {
        console.error('[migration] inspect-error', reason);
        if (!cancelled) setError(reason instanceof Error ? reason.message : '迁移检查失败');
      })
      .finally(() => {
        if (!cancelled) setCheckLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // requestKey captures every input that affects the preflight result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkNonce, requestKey, result, step]);

  const openToolPicker = (side: 'source' | 'target') => setPickerSide(side);

  const selectTool = (tool: Tool) => {
    if (!pickerSide) return;
    if (pickerSide === 'source') {
      setSourceId(tool.id);
      if (tool.id === targetId) {
        const nextTarget = tools.find((item) => item.recommended && item.writable && item.id !== tool.id)
          ?? tools.find((item) => item.writable && item.id !== tool.id);
        if (nextTarget) setTargetId(nextTarget.id);
      }
    } else {
      setTargetId(tool.id);
      setOptions((current) => ({
        ...current,
        targetMode: tool.kind === 'ide' ? 'choose-existing' : 'reuse-source-project',
        targetProjectId: undefined,
        targetPath: tool.kind === 'ide' ? current.targetPath ?? '' : undefined,
      }));
    }
    setPickerSide(null);
    setResult(null);
    setError(null);
  };

  const closeTarget = async () => {
    if (!targetTool) return;
    setClosingTarget(true);
    try {
      await bridge.closeTarget(targetTool.id);
      await refresh();
      setCheckNonce((value) => value + 1);
      notify('目标工具已关闭，可以继续迁移', 'success');
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : '关闭目标工具时遇到问题', 'danger');
    } finally {
      setClosingTarget(false);
    }
  };

  const startMigration = async () => {
    if (!check?.canStart || selectedForSource.length === 0) return;
    console.info('[migration] start-click', JSON.stringify({ sourceId, targetId, count: selectedForSource.length }));
    setMigrating(true);
    setError(null);
    setProgress({
      taskId: 'preparing',
      progress: 0,
      stage: '准备迁移',
      completed: 0,
      failed: 0,
      total: selectedForSource.length,
      message: '正在检查目标工具…',
    });
    try {
      const record = await bridge.startMigration(
        {
          sourceId,
          targetId,
          conversationIds: selectedForSource.map((item) => item.id),
          options: { ...options, sensitiveInfoConfirmed: sensitiveConfirmed },
        },
        setProgress,
      );
      console.info('[migration] start-complete', JSON.stringify({ id: record.id, status: record.status, message: record.message }));
      recordMigration(record);
      setResult(record);
      notify(record.message ?? (record.status === 'success' ? '迁移完成' : '迁移结束，请查看结果'), record.status === 'success' ? 'success' : record.status === 'partial' ? 'warning' : 'danger');
    } catch (reason) {
      console.error('[migration] start-error', reason);
      const message = reason instanceof Error ? reason.message : '这一步没完成，已经完成的对话都还在。';
      setError(message);
      notify(message, 'danger');
    } finally {
      setMigrating(false);
    }
  };

  const retryFailed = async () => {
    if (!result) return;
    const failedIds = (result as MigrationRecord & { failedConversationIds?: string[] }).failedConversationIds ?? result.conversationIds;
    if (failedIds.length === 0) return;
    setMigrating(true);
    setError(null);
    setProgress({ taskId: 'retry', progress: 0, stage: '重试失败部分', completed: 0, failed: 0, total: failedIds.length, message: '正在重试失败对话…' });
    try {
      const record = await bridge.startMigration({ sourceId, targetId, conversationIds: failedIds, options: { ...options, sensitiveInfoConfirmed: true } }, setProgress);
      recordMigration(record);
      setResult(record);
      notify(record.message ?? '重试结束', record.status === 'success' ? 'success' : record.status === 'partial' ? 'warning' : 'danger');
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '重试失败，请查看迁移记录';
      setError(message);
      notify(message, 'danger');
    } finally {
      setMigrating(false);
    }
  };

  const openTarget = async () => {
    if (!result) return;
    try {
      await bridge.openTarget(result.targetId);
      notify(`已打开 ${targetTool?.name ?? '目标工具'}`, 'success');
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : '打开目标工具时遇到问题', 'danger');
    }
  };

  const rollback = () => setConfirmRollbackOpen(true);

  const confirmRollback = async () => {
    if (!result) return;
    setConfirmRollbackOpen(false);
    try {
      const record = await bridge.rollbackMigration(result.id);
      replaceHistoryRecord(record);
      setResult(record);
      notify(record.status === 'rolled_back' ? '已恢复迁移前状态' : '部分内容已恢复，请查看迁移记录', record.status === 'rolled_back' ? 'success' : 'warning');
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : '恢复原样时遇到问题', 'danger');
    }
  };

  const resetWizard = () => {
    setStep(1);
    setResult(null);
    setError(null);
    setProgress(null);
    setCheck(null);
    setTargetHealth('unknown');
  };

  const canGoNext = step === 1 ? Boolean(sourceTool && targetTool && sourceTool.id !== targetTool.id) : selectedForSource.length > 0;
  const resultIsSuccess = result?.status === 'success';
  const resultIsPartial = result?.status === 'partial';
  const resultIsFailed = result?.status === 'failed';
  const resultIsRolledBack = result?.status === 'rolled_back';

  return (
    <section className={cx('page migrate-page', step === 3 && !result && 'is-review-step')} aria-labelledby="migrateTitle">
      <div className="page-header migrate-header">
        <div>
          <span className="page-kicker">跨工具 · 本地迁移</span>
          <h1 id="migrateTitle">迁移 AI 对话</h1>
          <p>选择来源和目标，勾选对话即可。原对话始终保留。</p>
        </div>
        <div className="migrate-hero-meta" aria-label="迁移环境">
          <span className="hero-metric"><strong>{tools.length}</strong><span>个 AI 工具已识别</span></span>
          <span className="hero-local"><ShieldCheck aria-hidden="true" />本地处理</span>
        </div>
      </div>

      <div className="wizard-shell">
        <ol className="stepper" aria-label="迁移步骤">
          {stepCopy.map((item, index) => {
            const stepNumber = index + 1;
            const done = step > stepNumber || Boolean(result);
            const active = step === stepNumber && !result;
            return (
              <li key={item.title} className={cx(done && 'is-done', active && 'is-active')} aria-current={active ? 'step' : undefined}>
                <span>{done ? <Check aria-hidden="true" /> : stepNumber}</span>
                <div><strong>{item.title}</strong><small>{item.description}</small></div>
              </li>
            );
          })}
        </ol>

        <div className="wizard-content">
          {step === 1 && (
            <div className="wizard-step">
              <div className="section-heading">
                <div><h2>选择从哪里搬、搬到哪里</h2><p>已自动识别本机工具，默认目标选择了最稳妥的一个。</p></div>
                <Badge tone="success"><Check aria-hidden="true" />自动检查已开启</Badge>
              </div>

              <div className="route-grid">
                <button type="button" className="route-card" onClick={() => openToolPicker('source')} aria-haspopup="dialog" aria-expanded={pickerSide === 'source'}>
                  <span className="route-label">从哪里搬</span>
                  {sourceTool && (
                    <span className="route-main">
                      <ClientLogo tool={sourceTool} size="lg" />
                      <span><strong>{sourceTool.name}</strong><small>{sourceTool.sessionCount} 条对话</small></span>
                    </span>
                  )}
                  <span className="route-change">更换 <ArrowRight aria-hidden="true" /></span>
                </button>
                <div className="route-arrow" aria-hidden="true"><ArrowRight /></div>
                <button type="button" className="route-card is-recommended" onClick={() => openToolPicker('target')} aria-haspopup="dialog" aria-expanded={pickerSide === 'target'}>
                  <span className="route-label">搬到哪里</span>
                  {targetTool && (
                    <span className="route-main">
                      <ClientLogo tool={targetTool} size="lg" />
                      <span><strong>{targetTool.name}</strong><small>{targetTool.writable ? '可以完整接收对话' : '当前为只读'}</small></span>
                    </span>
                  )}
                  <span className="route-change">更换 <ArrowRight aria-hidden="true" /></span>
                </button>
              </div>

              <InlineNotice tone="success" title={`${sourceTool?.sessionCount ?? 0} 条对话可以迁移`}>
                系统会自动检查格式、备份和同名冲突，不需要手动理解技术细节。
              </InlineNotice>

              <div className="tool-overview">
                <div className="section-head compact"><div><h3>已发现的工具</h3><p>连接状态和可写入能力一目了然。</p></div></div>
                <div className="tool-grid">
                  {tools.map((tool) => (
                    <button
                      type="button"
                      key={tool.id}
                      className={cx('tool-tile', tool.id === sourceId && 'is-source', tool.id === targetId && 'is-target')}
                      onClick={() => {
                        if (tool.id === sourceId) openToolPicker('target');
                        else openToolPicker(tool.writable ? 'target' : 'source');
                      }}
                    >
                      <ClientLogo tool={tool} />
                      <span><strong>{tool.name}</strong><small>{tool.sessionCount} 条对话</small></span>
                      <ToolStateBadge tool={tool} />
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="wizard-step">
              <div className="section-heading">
                <div><h2>选择要搬走的对话</h2><p>可以按项目快速勾选，也可以展开项目只选里面的几条。</p></div>
                <Badge tone="info">{sourceTool?.name} → {targetTool?.name}</Badge>
              </div>
              <div className="subagent-filter">
                <Switch checked={showSubagents} onChange={setShowSubagents} label="显示子代理会话" />
                <span>显示子代理会话</span>
              </div>
              {selectedOtherSource > 0 && (
                <InlineNotice tone="info" title={`其他来源还有 ${selectedOtherSource} 条已选对话`}>
                  当前迁移只包含 {sourceTool?.name} 的对话，之前的选择会继续保留。
                </InlineNotice>
              )}
              <ConversationPicker
                conversations={sourceConversations}
                projects={projects}
                selectedIds={selectedIds}
                onToggle={toggleSelected}
                onSetMany={setManySelected}
              />
            </div>
          )}

          {step === 3 && !result && (
            <div className="wizard-step">
              <div className="section-heading">
                <div><h2>检查一下，就可以开始</h2><p>系统已经自动完成兼容性检查、备份和冲突处理设置。</p></div>
                {checkLoading ? <Badge tone="info">正在检查…</Badge> : check?.canStart ? <Badge tone="success"><Check aria-hidden="true" />检查通过</Badge> : <Badge tone="warning">需要处理</Badge>}
              </div>

              <fieldset className="target-location-card" aria-describedby="target-location-help">
                <legend>目标位置</legend>
                <p id="target-location-help">{targetTool?.kind === 'ide' ? 'IDE 型工具按工作区组织。默认选择已有工作区；没有可用工作区时使用自定义目录。' : '选择迁移后的项目。默认复用源项目，目标工具会按需创建同名项目。'}</p>
                <div className="target-mode-grid">
                  <label className={cx('target-mode-option', options.targetMode === 'reuse-source-project' && 'is-selected')}>
                    <input type="radio" name="targetMode" value="reuse-source-project" checked={options.targetMode === 'reuse-source-project'} onChange={() => selectTargetMode('reuse-source-project')} />
                    <span><strong>{targetTool?.kind === 'ide' ? '复用源工作区' : '复用源项目'}</strong><SourceProjectSummary summary={sourceProjectSummary} /></span>
                  </label>
                  <label className={cx('target-mode-option', options.targetMode === 'choose-existing' && 'is-selected', targetProjects.length === 0 && 'is-disabled')}>
                    <input type="radio" name="targetMode" value="choose-existing" checked={options.targetMode === 'choose-existing'} disabled={targetProjects.length === 0} onChange={() => selectTargetMode('choose-existing')} />
                    <span><strong>{targetTool?.kind === 'ide' ? '选择已有工作区' : '选择已有项目'}</strong><small>{targetProjects.length > 0 ? `从 ${targetTool?.name ?? '目标工具'} 的 ${targetProjects.length} 个${targetTool?.kind === 'ide' ? '工作区' : '项目'}中选择` : `目标工具暂无已有${targetTool?.kind === 'ide' ? '工作区' : '项目'}`}</small></span>
                  </label>
                  <label className={cx('target-mode-option', options.targetMode === 'custom-path' && 'is-selected')}>
                    <input type="radio" name="targetMode" value="custom-path" checked={options.targetMode === 'custom-path'} onChange={() => selectTargetMode('custom-path')} />
                    <span><strong>自定义路径</strong><small>指定一个目录作为项目或工作区</small></span>
                  </label>
                </div>
                {options.targetMode === 'choose-existing' && (
                  <label className="target-location-field">
                    <span>目标项目</span>
                    <select value={options.targetProjectId ?? ''} onChange={(event) => {
                      const project = targetProjects.find((item) => item.id === event.target.value);
                      setOptions((current) => ({ ...current, targetProjectId: project?.id, targetPath: project?.path }));
                      setError(null);
                    }} aria-invalid={Boolean(targetLocationError)} aria-describedby={targetLocationError ? 'target-project-error' : undefined}>
                      <option value="">请选择目标项目</option>
                      {targetProjects.map((project) => <option key={project.id} value={project.id}>{project.name}{project.path ? ` · ${project.path}` : ''}</option>)}
                    </select>
                    {targetLocationError && <small id="target-project-error" className="field-error" role="alert">{targetLocationError}</small>}
                  </label>
                )}
                {options.targetMode === 'custom-path' && (
                  <label className="target-location-field">
                    <span>目标目录</span>
                    <input
                      type="text"
                      value={options.targetPath ?? ''}
                      placeholder="例如 E:\projects\HarnessBridge"
                      autoCapitalize="off"
                      spellCheck={false}
                      onChange={(event) => {
                        setOptions((current) => ({ ...current, targetPath: event.target.value }));
                        setError(null);
                      }}
                      onBlur={() => setOptions((current) => ({ ...current, targetPath: current.targetPath?.trim() ?? '' }))}
                      aria-invalid={Boolean(targetLocationError)}
                      aria-describedby={targetLocationError ? 'target-path-error' : 'target-path-help'}
                    />
                    {targetLocationError ? <small id="target-path-error" className="field-error" role="alert">{targetLocationError}</small> : <small id="target-path-help">目录不存在时会创建；原生会话文件仍由目标工具按自身格式保存。</small>}
                  </label>
                )}
              </fieldset>

              {checkLoading && <div className="check-loading"><span className="spinner" />正在读取对话并检查目标工具…</div>}

              {check && (
                <>
                  <div className="review-overview-grid">
                  <div className="confirm-card">
                    <div className="confirm-route">
                      {sourceTool && <ClientLogo tool={sourceTool} />}
                      <strong>{sourceTool?.name}</strong>
                      <ArrowRight aria-hidden="true" />
                      {targetTool && <ClientLogo tool={targetTool} />}
                      <strong>{targetTool?.name}</strong>
                      <span className="confirm-count">{check.conversationIds.length} 条对话 · {selectedMessages} 条消息</span>
                    </div>
                    <dl className="confirm-grid">
                      <div><dt>同名对话</dt><dd>{options.duplicatePolicy === 'copy' ? '自动创建副本' : options.duplicatePolicy === 'skip' ? '跳过已存在' : '覆盖前先备份'}</dd></div>
                      <div><dt>目标位置</dt><dd>{options.targetMode === 'custom-path' ? options.targetPath || '待填写' : options.targetMode === 'choose-existing' ? selectedTargetProject?.name ?? options.targetProjectId ?? '待选择' : '复用源项目'}</dd></div>
                      <div><dt>备份</dt><dd>{options.backup ? '已开启' : '已关闭'}</dd></div>
                      <div><dt>敏感信息</dt><dd>{options.sensitiveInfo === 'prompt' ? '迁移前提示' : options.sensitiveInfo === 'redact' ? '自动脱敏' : '发现高风险项时停止'}</dd></div>
                    </dl>
                  </div>

                  <div className="simple-checks">
                    {check.capabilitySummary.map((item) => (
                      <div key={item.label}>
                        <Badge tone={item.tone}>{item.tone === 'success' ? <Check aria-hidden="true" /> : <Info aria-hidden="true" />}{item.label}</Badge>
                        <p>{item.detail}</p>
                      </div>
                    ))}
                  </div>
                  </div>

                  {check.warnings.map((warning) => (
                    <InlineNotice key={warning} tone="warning" title="迁移前提醒">{warning}</InlineNotice>
                  ))}

                  {check.requiresSensitiveConfirmation && (
                    <label className="sensitive-confirm">
                      <input type="checkbox" checked={sensitiveConfirmed} onChange={(event) => setSensitiveConfirmed(event.target.checked)} />
                      <span>我已了解上述敏感信息风险，确认按当前策略继续迁移。</span>
                    </label>
                  )}

                  {check.targetRunning && targetTool && (
                    <InlineNotice
                      tone="warning"
                      title={`${targetTool.name} 正在运行`}
                      action={<Button size="sm" onClick={closeTarget} disabled={closingTarget}>{closingTarget ? '正在关闭…' : '关闭并继续'}</Button>}
                    >
                      开始前需要关闭它，我们可以帮你关闭。
                    </InlineNotice>
                  )}

                  <div className="review-details-grid">
                  {(
                    <details className="pro-checks">
                      <summary><Code aria-hidden="true" />检查详情</summary>
                      <div className="pro-check-grid">
                        <span>检查 ID<strong>{check.id}</strong></span>
                        <span>完整保留<strong>{check.preservedCount} 条</strong></span>
                        <span>降级保留<strong>{check.degradedCount} 条</strong></span>
                        <span>敏感信息<strong>{check.sensitiveCount} 处</strong></span>
                        <span>备份位置<strong>{check.backupPath}</strong></span>
                      </div>
                    </details>
                  )}

                  <details className="advanced-options">
                    <summary>高级选项（一般不用改） <span>默认值已按安全方式设置</span></summary>
                    <div className="advanced-grid">
                      <label><span>遇到同名对话</span>
                        <select value={options.duplicatePolicy} onChange={(event) => setOptions({ ...options, duplicatePolicy: event.target.value as MigrationOptions['duplicatePolicy'] })}>
                          <option value="copy">自动创建副本（推荐）</option>
                          <option value="skip">跳过已存在</option>
                          <option value="overwrite">覆盖前先备份</option>
                        </select>
                      </label>
                      <label><span>迁移前备份</span>
                        <select value={options.backup ? 'backup' : 'none'} onChange={(event) => setOptions({ ...options, backup: event.target.value === 'backup' })}>
                          <option value="backup">自动备份（推荐）</option>
                          <option value="none">不备份</option>
                        </select>
                      </label>
                      <label><span>敏感信息</span>
                        <select value={options.sensitiveInfo} onChange={(event) => setOptions({ ...options, sensitiveInfo: event.target.value as MigrationOptions['sensitiveInfo'] })}>
                          <option value="prompt">迁移前提示（推荐）</option>
                          <option value="redact">自动脱敏</option>
                          <option value="stop">发现高风险项时停止</option>
                        </select>
                      </label>
                      <label><span>并发数</span>
                        <input type="number" min={1} max={8} value={options.concurrency} onChange={(event) => setOptions({ ...options, concurrency: Number(event.target.value) })} />
                      </label>
                      <label><span>失败后</span>
                        <select value={options.failurePolicy} onChange={(event) => setOptions({ ...options, failurePolicy: event.target.value as MigrationOptions['failurePolicy'] })}>
                          <option value="pause">停止并保留进度</option>
                          <option value="continue">继续其他对话</option>
                        </select>
                      </label>
                    </div>
                  </details>
                  </div>
                </>
              )}

              {error && (
                <InlineNotice tone="danger" title="迁移没有完成" action={<Button size="sm" onClick={startMigration}>重试失败部分</Button>}>
                  {error} 已完成的对话都还在。
                </InlineNotice>
              )}

              {progress && (
                <div className="progress-card">
                  <ProgressBar value={progress.progress} label={progress.stage} />
                  <div className="progress-meta"><span>{progress.message ?? progress.stage}</span><span>{progress.completed}/{progress.total} 条对话</span></div>
                </div>
              )}
            </div>
          )}

          {step === 3 && result && (
            <div className="wizard-step result-step">
              <div className={cx('result-card', resultIsRolledBack && 'is-rolled-back', resultIsSuccess && 'is-success', resultIsPartial && 'is-partial', resultIsFailed && 'is-failed')}>
                <span className="result-icon">
                  {resultIsRolledBack ? <ClockCounterClockwise aria-hidden="true" /> : resultIsSuccess ? <CheckCircle aria-hidden="true" /> : <WarningCircle aria-hidden="true" />}
                </span>
                <span className="page-kicker">{resultIsRolledBack ? '已恢复原样' : resultIsSuccess ? '迁移完成' : resultIsPartial ? '部分完成' : '迁移未完成'}</span>
                <h2>{resultIsRolledBack ? '这次迁移已撤销' : resultIsSuccess ? `${result.conversationIds.length} 条对话已经搬到 ${targetTool?.name ?? '目标工具'}` : resultIsPartial ? '部分对话迁移成功' : '这次迁移没有完成'}</h2>
                <p>{resultIsRolledBack ? '目标工具已恢复到迁移前的状态，源对话始终保留。' : resultIsFailed ? '请查看错误原因并重试失败部分，原对话仍然保留。' : '原对话仍然保留，迁移报告和备份都已保存。'}</p>
                <div className="result-meta">
                  <span><ShieldCheck aria-hidden="true" />{options.backup ? '写前备份已保存' : '本次未创建备份'}</span>
                  <span><ClockCounterClockwise aria-hidden="true" />用时 {formatDuration(result.durationSeconds)}</span>
                  <span><ListChecks aria-hidden="true" />{result.conversationIds.length} 条对话</span>
                </div>
                {(resultIsSuccess || resultIsPartial) && (
                  <div className="result-health">
                    <strong>目标工具现在正常吗？</strong>
                    <div role="group" aria-label="目标工具状态">
                      <button type="button" aria-pressed={targetHealth === 'ok'} className={targetHealth === 'ok' ? 'is-active' : ''} onClick={() => setTargetHealth('ok')}>正常</button>
                      <button type="button" aria-pressed={targetHealth === 'issue'} className={targetHealth === 'issue' ? 'is-active is-issue' : ''} onClick={() => setTargetHealth('issue')}>有问题</button>
                      <button type="button" aria-pressed={targetHealth === 'unknown'} className={targetHealth === 'unknown' ? 'is-active' : ''} onClick={() => setTargetHealth('unknown')}>暂不确认</button>
                    </div>
                    {targetHealth === 'issue' && <p>只有确认目标工具出现问题后，才会显示恢复入口。</p>}
                  </div>
                )}
                <div className="result-actions">
                  {(resultIsSuccess || resultIsPartial) && <Button variant="primary" onClick={openTarget}>打开 {targetTool?.name ?? '目标工具'}</Button>}
                  {(resultIsPartial || resultIsFailed) && <Button variant="primary" onClick={() => void retryFailed()} disabled={migrating}>重试失败部分</Button>}
                  <Button onClick={() => onNavigate('history')}>查看迁移记录</Button>
                  {(resultIsSuccess || resultIsPartial) && targetHealth === 'issue' && <Button variant="ghost" onClick={rollback}>撤销本次迁移</Button>}
                </div>
              </div>
              <div className="result-next">
                <div><LockKey aria-hidden="true" /><span>源对话没有被动过，可随时重新迁移。</span></div>
                <Button variant="ghost" onClick={resetWizard}>再迁移一批 <ArrowRight aria-hidden="true" /></Button>
              </div>
            </div>
          )}
        </div>

        <footer className="wizard-footer">
          <div><ShieldCheck aria-hidden="true" /><span>原对话会保留 · {options.backup ? '自动备份已开启' : '备份已关闭'}</span></div>
          <div>
            <Button variant="ghost" disabled={step === 1 || migrating} onClick={() => setStep((current) => Math.max(1, current - 1))} iconRight={<ArrowLeft aria-hidden="true" />}>
              上一步
            </Button>
            {step < 3 && (
              <Button variant="primary" disabled={!canGoNext} onClick={() => setStep((current) => Math.min(3, current + 1))}>
                {step === 1 ? '下一步：选择对话' : '下一步：检查并迁移'} <ArrowRight aria-hidden="true" />
              </Button>
            )}
            {step === 3 && !result && (
              <Button variant="primary" disabled={!check?.canStart || migrating || checkLoading || Boolean(targetLocationError) || Boolean(check?.requiresSensitiveConfirmation && !sensitiveConfirmed)} onClick={startMigration}>
                {migrating ? <><span className="spinner spinner-light" />正在迁移…</> : <><Play aria-hidden="true" />开始迁移</>}
              </Button>
            )}
          </div>
        </footer>
      </div>

      <Modal
        open={pickerSide !== null}
        onClose={() => setPickerSide(null)}
        title={pickerSide === 'source' ? '选择来源工具' : '选择目标工具'}
        description={pickerSide === 'source' ? '选择对话现在放在哪个 AI 工具里。' : '选择一个可以写入的 AI 工具。'}
        className="tool-picker-modal"
      >
        <ToolPicker
          tools={tools}
          selectedId={pickerSide === 'source' ? sourceId : targetId}
          onSelect={selectTool}
          onClose={() => setPickerSide(null)}
          mode={pickerSide ?? 'source'}
          sourceId={sourceId}
        />
        <p className="route-options-hint">只读工具可作为迁移来源；原生写入需要先通过目标软件的列表、打开、重启和回滚验收。</p>
      </Modal>

      <Modal
        open={confirmRollbackOpen}
        onClose={() => setConfirmRollbackOpen(false)}
        title="确认撤销本次迁移？"
        description="这会删除本次导入的内容并恢复迁移前状态。源对话始终保留。"
      >
        <div className="modal-actions">
          <Button variant="ghost" onClick={() => setConfirmRollbackOpen(false)}>取消</Button>
          <Button variant="primary" onClick={() => void confirmRollback()}>确认撤销</Button>
        </div>
      </Modal>
    </section>
  );
}
