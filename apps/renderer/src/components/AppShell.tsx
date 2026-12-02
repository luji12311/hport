import {
  ArrowsLeftRight,
  ArrowSquareOut,
  ChatCircle,
  ClockCounterClockwise,
  Gear,
  MagnifyingGlass,
  Moon,
  PuzzlePiece,
  ShieldCheck,
  Sun,
} from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { useApp } from '../state/AppContext';
import type { PageId } from '../types';
import { cx } from '../lib/format';
import { IconButton } from './ui';

const navigation: Array<{ id: PageId; label: string; icon: typeof ChatCircle }> = [
  { id: 'library', label: '我的对话', icon: ChatCircle },
  { id: 'migrate', label: '迁移对话', icon: ArrowsLeftRight },
  { id: 'transfer', label: '跨设备迁移', icon: ArrowSquareOut },
  { id: 'history', label: '迁移记录', icon: ClockCounterClockwise },
  { id: 'plugins', label: '插件', icon: PuzzlePiece },
];

const pageTitles: Record<PageId, string> = {
  library: '我的对话',
  migrate: '迁移对话',
  transfer: '跨设备迁移',
  history: '迁移记录',
  plugins: '插件',
  settings: '设置',
};

export function AppShell({
  page,
  onNavigate,
  children,
}: {
  page: PageId;
  onNavigate: (page: PageId) => void;
  children: ReactNode;
}) {
  const { settings, setSettings, usingMock, refreshing } = useApp();

  const toggleTheme = () => {
    void setSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' });
  };

  return (
    <div className="app-shell">
      <header className="titlebar">
        <button className="titlebar-brand" type="button" onClick={() => onNavigate('migrate')}>
          <span className="brand-mark brand-mark-image"><img src="./brand/hport-mark.svg" alt="" /></span>
          <span>HPort</span>
        </button>
        <div className="titlebar-title"><span className="titlebar-context-dot" />{pageTitles[page]}</div>
        <div className="titlebar-actions">
          <button
            type="button"
            className="titlebar-search"
            onClick={() => {
              onNavigate('library');
              window.setTimeout(() => {
                document.querySelector<HTMLInputElement>('input[aria-label="搜索我的对话"]')?.focus();
              }, 30);
            }}
          >
            <MagnifyingGlass aria-hidden="true" />
            <span>搜索对话</span>
            <kbd>Ctrl K</kbd>
          </button>
          {usingMock && <span className="preview-badge">本地预览</span>}
          <IconButton label={settings.theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'} onClick={toggleTheme}>
            {settings.theme === 'dark' ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
          </IconButton>

        </div>
      </header>

      <aside className="sidebar">
        <nav className="nav-group" aria-label="主导航">
          {navigation.map((item) => {
            const Icon = item.icon;
            const active = page === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={cx('nav-item', active && 'is-active')}
                aria-current={active ? 'page' : undefined}
                onClick={() => onNavigate(item.id)}
              >
                <Icon aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="sidebar-bottom">

          <button
            type="button"
            className={cx('nav-item', page === 'settings' && 'is-active')}
            aria-current={page === 'settings' ? 'page' : undefined}
            onClick={() => onNavigate('settings')}
          >
            <Gear aria-hidden="true" />
            <span>设置</span>
          </button>
          <div className="local-note">
            <ShieldCheck aria-hidden="true" />
            <span>数据只保存在你的电脑上</span>
          </div>
        </div>
      </aside>

      <main className="main-area" id="mainContent" tabIndex={-1}>
        {children}
      </main>

      <footer className="statusbar">
        <div>
          <span className="status-dot success" />
          <span>{refreshing ? '正在刷新索引' : '索引就绪'}</span>
          <span className="divider" />
          <span>本地模式</span>
        </div>
        <div>
          <span>v0.1.0</span>
        </div>
      </footer>
    </div>
  );
}
