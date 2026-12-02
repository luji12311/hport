import { describe, expect, it } from 'vitest';
import { getVisibleProjectNames, summarizeSourceProjects } from '../src/lib/projectSummary';
import type { Conversation } from '../src/types';

function conversation(projectId: string, projectName: string): Conversation {
  return {
    id: `${projectId}-${projectName}`,
    sourceId: 'claude-code',
    projectId,
    projectName,
    title: projectName,
    preview: '',
    updatedAt: new Date(0).toISOString(),
    messageCount: 1,
    attachmentCount: 0,
    status: 'ready',
  };
}

describe('source project summary', () => {
  it('counts unique projects in first-seen order and builds the compact label', () => {
    const items = Array.from({ length: 9 }, (_, index) => conversation(`project-${index}`, `项目 ${index + 1}`));
    items.push(conversation('project-0', '项目 1'));

    expect(summarizeSourceProjects(items)).toEqual({
      count: 9,
      names: Array.from({ length: 9 }, (_, index) => `项目 ${index + 1}`),
      hasUngrouped: false,
      label: '9 个项目 · 保持原有项目结构',
    });
  });

  it('excludes ungrouped conversations from the project count', () => {
    const summary = summarizeSourceProjects([
      conversation('project-a', 'Alpha'),
      conversation('ungrouped', '未分组对话'),
      conversation('', '未分组对话'),
    ]);

    expect(summary).toEqual({
      count: 1,
      names: ['Alpha'],
      hasUngrouped: true,
      label: '1 个项目 · 保持原有项目结构',
    });
  });

  it('falls back to an ungrouped summary when no named project exists', () => {
    expect(summarizeSourceProjects([conversation('ungrouped', '未分组对话')])).toEqual({
      count: 0,
      names: [],
      hasUngrouped: true,
      label: '未分组对话 · 保持原有项目结构',
    });
  });

  it('shows at most three names by default and all names when expanded', () => {
    const names = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'];
    expect(getVisibleProjectNames(names, false)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(getVisibleProjectNames(names, true)).toEqual(names);
  });
});
