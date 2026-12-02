import {
  ArrowRight,
  ArrowSquareOut,
  Check,
  CheckCircle,
  Copy,
  DownloadSimple,
  FileZip,
  ShieldCheck,
  UploadSimple,
} from '@phosphor-icons/react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, InlineNotice } from '../components/ui';
import { bridge } from '../lib/bridge';
import { cx } from '../lib/format';
import { useAppTools } from '../state/AppContext';
import type {
  Conversation,
  ExportTransferPackageResult,
  ImportTransferPackageResult,
  InspectTransferPackageResult,
} from '../types';
import './transfer-page.css';

const transferSteps = [
  { title: '导出', description: '选择对话并打包' },
  { title: '拷贝', description: '传到另一台电脑' },
  { title: '导入', description: '选择目标工具恢复' },
];

const TransferConversationRow = memo(function TransferConversationRow({
  conversation,
  selected,
  onToggle,
}: {
  conversation: Conversation;
  selected: boolean;
  onToggle: (id: string) => void;
}) {
  return (
    <label className={cx('transfer-conversation', selected && 'is-selected', conversation.disabled && 'is-disabled')}>
      <input type="checkbox" checked={selected} disabled={conversation.disabled} onChange={() => onToggle(conversation.id)} />
      <span className="transfer-conversation-avatar">{conversation.title.slice(0, 1).toUpperCase()}</span>
      <span className="transfer-conversation-copy"><strong>{conversation.title}</strong><small>{conversation.messageCount} 条消息 · {conversation.projectName ?? conversation.sourceId}</small></span>
      <span className="transfer-conversation-check">{selected && <CheckCircle aria-hidden="true" weight="fill" />}</span>
    </label>
  );
});

