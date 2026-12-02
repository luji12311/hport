import {
  Check,
  MagnifyingGlass,
} from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { cx } from '../lib/format';
import type { Tool } from '../types';
import { ClientLogo, ToolStateBadge } from './ui';

export interface ToolPickerProps {
  tools: Tool[];
  selectedId?: string;
  onSelect: (tool: Tool) => void;
  onClose: () => void;
  mode: 'source' | 'target';
  sourceId?: string;
}

const statusLabel = (tool: Tool) => {
  if (!tool.connected) return '未连接';
  if (!tool.writable) return '只读';
  if (tool.running) return '运行中';
  return '可写入';
};

const kindLabel = (tool: Tool) => tool.kind === 'ide' ? 'IDE' : tool.kind === 'desktop' ? '桌面' : 'CLI';

export function ToolPicker({
  tools,
  selectedId,
  onSelect,
  onClose,
  mode,
  sourceId,
}: ToolPickerProps) {
  const listboxId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | undefined>(selectedId);

  const isDisabled = useCallback(
    (tool: Tool) => mode === 'target' && (!tool.writable || tool.id === sourceId),
    [mode, sourceId],
  );

  const disabledReason = useCallback(
    (tool: Tool) => {
      if (mode !== 'target') return undefined;
      if (!tool.writable) return '只读';
      if (tool.id === sourceId) return '当前来源';
      return undefined;
    },
    [mode, sourceId],
  );

  const filteredTools = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    if (!normalizedQuery) return tools;
    return tools.filter((tool) => {
      const searchable = [
        tool.name,
        tool.shortName,
        tool.id,
        tool.description ?? '',
        statusLabel(tool),
      ].join(' ').toLocaleLowerCase();
      return searchable.includes(normalizedQuery);
    });
  }, [query, tools]);

  const orderedTools = useMemo(
    () => [...filteredTools].sort((left, right) => Number(right.id === selectedId) - Number(left.id === selectedId)),
    [filteredTools, selectedId],
  );

  const enabledTools = useMemo(
    () => orderedTools.filter((tool) => !isDisabled(tool)),
    [isDisabled, orderedTools],
  );

  const optionId = useCallback(
    (toolId: string) => `${listboxId}-${encodeURIComponent(toolId)}`,
    [listboxId],
  );

  const activeTool = enabledTools.find((tool) => tool.id === activeId);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    setActiveId(enabledTools[0]?.id);
  }, [enabledTools]);

  useEffect(() => {
    if (!activeId) return;
    const list = listRef.current;
    const option = document.getElementById(optionId(activeId));
    if (!list || !option) return;
    const listRect = list.getBoundingClientRect();
    const optionRect = option.getBoundingClientRect();
    if (optionRect.top < listRect.top) {
      list.scrollTop -= listRect.top - optionRect.top;
    } else if (optionRect.bottom > listRect.bottom) {
      list.scrollTop += optionRect.bottom - listRect.bottom;
    }
  }, [activeId, optionId, orderedTools]);

  const moveActive = (direction: -1 | 1) => {
    if (enabledTools.length === 0) return;
    const currentIndex = enabledTools.findIndex((tool) => tool.id === activeId);
    const nextIndex = currentIndex < 0
      ? direction === 1 ? 0 : enabledTools.length - 1
      : (currentIndex + direction + enabledTools.length) % enabledTools.length;
    setActiveId(enabledTools[nextIndex].id);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(-1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (activeTool) onSelect(activeTool);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const searchLabel = mode === 'source' ? '搜索来源工具' : '搜索目标工具';
  const listLabel = mode === 'source' ? '来源工具列表' : '目标工具列表';

  return (
    <div className="tool-picker">
      <div className="search-field tool-picker-search">
        <MagnifyingGlass aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label={searchLabel}
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={activeTool ? optionId(activeTool.id) : undefined}
          aria-describedby={hintId}
          placeholder="搜索工具名称或状态"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="done"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>

      <div
        ref={listRef}
        id={listboxId}
        className="tool-picker-list"
        role="listbox"
        aria-label={listLabel}
      >
        {orderedTools.length === 0 && (
          <div className="tool-picker-empty" role="status">
            <MagnifyingGlass aria-hidden="true" />
            <span>没有匹配的工具，换个关键词试试。</span>
          </div>
        )}
        {orderedTools.map((tool, index) => {
          const selected = tool.id === selectedId;
          const active = tool.id === activeId;
          const disabled = isDisabled(tool);
          const reason = disabledReason(tool);
          return (
            <div
              key={tool.id}
              id={optionId(tool.id)}
              className={cx(
                'tool-picker-option',
                selected && 'is-selected',
                active && 'is-active',
                disabled && 'is-disabled',
              )}
              role="option"
              aria-selected={selected}
              aria-disabled={disabled || undefined}
              aria-posinset={index + 1}
              aria-setsize={orderedTools.length}
              aria-label={`${tool.name}，${tool.sessionCount} 条对话，${reason ?? statusLabel(tool)}`}
              data-tool-id={tool.id}
              title={tool.description ?? `${tool.name} · ${statusLabel(tool)}`}
              onMouseDown={(event) => event.preventDefault()}
              onPointerMove={() => {
                if (!disabled && activeId !== tool.id) setActiveId(tool.id);
              }}
              onClick={() => {
                if (!disabled) onSelect(tool);
              }}
            >
              <ClientLogo tool={tool} size="sm" />
              <span className="tool-picker-option-main">
                <span className="tool-picker-option-title">
                  <strong>{tool.name}</strong>
                  <span className="tool-kind-badge">{kindLabel(tool)}</span>
                </span>
                <small>{tool.sessionCount} 条对话</small>
              </span>
              <span className="tool-picker-option-meta">
                {reason ? <span className="tool-picker-disabled">{reason}</span> : <ToolStateBadge tool={tool} />}
              </span>
              {selected && <Check className="tool-picker-check" aria-hidden="true" weight="bold" />}
            </div>
          );
        })}
      </div>

      <div className="tool-picker-footer">
        <span>{orderedTools.length} / {tools.length} 个工具</span>
        <span id={hintId}>
          <kbd>↑</kbd><kbd>↓</kbd> 选择
          <kbd>Enter</kbd> 确认
          <kbd>Esc</kbd> 关闭
        </span>
      </div>
    </div>
  );
}
