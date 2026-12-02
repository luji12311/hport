import { CaretDown, Folder, Info } from '@phosphor-icons/react';
import { useEffect, useMemo, useState } from 'react';
import { cx, formatRelativeTime } from '../lib/format';
import type { Conversation, Project } from '../types';
import {
  Button,
  ConversationStatusBadge,
  EmptyState,
  SearchField,
  TriStateCheckbox,
} from './ui';

const PAGE_SIZE = 50;

export type ConversationView = 'recent' | 'project';

export function ConversationPicker({
  conversations,
  projects,
  selectedIds,
  onToggle,
  onSetMany,
}: {
  conversations: Conversation[];
  projects: Project[];
  selectedIds: Set<string>;
  onToggle: (id: string) => void;
  onSetMany: (ids: string[], selected: boolean) => void;
}) {
  const [view, setView] = useState<ConversationView>('recent');
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [conversations, query, view]);

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return conversations
      .filter((conversation) => {
        if (conversation.lifecycle !== 'active') return false;
        if (!normalized) return true;
        const project = projects.find((item) => item.id === conversation.projectId);
        return `${conversation.title} ${conversation.preview} ${conversation.projectName ?? ''} ${project?.path ?? ''}`
          .toLowerCase()
          .includes(normalized);
      })
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }, [conversations, projects, query]);

  const visibleConversations = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount],
  );
  const remainingCount = Math.max(0, filtered.length - visibleConversations.length);

  const selectableVisible = filtered.filter((conversation) => !conversation.disabled);
  const allVisibleSelected =
    selectableVisible.length > 0 && selectableVisible.every((conversation) => selectedIds.has(conversation.id));
  const selected = conversations.filter((conversation) => selectedIds.has(conversation.id));
  const filteredIds = useMemo(() => new Set(filtered.map((conversation) => conversation.id)), [filtered]);
  const hiddenSelected = selected.filter((conversation) => !filteredIds.has(conversation.id));
  const selectedMessages = selected.reduce((sum, conversation) => sum + conversation.messageCount, 0);

  const projectGroups = projects
    .map((project) => ({
      project,
      items: filtered.filter((conversation) => (conversation.projectId ?? 'ungrouped') === project.id),
    }))
    .filter((group) => group.items.length > 0);

  const unknownProjects: Array<{ project: Project; items: Conversation[] }> = Array.from(
    new Set(
      filtered
        .map((conversation) => conversation.projectId)
        .filter((id): id is string => Boolean(id) && !projects.some((project) => project.id === id)),
    ),
  ).map((id) => ({
    project: { id, name: id },
    items: filtered.filter((conversation) => conversation.projectId === id),
  }));

  let projectRenderBudget = visibleCount;
  const renderProjectGroups = [...projectGroups, ...unknownProjects]
    .map((group) => {
      const items = group.items.slice(0, Math.max(0, projectRenderBudget));
      projectRenderBudget -= items.length;
      return { project: group.project, items, allItems: group.items };
    })
    .filter((group) => group.items.length > 0);

  const toggleProject = (projectId: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const renderRow = (conversation: Conversation) => (
    <label
      key={conversation.id}
      className={cx('picker-row', conversation.disabled && 'is-disabled', selectedIds.has(conversation.id) && 'is-selected')}
    >
      <TriStateCheckbox
        checked={selectedIds.has(conversation.id)}
        onChange={() => onToggle(conversation.id)}
        disabled={conversation.disabled}
        label={`选择对话：${conversation.title}`}
      />
      <span className="picker-row-main">
        <strong>{conversation.title}</strong>
        <small>
          {formatRelativeTime(conversation.updatedAt)} · {conversation.messageCount} 条消息
          {conversation.attachmentCount > 0 ? ` · ${conversation.attachmentCount} 个附件` : ''}
        </small>
      </span>
      <ConversationStatusBadge status={conversation.status} />
      {conversation.disabledReason && <span className="disabled-reason">{conversation.disabledReason}</span>}
    </label>
  );

  return (
    <div className="conversation-picker">
      <div className="picker-toolbar">
        <div className="segmented-control" role="tablist" aria-label="对话选择方式">
          <button
            type="button"
            role="tab"
            id="recentTab"
            aria-selected={view === 'recent'}
            aria-controls="recentPanel"
            tabIndex={view === 'recent' ? 0 : -1}
            className={view === 'recent' ? 'is-active' : ''}
            onClick={() => setView('recent')}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              setView(view === 'recent' ? 'project' : 'recent');
              document.getElementById(view === 'recent' ? 'projectTab' : 'recentTab')?.focus();
            }}
          >
            最近对话
          </button>
          <button
            type="button"
            role="tab"
            id="projectTab"
            aria-selected={view === 'project'}
            aria-controls="projectPanel"
            tabIndex={view === 'project' ? 0 : -1}
            className={view === 'project' ? 'is-active' : ''}
            onClick={() => setView('project')}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              setView(view === 'recent' ? 'project' : 'recent');
              document.getElementById(view === 'recent' ? 'projectTab' : 'recentTab')?.focus();
            }}
          >
            按项目
          </button>
        </div>
        <div className="picker-actions">
          <SearchField
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索项目或对话"
            aria-label="搜索项目或对话"
          />
          <Button
            size="sm"
            variant="ghost"
            disabled={selectableVisible.length === 0}
            onClick={() => onSetMany(selectableVisible.map((item) => item.id), !allVisibleSelected)}
          >
            {allVisibleSelected ? '取消全选当前结果' : `全选当前结果（${selectableVisible.length}）`}
          </Button>
        </div>
      </div>

      {filtered.length === 0 && (
        <EmptyState
          title="没有找到相关对话"
          description="换个关键词，或清除搜索后再试。"
          action={<Button size="sm" onClick={() => setQuery('')}>清除搜索</Button>}
        />
      )}

      {view === 'recent' && filtered.length > 0 && (
        <div id="recentPanel" role="tabpanel" aria-labelledby="recentTab" className="recent-list">
          {visibleConversations.map(renderRow)}
        </div>
      )}

      {view === 'project' && filtered.length > 0 && (
        <div id="projectPanel" role="tabpanel" aria-labelledby="projectTab" className="project-list">
          {renderProjectGroups.map(({ project, items, allItems }) => {
            const selectable = allItems.filter((item) => !item.disabled);
            const checkedCount = selectable.filter((item) => selectedIds.has(item.id)).length;
            const allChecked = selectable.length > 0 && checkedCount === selectable.length;
            const mixed = checkedCount > 0 && checkedCount < selectable.length;
            const isCollapsed = collapsed.has(project.id);
            return (
              <section className={cx('project-group', isCollapsed && 'is-collapsed')} key={project.id}>
                <div className="project-head">
                  <TriStateCheckbox
                    checked={allChecked}
                    indeterminate={mixed}
                    disabled={selectable.length === 0}
                    onChange={(checked) => onSetMany(selectable.map((item) => item.id), checked)}
                    label={`选择 ${project.name} 项目全部对话`}
                  />
                  <button
                    type="button"
                    className="project-toggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleProject(project.id)}
                  >
                    <CaretDown aria-hidden="true" />
                    <span className="project-name">
                      <strong>{project.name}</strong>
                      <small>{project.path ? project.path : '没有项目信息，也可以单独迁移'}</small>
                    </span>
                  </button>
                  <span className="project-count">{allItems.length} 条对话</span>
                </div>
                {!isCollapsed && (
                  <div className="project-rows">
                    {project.id === 'ungrouped' && (
                      <div className="ungrouped-note">
                        <Info aria-hidden="true" />
                        <span>这些对话没有关联项目。迁移后会放到目标工具的“未分组”，下一步可以改为已有项目或新建项目。</span>
                      </div>
                    )}
                    {items.map(renderRow)}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {remainingCount > 0 && (
        <Button
          variant="ghost"
          size="sm"
          style={{ justifySelf: 'center' }}
          onClick={() => setVisibleCount((current) => current + PAGE_SIZE)}
        >
          显示更多（剩余 {remainingCount} 条）
        </Button>
      )}

      <div className="selection-footer">
        <div className="selection-count">
          <span>已选 <strong>{selected.length}</strong> 条对话</span>
          <span className="muted">约 {selectedMessages} 条消息</span>
          {hiddenSelected.length > 0 && <span className="muted">其中 {hiddenSelected.length} 条不在当前结果</span>}
        </div>
        <span className="selection-safe"><Folder aria-hidden="true" />原对话会保留</span>
      </div>
    </div>
  );
}
