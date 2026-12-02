import type { Conversation } from '../types';

export interface SourceProjectSummary {
  count: number;
  names: string[];
  hasUngrouped: boolean;
  label: string;
}

export function summarizeSourceProjects(conversations: Conversation[]): SourceProjectSummary {
  const projects = new Map<string, string>();
  let hasUngrouped = false;

  conversations.forEach((conversation) => {
    const fallbackId = 'ungrouped';
    const id = conversation.projectId?.trim() || fallbackId;
    const name = conversation.projectName?.trim() || id;
    if (id === fallbackId) {
      hasUngrouped = true;
      return;
    }
    if (!projects.has(id)) projects.set(id, name);
  });

  const names = Array.from(projects.values());
  const count = names.length;
  const label = count > 0
    ? `${count} 个项目 · 保持原有项目结构`
    : '未分组对话 · 保持原有项目结构';

  return { count, names, hasUngrouped, label };
}

export function getVisibleProjectNames(names: string[], expanded: boolean, limit = 3): string[] {
  return expanded ? names : names.slice(0, limit);
}
