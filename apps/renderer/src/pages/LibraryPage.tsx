import {
  ArrowRight,
  Archive,
  ArrowCounterClockwise,
  ChatCircle,
  Check,
  Clock,
  Folder,
  PencilSimple,
  ShieldCheck,
  Sparkle,
  Trash,
  X,
} from '@phosphor-icons/react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { bridge } from '../lib/bridge';
import { cx, formatRelativeTime } from '../lib/format';
import { useAppLibrary } from '../state/AppContext';
import type { Conversation, ConversationDetail, PageId, Tool } from '../types';
import {
  Badge,
  Button,
  ClientLogo,
  ConversationStatusBadge,
  EmptyState,
  SearchField,
  TriStateCheckbox,
} from '../components/ui';

const ConversationRow = memo(function ConversationRow({
  conversation,
  tool,
  selected,
  active,
  onToggle,
  onOpen,
}: {
  conversation: Conversation;
  tool?: Tool;
  selected: boolean;
  active: boolean;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  return (
    <article
      className={cx('session-row', active && 'is-active', selected && 'is-selected')}
    >
      <TriStateCheckbox
        checked={selected}
        onChange={() => onToggle(conversation.id)}
        disabled={conversation.disabled}
        label={`选择对话：${conversation.title}`}
      />
      <button type="button" className="session-open" onClick={() => onOpen(conversation.id)}>
        {tool && <ClientLogo tool={tool} size="sm" />}
        <span className="session-main">
          <strong>{conversation.title}</strong>
          <small>{tool?.name ?? conversation.sourceId} · {conversation.sessionMode === 'project' ? '项目模式' : conversation.sessionMode === 'chat' ? '对话模式' : '会话'} · {formatRelativeTime(conversation.updatedAt)} · {conversation.messageCount} 条消息</small>
        </span>
        <ConversationStatusBadge status={conversation.status} />
      </button>
    </article>
  );
});

function groupConversationsByProject(items: Conversation[]): Array<[string, Conversation[]]> {
  const groups = new Map<string, Conversation[]>();
  for (const conversation of items) {
    const key = conversation.projectName?.trim() || '未分组工作区';
    const list = groups.get(key);
    if (list) list.push(conversation);
    else groups.set(key, [conversation]);
  }
  return Array.from(groups.entries());
}

const Transcript = memo(function Transcript({ messages }: { messages: ConversationDetail['messages'] }) {
  return (
    <div className="transcript">
      {messages.map((message) => (
        <div key={message.id} className={cx('message', message.role)}>
          <div className="message-avatar">{message.role === 'user' ? '你' : message.role === 'assistant' ? 'AI' : '系'}</div>
          <div>
            <div className="message-label">{message.role.toUpperCase()}</div>
            <p>{message.content}</p>
            {message.thinking && (
              <details className="thinking">
                <summary><Sparkle aria-hidden="true" />思考过程</summary>
                <p>{message.thinking}</p>
              </details>
            )}
            {message.toolCalls?.map((toolCall, index) => (
              <div className="tool-call" key={`${message.id}-tool-${index}`}>
                <div className="tool-head"><strong>{toolCall.name}</strong><span>{toolCall.command}</span></div>
                <pre>{toolCall.output}</pre>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
});

export function LibraryPage({ onNavigate }: { onNavigate: (page: PageId) => void }) {
  const {
    tools,
    conversations,
    selectedIds,
    toggleSelected,
    setManySelected,
    clearSelected,
    refresh,
    notify,
  } = useAppLibrary();
  const [query, setQuery] = useState('');
  const [sourceId, setSourceId] = useState('all');
  const [projectId, setProjectId] = useState('all');
  const [timeRange, setTimeRange] = useState('all');
  const [modeFilter, setModeFilter] = useState<'all' | 'chat' | 'project'>('all');
  const [activeId, setActiveId] = useState<string | null>(conversations[0]?.id ?? null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [lifecycleFilter, setLifecycleFilter] = useState<'active' | 'archived' | 'deleted' | 'all'>('active');
  const [renameTarget, setRenameTarget] = useState<Conversation | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteIds, setDeleteIds] = useState<string[]>([]);
  const [manageBusy, setManageBusy] = useState(false);
  const [visibleCount, setVisibleCount] = useState(120);
  const listRef = useRef<HTMLDivElement>(null);

  const projects = useMemo(() => {
    const map = new Map<string, string>();
    conversations.forEach((conversation) => {
      if (conversation.projectId) map.set(conversation.projectId, conversation.projectName ?? conversation.projectId);
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [conversations]);

  const toolsById = useMemo(
    () => new Map(tools.map((tool) => [tool.id, tool])),
    [tools],
  );
  const openConversation = useCallback((id: string) => setActiveId(id), []);

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const cutoff = timeRange === '7' ? Date.now() - 7 * 86_400_000 : timeRange === '30' ? Date.now() - 30 * 86_400_000 : 0;
    return conversations
      .filter((conversation) => {
        if (sourceId !== 'all' && conversation.sourceId !== sourceId) return false;
        if (lifecycleFilter !== 'all' && (conversation.lifecycle ?? 'active') !== lifecycleFilter) return false;
        if (projectId !== 'all' && conversation.projectId !== projectId) return false;
        if (modeFilter !== 'all' && conversation.sessionMode !== modeFilter) return false;
        if (cutoff && new Date(conversation.updatedAt).getTime() < cutoff) return false;
        if (!normalized) return true;
        return `${conversation.title} ${conversation.preview} ${conversation.projectName ?? ''}`
          .toLowerCase()
          .includes(normalized);
      })
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }, [conversations, lifecycleFilter, modeFilter, projectId, query, sourceId, timeRange]);

  const selectableVisible = filtered.filter((conversation) => !conversation.disabled);
  const allVisibleSelected =
    selectableVisible.length > 0 && selectableVisible.every((conversation) => selectedIds.has(conversation.id));
  const selectedConversations = conversations.filter((conversation) => selectedIds.has(conversation.id));
  const filteredIds = useMemo(() => new Set(filtered.map((conversation) => conversation.id)), [filtered]);
  const hiddenSelectedCount = selectedConversations.filter((conversation) => !filteredIds.has(conversation.id)).length;

  useEffect(() => {
    if (!filtered.some((conversation) => conversation.id === activeId)) {
      setActiveId(filtered[0]?.id ?? null);
    }
  }, [activeId, filtered]);

  useEffect(() => {
    if (!activeId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    bridge
      .getConversation(activeId)
      .then((next) => {
        if (!cancelled) setDetail(next);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  const sourceCounts = useMemo(() => {
    const counts = new Map<string, number>();
    conversations.forEach((conversation) => {
      if (lifecycleFilter !== 'all' && (conversation.lifecycle ?? 'active') !== lifecycleFilter) return;
      counts.set(conversation.sourceId, (counts.get(conversation.sourceId) ?? 0) + 1);
    });
    return counts;
  }, [conversations, lifecycleFilter]);

  const grouped = useMemo(() => {
    const groups = new Map<string, Conversation[]>();
    filtered.forEach((conversation) => {
      const list = groups.get(conversation.sourceId);
      if (list) list.push(conversation);
      else groups.set(conversation.sourceId, [conversation]);
    });
    return Array.from(groups.entries());
  }, [filtered]);

  const { visibleGroups, remainingCount } = useMemo(() => {
    let remaining = visibleCount;
    const groups: Array<[string, Conversation[]]> = [];
    for (const [sourceId, items] of grouped) {
      if (remaining <= 0) break;
      const visibleItems = items.slice(0, remaining);
      groups.push([sourceId, visibleItems]);
      remaining -= visibleItems.length;
    }
    return { visibleGroups: groups, remainingCount: Math.max(0, filtered.length - visibleCount) };
  }, [filtered.length, grouped, visibleCount]);

  const loadMore = useCallback(() => setVisibleCount((count) => count + 120), []);
  const onListScroll = useCallback(() => {
    const element = listRef.current;
    if (!element || remainingCount <= 0) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < 240) loadMore();
  }, [loadMore, remainingCount]);

  const selectedMessages = selectedConversations.reduce((sum, conversation) => sum + conversation.messageCount, 0);
  const activeTool = tools.find((tool) => tool.id === detail?.sourceId);
  const renderConversationRow = (conversation: Conversation) => (
    <ConversationRow
      key={conversation.id}
      conversation={conversation}
      tool={toolsById.get(conversation.sourceId)}
      selected={selectedIds.has(conversation.id)}
      active={activeId === conversation.id}
      onToggle={toggleSelected}
      onOpen={openConversation}
    />
  );

  const runLifecycle = async (ids: string[], lifecycle: 'active' | 'archived' | 'deleted') => {
    if (ids.length === 0) return;
    setManageBusy(true);
    try {
      for (const id of ids) await bridge.setConversationLifecycle(id, lifecycle);
      await refresh();
      clearSelected();
      setActiveId(null);
      setDeleteIds([]);
      notify(lifecycle === 'deleted' ? `已将 ${ids.length} 条对话移入回收站` : lifecycle === 'archived' ? `已归档 ${ids.length} 条对话` : `已恢复 ${ids.length} 条对话`, 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '会话管理失败', 'danger');
    } finally {
      setManageBusy(false);
    }
  };

  const submitRename = async () => {
    if (!renameTarget || !renameValue.trim()) return;
    setManageBusy(true);
    try {
      await bridge.renameConversation(renameTarget.id, renameValue.trim());
      setDetail((current) => current ? { ...current, title: renameValue.trim() } : current);
      await refresh();
      setRenameTarget(null);
      notify('对话已重命名', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '重命名失败', 'danger');
    } finally {
      setManageBusy(false);
    }
  };

  return (
    <section className="page library-page" aria-labelledby="libraryTitle">
      <div className="page-header">
        <div>
          <span className="page-kicker">按应用查看</span>
          <h1 id="libraryTitle">我的对话</h1>
          <p>电脑各 AI 工具里的对话按应用归档，不用挨个打开。</p>
        </div>
        <Button
          variant="primary"
          disabled={selectedIds.size === 0 || lifecycleFilter !== 'active'}
          onClick={() => onNavigate('migrate')}
          iconRight={<ArrowRight aria-hidden="true" />}
        >
          迁移所选对话{selectedIds.size > 0 ? `（${selectedIds.size}）` : ''}
        </Button>
      </div>

      <div className="library-stats">
        <div><ChatCircle aria-hidden="true" /><span>全部对话<strong>{conversations.filter((item) => (item.lifecycle ?? 'active') === 'active').length}</strong></span></div>
        <div><Sparkle aria-hidden="true" /><span>已选对话<strong>{selectedIds.size}</strong></span></div>
        <div><ShieldCheck aria-hidden="true" /><span>预计消息<strong>{selectedMessages}</strong></span></div>
      </div>

      <div className="library-toolbar">
        <SearchField
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索标题或项目"
          aria-label="搜索我的对话"
          className="grow"
        />
        <select value={projectId} onChange={(event) => setProjectId(event.target.value)} aria-label="按项目筛选">
          <option value="all">全部项目</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <select value={timeRange} onChange={(event) => setTimeRange(event.target.value)} aria-label="按时间筛选">
          <option value="all">全部时间</option>
          <option value="7">最近 7 天</option>
          <option value="30">最近 30 天</option>
        </select>
        <select value={modeFilter} onChange={(event) => setModeFilter(event.target.value as 'all' | 'chat' | 'project')} aria-label="按会话模式筛选">
          <option value="all">全部模式</option>
          <option value="chat">对话模式</option>
          <option value="project">项目模式</option>
        </select>
      </div>

      <div className="library-app-tabs" role="tablist" aria-label="按应用查看对话">
        <button type="button" role="tab" aria-selected={sourceId === 'all'} className={sourceId === 'all' ? 'is-active' : ''} onClick={() => setSourceId('all')}>
          <span>全部应用</span><span className="count">{Array.from(sourceCounts.values()).reduce((sum, count) => sum + count, 0)}</span>
        </button>
        {tools.filter((tool) => sourceCounts.has(tool.id)).map((tool) => (
          <button key={tool.id} type="button" role="tab" aria-selected={sourceId === tool.id} className={sourceId === tool.id ? 'is-active' : ''} onClick={() => setSourceId(tool.id)}>
            <ClientLogo tool={tool} size="sm" /><span>{tool.name}</span><span className="count">{sourceCounts.get(tool.id)}</span>
          </button>
        ))}
      </div>

      <div className="segmented-control library-lifecycle-tabs" role="tablist" aria-label="会话生命周期">
        {([
          ['active', '活跃'],
          ['archived', '已归档'],
          ['deleted', '回收站'],
          ['all', '全部'],
        ] as const).map(([value, label]) => (
          <button key={value} type="button" role="tab" aria-selected={lifecycleFilter === value} className={lifecycleFilter === value ? 'is-active' : ''} onClick={() => setLifecycleFilter(value)}>{label}</button>
        ))}
      </div>

      <div className="selection-toolbar">
        <div>
          <strong>{filtered.length}</strong> 个结果
          {selectedIds.size > 0 && <span className="selected-summary">已选 {selectedIds.size} 条</span>}
          {hiddenSelectedCount > 0 && <span className="muted">其中 {hiddenSelectedCount} 条不在当前结果</span>}
        </div>
        <div>
          <Button
            size="sm"
            variant="ghost"
            disabled={selectableVisible.length === 0}
            onClick={() => setManySelected(selectableVisible.map((item) => item.id), !allVisibleSelected)}
          >
            {allVisibleSelected ? '取消全选当前结果' : `全选当前结果（${selectableVisible.length}）`}
          </Button>
          {selectedIds.size > 0 && lifecycleFilter === 'active' && <Button size="sm" variant="ghost" disabled={manageBusy} onClick={() => void runLifecycle([...selectedIds], 'archived')}><Archive aria-hidden="true" />归档</Button>}
          {selectedIds.size > 0 && lifecycleFilter === 'active' && <Button size="sm" variant="ghost" disabled={manageBusy} onClick={() => setDeleteIds([...selectedIds])}><Trash aria-hidden="true" />删除</Button>}
          {selectedIds.size > 0 && (lifecycleFilter === 'archived' || lifecycleFilter === 'deleted') && <Button size="sm" variant="ghost" disabled={manageBusy} onClick={() => void runLifecycle([...selectedIds], 'active')}><ArrowCounterClockwise aria-hidden="true" />恢复</Button>}
          {selectedIds.size > 0 && <Button size="sm" variant="ghost" onClick={clearSelected}>清空选择</Button>}
        </div>
      </div>

      <div className="library-split">
        <div ref={listRef} className="session-list" aria-label="对话列表" onScroll={onListScroll}>
          {grouped.length === 0 && (
            <EmptyState
              title="没有找到相关对话"
              description="换个关键词或清除筛选条件试试。"
              action={<Button size="sm" onClick={() => { setQuery(''); setSourceId('all'); setProjectId('all'); setTimeRange('all'); setModeFilter('all'); }}>清除筛选</Button>}
            />
          )}
          {visibleGroups.map(([groupId, items]) => {
            const groupTool = toolsById.get(groupId);
            const totalCount = grouped.find(([id]) => id === groupId)?.[1].length ?? items.length;
            const projectGroups = groupTool?.kind === 'ide' ? groupConversationsByProject(items) : [];
            return (
              <div className="session-group" key={groupId}>
                <div className="list-group-title">
                  {groupTool ? <ClientLogo tool={groupTool} size="sm" /> : <Folder aria-hidden="true" />}
                  <span>{groupTool?.name ?? groupId}</span>
                  <span className="count">{totalCount}</span>
                </div>
                {projectGroups.length > 0
                  ? projectGroups.map(([projectName, projectItems]) => (
                      <div className="session-project-group" key={projectName}>
                        <div className="list-group-title project-group-title">
                          <Folder aria-hidden="true" />
                          <span>{projectName}</span>
                          <span className="count">{projectItems.length}</span>
                        </div>
                        {projectItems.map(renderConversationRow)}
                      </div>
                    ))
                  : items.map(renderConversationRow)}
              </div>
            );
          })}
          {remainingCount > 0 && (
            <div className="library-load-more">
              <Button size="sm" variant="ghost" onClick={loadMore}>显示更多（还剩 {remainingCount} 条）</Button>
            </div>
          )}
        </div>

        <article className="viewer" aria-live="polite">
          {detailLoading && <div className="viewer-loading"><span className="spinner" />正在读取对话…</div>}
          {!detailLoading && detail && (
            <>
              <div className="viewer-header">
                <div>
                  <div className="viewer-kicker">
                    {activeTool && <ClientLogo tool={activeTool} size="sm" />}
                    <span>{activeTool?.name ?? detail.sourceId}</span>
                    <span>/</span>
                    <span>{detail.projectName ?? '未分组对话'}</span>
                  </div>
                  <h2>{detail.title}</h2>
                </div>
                <div className="viewer-actions">
                  {(detail.lifecycle ?? 'active') === 'active' && (
                    <>
                      <Button size="sm" onClick={() => { setRenameTarget(detail); setRenameValue(detail.title); }}><PencilSimple aria-hidden="true" />重命名</Button>
                      <Button size="sm" disabled={manageBusy} onClick={() => void runLifecycle([detail.id], 'archived')}><Archive aria-hidden="true" />归档</Button>
                      <Button size="sm" disabled={manageBusy} onClick={() => setDeleteIds([detail.id])}><Trash aria-hidden="true" />删除</Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={detail.disabled}
                        onClick={() => {
                          if (!selectedIds.has(detail.id)) toggleSelected(detail.id);
                          onNavigate('migrate');
                        }}
                      >
                        迁移
                      </Button>
                    </>
                  )}
                  {(detail.lifecycle === 'archived' || detail.lifecycle === 'deleted') && (
                    <Button size="sm" variant="primary" disabled={manageBusy} onClick={() => void runLifecycle([detail.id], 'active')}><ArrowCounterClockwise aria-hidden="true" />恢复</Button>
                  )}
                </div>
              </div>
              <div className="viewer-meta">
                <span><Clock aria-hidden="true" />更新于 {formatRelativeTime(detail.updatedAt)}</span>
                <span><ChatCircle aria-hidden="true" />{detail.messageCount} 条消息</span>
                {detail.model && <Badge tone="neutral">{detail.model}</Badge>}
              </div>
              <Transcript messages={detail.messages} />
            </>
          )}
          {!detailLoading && !detail && (
            <EmptyState title="选择一条对话" description="左侧列表中的内容会显示在这里。" />
          )}
        </article>
      </div>

      {renameTarget && (
        <div className="dialog-scrim" role="presentation">
          <form className="manage-dialog" role="dialog" aria-modal="true" aria-labelledby="renameTitle" onSubmit={(event) => { event.preventDefault(); void submitRename(); }}>
            <div className="manage-dialog-head"><div><h2 id="renameTitle">重命名对话</h2><p>只修改 HPort 中的显示名称，源工具对话不受影响。</p></div><button type="button" className="icon-button" aria-label="关闭" onClick={() => setRenameTarget(null)}><X aria-hidden="true" /></button></div>
            <label className="transfer-field"><span>对话名称</span><input autoFocus value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={120} /></label>
            <div className="manage-dialog-actions"><Button type="button" onClick={() => setRenameTarget(null)}>取消</Button><Button type="submit" variant="primary" disabled={manageBusy || !renameValue.trim()}>{manageBusy ? '正在保存…' : '保存'}</Button></div>
          </form>
        </div>
      )}

      {deleteIds.length > 0 && (
        <div className="dialog-scrim" role="presentation">
          <div className="manage-dialog" role="alertdialog" aria-modal="true" aria-labelledby="deleteTitle">
            <div className="manage-dialog-head"><div><h2 id="deleteTitle">移入回收站</h2><p>将 {deleteIds.length} 条对话从 HPort 默认列表移除，源工具文件保持原样，可随时恢复。</p></div><button type="button" className="icon-button" aria-label="关闭" onClick={() => setDeleteIds([])}><X aria-hidden="true" /></button></div>
            <div className="manage-dialog-actions"><Button onClick={() => setDeleteIds([])}>取消</Button><Button variant="danger" disabled={manageBusy} onClick={() => void runLifecycle(deleteIds, 'deleted')}>{manageBusy ? '正在处理…' : '移入回收站'}</Button></div>
          </div>
        </div>
      )}

      <div className="library-footer-note">
        <Check aria-hidden="true" /> 原对话只读，迁移不会删除源内容
      </div>
    </section>
  );
}