export function TransferPage() {
  const { tools, notify } = useAppTools();
  const sourceTools = useMemo(() => tools.filter((tool) => tool.sessionCount > 0), [tools]);
  const targetTools = useMemo(() => tools.filter((tool) => tool.writable), [tools]);
  const [sourceId, setSourceId] = useState(sourceTools[0]?.id ?? '');
  const [targetId, setTargetId] = useState(targetTools[0]?.id ?? '');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loadingConversations, setLoadingConversations] = useState(false);
  const [targetPath, setTargetPath] = useState('');
  const [inspection, setInspection] = useState<InspectTransferPackageResult | null>(null);
  const [exportResult, setExportResult] = useState<ExportTransferPackageResult | null>(null);
  const [importResult, setImportResult] = useState<ImportTransferPackageResult | null>(null);
  const [busy, setBusy] = useState<'export' | 'inspect' | 'import' | null>(null);
  const loadRevision = useRef(0);
  const selectedSource = sourceTools.find((tool) => tool.id === sourceId);
  const selectedTarget = targetTools.find((tool) => tool.id === targetId);
  const activeTransferStep = importResult ? 4 : inspection ? 3 : exportResult ? 2 : 1;
  const selectableConversations = useMemo(() => conversations.filter((conversation) => !conversation.disabled), [conversations]);
  const selectedCount = useMemo(() => selectableConversations.filter((conversation) => selected.has(conversation.id)).length, [selectableConversations, selected]);
  const allSelected = selectableConversations.length > 0 && selectableConversations.every((conversation) => selected.has(conversation.id));
  const someSelected = selectableConversations.some((conversation) => selected.has(conversation.id));

  useEffect(() => {
    if (!sourceId && sourceTools[0]) setSourceId(sourceTools[0].id);
    if (!targetId && targetTools[0]) setTargetId(targetTools[0].id);
  }, [sourceId, targetId, sourceTools, targetTools]);

  const loadConversations = useCallback(async () => {
    const revision = ++loadRevision.current;
    setSelected(new Set());
    if (!sourceId) {
      setConversations([]);
      return;
    }
    setLoadingConversations(true);
    try {
      const next = await bridge.listConversations({ sourceId });
      if (revision !== loadRevision.current) return;
      setConversations(next);
      setSelected(new Set());
    } catch (error) {
      if (revision === loadRevision.current) notify(error instanceof Error ? error.message : '读取对话失败', 'danger');
    } finally {
      if (revision === loadRevision.current) setLoadingConversations(false);
    }
  }, [sourceId, notify]);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  const toggle = useCallback((id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const exportPackage = async () => {
    const conversationIds = selectableConversations.filter((conversation) => selected.has(conversation.id)).map((conversation) => conversation.id);
    if (!sourceId || conversationIds.length === 0) return;
    setBusy('export');
    setExportResult(null);
    try {
      const result = await bridge.exportTransferPackage({ sourceId, conversationIds, includeAssets: true });
      setExportResult(result);
      notify('迁移包已导出', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '导出迁移包失败', 'danger');
    } finally {
      setBusy(null);
    }
  };

  const inspectPackage = async () => {
    setBusy('inspect');
    setInspection(null);
    setImportResult(null);
    try {
      const result = await bridge.inspectTransferPackage();
      if (result) setInspection(result);
    } catch (error) {
      notify(error instanceof Error ? error.message : '检查迁移包失败', 'danger');
    } finally {
      setBusy(null);
    }
  };

  const importPackage = async () => {
    if (!inspection || !targetId) return;
    setBusy('import');
    setImportResult(null);
    try {
      const result = await bridge.importTransferPackage({ packagePath: inspection.packagePath, targetId, targetPath: targetPath.trim() || undefined });
      setImportResult(result);
      notify('迁移包已导入', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '导入迁移包失败', 'danger');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="page transfer-page" aria-labelledby="transferTitle">
      <header className="transfer-hero">
        <div className="transfer-hero-copy">
          <span className="page-kicker">跨电脑 · 跨工具</span>
          <h1 id="transferTitle">跨设备迁移</h1>
          <p>把完整对话结构与资产打包成一个文件，换一台电脑也能继续。</p>
        </div>
        <div className="transfer-hero-meta">
          <Badge tone="info">本地迁移包</Badge>
          <span><ShieldCheck aria-hidden="true" />原对话始终保留</span>
        </div>
      </header>

      <ol className="transfer-stepper" aria-label="迁移步骤">
        {transferSteps.map((item, index) => {
          const stepNumber = index + 1;
          const done = stepNumber < activeTransferStep;
          const active = stepNumber === activeTransferStep;
          return (
            <li
              key={item.title}
              className={cx(done && 'is-done', active && 'is-active')}
              aria-current={active ? 'step' : undefined}
            >
              <span>{done ? <Check aria-hidden="true" /> : String(stepNumber).padStart(2, '0')}</span>
              <div><strong>{item.title}</strong><small>{item.description}</small></div>
            </li>
          );
        })}
      </ol>

      <div className="transfer-grid">
        <section className="settings-section transfer-card" aria-labelledby="exportTitle">
          <div className="transfer-card-head">
            <span className="transfer-icon"><DownloadSimple aria-hidden="true" /></span>
            <div><span className="transfer-card-index">01 / EXPORT</span><h2 id="exportTitle">导出迁移包</h2><p>选择来源与对话，生成可拷贝的 .hcp 文件。</p></div>
          </div>

          <label className="transfer-field">
            <span>来源工具</span>
            <div className="transfer-tool-select">
              {selectedSource?.logoUrl && <img src={selectedSource.logoUrl} alt="" />}
              <select value={sourceId} onChange={(event) => setSourceId(event.target.value)}>
                {sourceTools.map((tool) => <option value={tool.id} key={tool.id}>{tool.name} · {tool.sessionCount} 条对话</option>)}
              </select>
            </div>
          </label>

          <div className="transfer-select-bar">
            <div><strong>选择对话</strong><span>已选 {selectedCount} / {selectableConversations.length}</span></div>
            <Button size="sm" disabled={selectableConversations.length === 0} onClick={() => setSelected(allSelected ? new Set() : new Set(selectableConversations.map((item) => item.id)))}>
              {allSelected ? '取消全选' : someSelected ? '全选当前来源' : '全选'}
            </Button>
          </div>

          <div className="transfer-conversation-list">
            {loadingConversations && <div className="transfer-empty"><span className="spinner spinner-dark" />正在读取对话…</div>}
            {!loadingConversations && conversations.length === 0 && <div className="transfer-empty">这个工具暂无对话</div>}
            {conversations.map((conversation) => (
              <TransferConversationRow
                key={conversation.id}
                conversation={conversation}
                selected={selected.has(conversation.id)}
                onToggle={toggle}
              />
            ))}
          </div>

          <div className="transfer-card-actions">
            <span>{selectedCount > 0 ? `将打包 ${selectedCount} 个对话` : '请先选择对话'}</span>
            <Button variant="primary" onClick={() => void exportPackage()} disabled={busy !== null || selectedCount === 0}>
              {busy === 'export' ? '正在打包…' : '导出迁移包'}<ArrowRight aria-hidden="true" />
            </Button>
          </div>
          {exportResult && (
            <InlineNotice tone="success" title="导出完成">
              <div className="transfer-result-line"><FileZip aria-hidden="true" /><code>{exportResult.output}</code></div>
              <p>{exportResult.sessions} 个会话 · {exportResult.files} 个文件 · {exportResult.packageId}</p>
            </InlineNotice>
          )}
        </section>

        <section className="settings-section transfer-card" aria-labelledby="importTitle">
          <div className="transfer-card-head">
            <span className="transfer-icon"><UploadSimple aria-hidden="true" /></span>
            <div><span className="transfer-card-index">02 / IMPORT</span><h2 id="importTitle">导入到本机</h2><p>选择另一台电脑拷贝过来的 .hcp 文件。</p></div>
          </div>

          {!inspection ? (
            <button type="button" className="transfer-dropzone" onClick={() => void inspectPackage()} disabled={busy !== null}>
              <span className="transfer-dropzone-icon"><FileZip aria-hidden="true" /></span>
              <strong>{busy === 'inspect' ? '正在检查迁移包…' : '选择 .hcp 迁移包'}</strong>
              <span>点击选择文件，或从另一台电脑拷贝到这里</span>
              <Badge tone="neutral">ZIP · SHA-256 校验</Badge>
            </button>
          ) : (
            <>
              <div className="transfer-package-card">
                <div className="transfer-package-head"><span><FileZip aria-hidden="true" /></span><div><strong>迁移包已识别</strong><small>{inspection.sessions.length} 个会话 · {inspection.packageId}</small></div><Badge tone="success">可导入</Badge></div>
                <code title={inspection.packagePath}>{inspection.packagePath}</code>
                <div className="transfer-package-sessions">
                  {inspection.sessions.map((session) => (
                    <div key={session.key}><span className="transfer-conversation-avatar">{session.title?.slice(0, 1).toUpperCase() ?? 'S'}</span><div><strong>{session.title ?? session.key}</strong><small>{session.entries} 条消息 · {session.assets} 个资产 · {session.sourceHarnessId}</small></div></div>
                  ))}
                </div>
              </div>

              <label className="transfer-field">
                <span>恢复到的工具</span>
                <div className="transfer-tool-select">
                  {selectedTarget?.logoUrl && <img src={selectedTarget.logoUrl} alt="" />}
                  <select value={targetId} onChange={(event) => setTargetId(event.target.value)}>
                    {targetTools.map((tool) => <option value={tool.id} key={tool.id}>{tool.name}</option>)}
                  </select>
                </div>
              </label>
              <label className="transfer-field">
                <span>目标工作目录 <small>可选</small></span>
                <input value={targetPath} onChange={(event) => setTargetPath(event.target.value)} placeholder="留空使用迁移包中的路径" />
              </label>
              <div className="transfer-card-actions">
                <button type="button" className="transfer-text-button" onClick={() => void inspectPackage()} disabled={busy !== null}>重新选择</button>
                <Button variant="primary" onClick={() => void importPackage()} disabled={busy !== null || !targetId}>
                  {busy === 'import' ? '正在恢复…' : '导入到本机'}<ArrowRight aria-hidden="true" />
                </Button>
              </div>
            </>
          )}

          {importResult && (
            <InlineNotice tone="success" title="恢复完成">
              {importResult.sessions.map((session) => <p key={session.key}>{session.title ?? session.key} → {session.targetNativeId ?? session.state}</p>)}
            </InlineNotice>
          )}

          <div className="transfer-security-note"><ShieldCheck aria-hidden="true" /><div><strong>可校验、可追溯</strong><span>迁移包包含结构、资产与 SHA-256 信息，恢复后逐项验证。</span></div></div>
          <div className="transfer-copy-note"><Copy aria-hidden="true" /><span>推荐通过 U 盘、局域网或加密网盘传递 .hcp 文件。</span></div>
          <ArrowSquareOut className="transfer-page-watermark" aria-hidden="true" />
        </section>
      </div>
    </section>
  );
}
