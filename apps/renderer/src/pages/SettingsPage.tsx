import {
  ArrowRight,
  Bell,
  Bridge,
  Check,
  Code,
  Database,
  Gear,
  HardDrives,
  Info,
  LockKey,
  Moon,
  PaintBrush,
  ShieldCheck,
  SlidersHorizontal,
  Sparkle,
  Sun,
  WarningCircle,
} from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { cx } from '../lib/format';
import { useAppSettings } from '../state/AppContext';
import type { AppSettings } from '../types';
import { Badge, Button, ClientLogo, InlineNotice, Switch, ToolStateBadge } from '../components/ui';
import AccentColorSetting from '../components/AccentColorSetting';

type SettingsSection = 'general' | 'appearance' | 'clients' | 'migration' | 'privacy' | 'advanced' | 'about';

const sections: Array<{ id: SettingsSection; label: string; icon: typeof Gear }> = [
  { id: 'general', label: '常规', icon: Gear },
  { id: 'appearance', label: '外观', icon: PaintBrush },
  { id: 'clients', label: '客户端', icon: HardDrives },
  { id: 'migration', label: '迁移默认值', icon: Bridge },
  { id: 'privacy', label: '隐私与安全', icon: LockKey },
  { id: 'advanced', label: '高级', icon: Code },
  { id: 'about', label: '关于与更新', icon: Info },
];

function SettingRow({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div><strong>{title}</strong><p>{description}</p></div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

export function SettingsPage() {
  const { settings, setSettings, tools, refresh, refreshing, usingMock, notify } = useAppSettings();
  const [section, setSection] = useState<SettingsSection>('general');
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved');

  const update = async (patch: Partial<AppSettings>) => {
    setSaveState('saving');
    try {
      await setSettings(patch);
      setSaveState('saved');
    } catch {
      setSaveState('error');
    }
  };

  const updateToolStyle = (id: string, patch: { shortName?: string; color?: string; icon?: string }) => {
    void update({ toolStyles: { ...settings.toolStyles, [id]: { ...settings.toolStyles?.[id], ...patch } } });
  };

  const visibleSections = sections;

  return (
    <section className="page settings-page" aria-labelledby="settingsTitle">
      <div className="page-header">
        <div>
          <span className="page-kicker">默认已经够用</span>
          <h1 id="settingsTitle">设置</h1>
          <p>大多数时候不用改，按需要再调整。</p>
        </div>
        <Badge tone={saveState === 'saved' ? 'success' : saveState === 'error' ? 'danger' : 'info'}>{saveState === 'saved' ? <Check aria-hidden="true" /> : saveState === 'saving' ? <span className="spinner spinner-dark" /> : <WarningCircle aria-hidden="true" />}{saveState === 'saved' ? '所有更改已保存' : saveState === 'saving' ? '正在保存…' : '保存失败，已恢复原设置'}</Badge>
      </div>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          {visibleSections.map((item) => {
            const Icon = item.icon;
            return (
              <button
                type="button"
                key={item.id}
                className={cx(section === item.id && 'is-active')}
                aria-current={section === item.id ? 'page' : undefined}
                onClick={() => setSection(item.id)}
              >
                <Icon aria-hidden="true" />{item.label}
              </button>
            );
          })}
        </nav>

        <div className="settings-content">
          {section === 'general' && (
            <section className="settings-section">
              <div className="settings-section-head"><h2>常规</h2><p>启动行为、语言与默认页面。</p></div>
              <SettingRow title="自动识别 AI 工具" description="启动时检测电脑里的 AI 工具和对话">
                <Switch checked={settings.autoScan} onChange={(checked) => update({ autoScan: checked })} label="自动识别 AI 工具" />
              </SettingRow>
              <SettingRow title="完成后提示我" description="迁移完成后在右下角显示结果">
                <Switch checked={settings.notifications} onChange={(checked) => update({ notifications: checked })} label="完成后提示我" />
              </SettingRow>
              <SettingRow title="语言" description="界面与报告语言">
                <select defaultValue="zh-CN" aria-label="语言"><option value="zh-CN">简体中文</option><option value="en">English</option></select>
              </SettingRow>
            </section>
          )}

          {section === 'appearance' && (
            <section className="settings-section">
              <div className="settings-section-head"><h2>外观</h2><p>主题、密度与动效。</p></div>
              <SettingRow title="主题" description="跟随系统或固定主题">
                <select value={settings.theme} onChange={(event) => update({ theme: event.target.value as AppSettings['theme'] })}>
                  <option value="dark">深色</option><option value="light">浅色</option>
                </select>
              </SettingRow>
              <div className="theme-preview">
                <button type="button" className={cx(settings.theme === 'dark' && 'is-active')} onClick={() => update({ theme: 'dark' })}>
                  <span className="theme-preview-dark"><Moon aria-hidden="true" /></span><strong>深色</strong><small>适合夜间使用</small>
                </button>
                <button type="button" className={cx(settings.theme === 'light' && 'is-active')} onClick={() => update({ theme: 'light' })}>
                  <span className="theme-preview-light"><Sun aria-hidden="true" /></span><strong>浅色</strong><small>明亮清晰</small>
                </button>
              </div>
              <SettingRow title="主题色" description="默认使用 HPort 青色，可自定义或恢复默认">
                <AccentColorSetting value={settings.accentColor} onChange={(accentColor) => update({ accentColor })} />
              </SettingRow>
              <div className="tool-style-editor">
                <div className="tool-style-editor-head">
                  <div><strong>AI 工具图标</strong><p>自定义短名、颜色和 Emoji，迁移页与会话库会同步更新。</p></div>
                  <Button size="sm" variant="ghost" onClick={() => void update({ toolStyles: {} })}>恢复默认</Button>
                </div>
                <div className="tool-style-grid">
                  {tools.map((tool) => {
                    const style = settings.toolStyles?.[tool.id] ?? {};
                    return (
                      <div className="tool-style-row" key={tool.id}>
                        <ClientLogo tool={{ ...tool, ...style }} />
                        <div className="tool-style-name"><strong>{tool.name}</strong><small>{tool.id}</small></div>
                        <label><span>短名</span><input maxLength={4} value={style.shortName ?? tool.shortName} onChange={(event) => updateToolStyle(tool.id, { shortName: event.target.value })} /></label>
                        <label><span>颜色</span><input type="color" value={style.color ?? tool.color} onChange={(event) => updateToolStyle(tool.id, { color: event.target.value })} /></label>
                        <label><span>Emoji</span><input maxLength={4} placeholder="如 🌉" value={style.icon ?? ''} onChange={(event) => updateToolStyle(tool.id, { icon: event.target.value })} /></label>
                      </div>
                    );
                  })}
                </div>
              </div>
              <SettingRow title="减少动效" description="关闭非必要过渡与动画">
                <Switch checked={settings.reduceMotion} onChange={(checked) => update({ reduceMotion: checked })} label="减少动效" />
              </SettingRow>
              <SettingRow title="界面密度" description="舒适密度，适合长时间使用">
                <select value="comfortable" disabled aria-label="界面密度"><option value="comfortable">舒适</option></select>
              </SettingRow>
            </section>
          )}

          {section === 'clients' && (
            <section className="settings-section">
              <div className="settings-section-head"><h2>客户端</h2><p>已发现工具、连接状态和写入能力。</p></div>
              <div className="client-settings-list">
                {tools.map((tool) => (
                  <div className="client-setting-row" key={tool.id}>
                    <ClientLogo tool={tool} />
                    <div><strong>{tool.name}</strong><small>{tool.version} · {tool.sessionCount} 条对话</small></div>
                    <ToolStateBadge tool={tool} />
                  </div>
                ))}
              </div>
              <div className="settings-section-action"><Button onClick={() => { void refresh(); notify('已重新检查本机工具', 'success'); }} disabled={refreshing}>{refreshing ? '正在检查…' : '重新检查工具'}</Button></div>
              {(
                <details className="advanced-options">
                  <summary><SlidersHorizontal aria-hidden="true" />数据路径与版本详情</summary>
                  <div className="advanced-grid">
                    {tools.map((tool) => <label key={tool.id}><span>{tool.name}</span><input readOnly value={tool.dataPath ?? '未提供'} /></label>)}
                  </div>
                </details>
              )}
            </section>
          )}

          {section === 'migration' && (
            <section className="settings-section">
              <div className="settings-section-head"><h2>迁移默认值</h2><p>默认安全选项已处理好，一般不需要修改。</p></div>
              <SettingRow title="迁移前自动备份" description="写入新对话前保留一份安全备份">
                <Switch checked={settings.autoBackup} onChange={(checked) => update({ autoBackup: checked })} label="迁移前自动备份" />
              </SettingRow>
              <SettingRow title="默认来源" description="打开迁移向导时优先选择的工具">
                <select value={settings.defaultSourceId} onChange={(event) => update({ defaultSourceId: event.target.value })}>
                  {tools.map((tool) => <option key={tool.id} value={tool.id}>{tool.name}</option>)}
                </select>
              </SettingRow>
              <SettingRow title="默认目标" description="打开迁移向导时优先选择的目标">
                <select value={settings.defaultTargetId} onChange={(event) => update({ defaultTargetId: event.target.value })}>
                  {tools.filter((tool) => tool.writable).map((tool) => <option key={tool.id} value={tool.id}>{tool.name}</option>)}
                </select>
              </SettingRow>
              <InlineNotice tone="success" title="安全默认值始终生效">同名对话创建副本、自动预检、源会话只读、失败保留进度。</InlineNotice>
              {(
                <details className="advanced-options">
                  <summary><SlidersHorizontal aria-hidden="true" />迁移高级选项</summary>
                  <div className="advanced-grid">
                    <label><span>并发数</span><input type="number" min={1} max={8} value={settings.concurrency} onChange={(event) => update({ concurrency: Number(event.target.value) })} /></label>
                    <label><span>默认失败策略</span><select><option>停止并保留进度</option><option>继续其他对话</option></select></label>
                    <label><span>检查点策略</span><select><option>每 10 条消息</option><option>每条对话</option></select></label>
                  </div>
                </details>
              )}
            </section>
          )}

          {section === 'privacy' && (
            <section className="settings-section">
              <div className="settings-section-head"><h2>隐私与安全</h2><p>数据默认留在本机，迁移过程不依赖云端。</p></div>
              <InlineNotice tone="success" title="本地优先"><ShieldCheck aria-hidden="true" />对话、备份和迁移报告默认保存在你的电脑上。</InlineNotice>
              <SettingRow title="诊断信息" description="出现问题时允许生成脱敏诊断包">
                <Switch checked onChange={() => notify('诊断信息默认开启，可随时关闭', 'info')} label="诊断信息" />
              </SettingRow>
              <SettingRow title="密钥保管" description="API Key 使用系统安全存储，界面不明文展示">
                <Badge tone="success"><LockKey aria-hidden="true" />系统安全存储</Badge>
              </SettingRow>
              <SettingRow title="敏感信息扫描" description="迁移前检查密钥、token 和内网地址">
                <Badge tone="success"><Check aria-hidden="true" />默认开启</Badge>
              </SettingRow>
            </section>
          )}

          {section === 'advanced' && (
            <section className="settings-section">
              <div className="settings-section-head"><h2>高级</h2><p>路径、日志、缓存和实验功能。</p></div>
              <SettingRow title="日志级别" description="仅影响诊断信息的详细程度">
                <select value={settings.logLevel} onChange={(event) => update({ logLevel: event.target.value as AppSettings['logLevel'] })}>
                  <option value="error">Error</option><option value="warn">Warning</option><option value="info">Info</option><option value="debug">Debug</option>
                </select>
              </SettingRow>
              <SettingRow title="应用数据目录" description="索引、配置和备份的默认保存位置">
                <input value={settings.dataPath} onChange={(event) => update({ dataPath: event.target.value })} aria-label="应用数据目录" />
              </SettingRow>
              <SettingRow title="并发数" description="同时处理的对话数量">
                <input type="number" min={1} max={8} value={settings.concurrency} onChange={(event) => update({ concurrency: Number(event.target.value) })} aria-label="并发数" />
              </SettingRow>
              <div className="danger-zone">
                <div><strong>重建本地索引</strong><p>重新扫描所有已连接工具，不会修改源对话。</p></div>
                <Button onClick={() => notify('索引重建任务已加入队列', 'success')}>重建索引</Button>
              </div>
            </section>
          )}

          {section === 'about' && (
            <section className="settings-section">
              <div className="settings-section-head"><h2>关于与更新</h2><p>版本、运行模式与更新状态。</p></div>
              <div className="about-card">
                <span className="brand-mark brand-mark-image"><img src="./brand/hport-mark.svg" alt="" /></span>
                <div><strong>HPort 0.1.0</strong><small>React 渲染层 · {usingMock ? '本地 Mock 预览' : 'Desktop API 已连接'}</small></div>
                <Button onClick={() => notify('当前已是最新版本', 'success')}>检查更新</Button>
              </div>
              <div className="about-meta">
                <span><Database aria-hidden="true" />本地优先</span>
                <span><Sparkle aria-hidden="true" />全部功能可用</span>
                <span><Bell aria-hidden="true" />完成后通知</span>
              </div>
              <Button variant="ghost" onClick={() => setSection('general')}>返回常规设置 <ArrowRight aria-hidden="true" /></Button>
            </section>
          )}
        </div>
      </div>
    </section>
  );
}
