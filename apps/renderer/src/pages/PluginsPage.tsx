import { FolderOpen, PuzzlePiece } from '@phosphor-icons/react';
import { memo, useCallback, useEffect, useState } from 'react';
import { Badge, Button, InlineNotice, Switch } from '../components/ui';
import { bridge } from '../lib/bridge';
import { cx } from '../lib/format';
import { useAppActions } from '../state/AppContext';
import type { PluginInfo, PluginStoreCatalog } from '../types';
import './plugins-page.css';

const pluginLogos: Record<string, string> = {
  'com.harnessbridge.adapter.claude-code': './tools/claude-code.svg',
  'com.harnessbridge.plugin.claude-code': './tools/claude-code.svg',
  'com.harnessbridge.adapter.codex': './tools/codex.svg',
  'com.harnessbridge.plugin.codex': './tools/codex.svg',
  'com.harnessbridge.adapter.antigravity': './tools/antigravity.png',
  'com.harnessbridge.plugin.antigravity-native': './tools/antigravity.png',
  'com.harnessbridge.plugin.trae': './tools/trae.png',
  'com.harnessbridge.plugin.cursor': './tools/cursor.png',
  'com.harnessbridge.plugin.pi': './tools/pi.svg',
  'com.harnessbridge.plugin.workbuddy': './tools/workbuddy.svg',
  'com.harnessbridge.plugin.qwen-code': './tools/qwen-code.png',
  'com.harnessbridge.plugin.opencode': './tools/opencode.png',
  'com.harnessbridge.plugin.aider': './tools/aider.png',
  'com.harnessbridge.plugin.continue': './tools/continue.png',
  'com.harnessbridge.adapter.dsh': './tools/deepseek.svg',
  'com.harnessbridge.adapter.alma': './tools/alma.png',
};

const PluginRow = memo(function PluginRow({
  plugin,
  busy,
  onToggle,
}: {
  plugin: PluginInfo;
  busy: boolean;
  onToggle: (plugin: PluginInfo, enabled: boolean) => void;
}) {
  const statusLabel = plugin.status === 'enabled' ? '已启用' : plugin.status === 'disabled' ? '已禁用' : '加载失败';
  const statusTone = plugin.status === 'enabled' ? 'success' : plugin.status === 'error' ? 'danger' : 'neutral';
  return (
    <div className={cx('plugin-row', plugin.status === 'error' && 'is-error')}>
      <span className="plugin-icon">{pluginLogos[plugin.id] ? <img src={pluginLogos[plugin.id]} alt="" /> : <PuzzlePiece aria-hidden="true" />}</span>
      <div className="plugin-details">
        <div className="plugin-title-line">
          <strong>{plugin.name}</strong>
          <Badge tone={plugin.source === 'builtin' ? 'info' : 'neutral'}>{plugin.source === 'builtin' ? '内置' : '外部'}</Badge>
          <Badge tone={statusTone}>{statusLabel}</Badge>
        </div>
        <small>v{plugin.version} · {plugin.id}</small>
        {plugin.description && <p>{plugin.description}</p>}
        {plugin.source === 'external' && plugin.path && <code className="plugin-path">{plugin.path}</code>}
        {plugin.error && <div className="plugin-error" role="alert">{plugin.error}</div>}
      </div>
      <div className="plugin-toggle">
        {plugin.canToggle ? (
          <Switch
            checked={plugin.enabled}
            onChange={(checked) => onToggle(plugin, checked)}
            disabled={busy}
            label={`${plugin.enabled ? '禁用' : '启用'}${plugin.name}`}
          />
        ) : <span className="plugin-builtin-lock">随应用内置</span>}
      </div>
    </div>
  );
});

export function PluginsPage() {
  const { notify } = useAppActions();
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [pluginsLoading, setPluginsLoading] = useState(false);
  const [pluginBusyId, setPluginBusyId] = useState<string | null>(null);
  const [installingPlugin, setInstallingPlugin] = useState(false);
  const [installMode, setInstallMode] = useState<'local' | 'github' | 'gitcode'>('local');
  const [repositoryUrl, setRepositoryUrl] = useState('');
  const [storeCatalog, setStoreCatalog] = useState<PluginStoreCatalog['plugins']>([]);
  const [pluginInstallError, setPluginInstallError] = useState<string | null>(null);

  const loadPlugins = useCallback(async () => {
    console.info('[plugins] load-start');
    setPluginsLoading(true);
    try {
      const next = await bridge.listPlugins();
      console.info('[plugins] load-complete', JSON.stringify({ count: next.length }));
      setPlugins(next);
    } catch (error) {
      notify(error instanceof Error ? error.message : '读取插件列表时遇到问题', 'danger');
    } finally {
      setPluginsLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void loadPlugins();
    void fetch('./plugins/registry.json')
      .then((response) => response.json() as Promise<PluginStoreCatalog>)
      .then((catalog) => setStoreCatalog(catalog.plugins))
      .catch(() => setStoreCatalog([]));
  }, [loadPlugins]);

  const installPlugin = async () => {
    console.info('[plugins] install-click', JSON.stringify({ installMode, repositoryUrl }));
    setPluginInstallError(null);
    if (installMode !== 'local') {
      const value = repositoryUrl.trim();
      const host = installMode === 'gitcode' ? 'gitcode\\.com' : 'github\\.com';
      if (!new RegExp(`^(https?://${host}/)?[^/\\\\\\s]+/[^/\\\\\\s]+$`, 'i').test(value)) {
        setPluginInstallError(`${installMode === 'gitcode' ? 'GitCode' : 'GitHub'} 地址格式应为 https://${installMode === 'gitcode' ? 'gitcode.com' : 'github.com'}/owner/repo 或 owner/repo`);
        return;
      }
    }
    setInstallingPlugin(true);
    try {
      const installed = installMode === 'local'
        ? await bridge.installPlugin({ source: 'local' })
        : await bridge.installPlugin({ source: installMode, url: repositoryUrl.trim() });
      if (!installed) return;
      await loadPlugins();
      if (installed.status === 'error') {
        setPluginInstallError(`插件已复制，但加载失败：${installed.error ?? '未知错误'}`);
        notify(`插件已复制，但加载失败：${installed.error ?? '未知错误'}`, 'warning');
      } else {
        notify('插件安装成功', 'success');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '插件安装失败';
      setPluginInstallError(message);
      notify(message, 'danger');
    } finally {
      setInstallingPlugin(false);
    }
  };

  const installStorePlugin = async (pluginId: string) => {
    setPluginInstallError(null);
    setPluginBusyId(pluginId);
    try {
      const installed = await bridge.installStorePlugin(pluginId);
      await loadPlugins();
      if (installed.status === 'error') {
        setPluginInstallError(`插件已复制，但加载失败：${installed.error ?? '未知错误'}`);
        notify(`插件加载失败：${installed.error ?? '未知错误'}`, 'warning');
      } else {
        notify('插件安装成功', 'success');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '插件安装失败';
      setPluginInstallError(message);
      notify(message, 'danger');
    } finally {
      setPluginBusyId(null);
    }
  };

  const togglePlugin = useCallback(async (plugin: PluginInfo, enabled: boolean) => {
    console.info('[plugins] toggle', JSON.stringify({ pluginId: plugin.id, enabled }));
    setPluginBusyId(plugin.id);
    try {
      const updated = await bridge.setPluginEnabled(plugin.id, enabled);
      setPlugins((current) => current.map((item) => item.id === updated.id ? updated : item));
      if (updated.status === 'error') {
        notify(`插件加载失败：${updated.error ?? '未知错误'}`, 'danger');
      } else {
        notify(updated.status === 'enabled' ? '插件已启用' : '插件已禁用', 'success');
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : '插件状态更新失败', 'danger');
    } finally {
      setPluginBusyId(null);
    }
  }, [notify]);

  const openPluginDirectory = async () => {
    try {
      await bridge.openPluginDirectory();
    } catch (error) {
      notify(error instanceof Error ? error.message : '打开插件目录失败', 'danger');
    }
  };

  const pluginDirectory = plugins.find((plugin) => plugin.directory)?.directory;

  return (
    <section className="page plugins-page" aria-labelledby="pluginsTitle">
      <div className="page-header">
        <div>
          <span className="page-kicker">扩展与适配</span>
          <h1 id="pluginsTitle">插件</h1>
          <p>管理内置适配器与本地外部插件，按需启用扩展能力。</p>
        </div>
      </div>

      <section className="settings-section plugin-store" aria-label="插件商店">
        <div className="settings-section-head">
          <div><span className="page-kicker">官方精选</span><h2>插件商店</h2><p>一键安装官方适配器；GitHub 与 GitCode 仓库也可在下方手动安装。</p></div>
        </div>
        <div className="plugin-store-grid">
          {storeCatalog.map((item) => {
            const installed = plugins.some((plugin) => plugin.id === item.id);
            return (
              <article className="plugin-store-card" key={item.id}>
                <span className="plugin-icon">{pluginLogos[item.id] ? <img src={pluginLogos[item.id]} alt="" /> : <PuzzlePiece aria-hidden="true" />}</span>
                <div className="plugin-store-card-body">
                  <div className="plugin-title-line"><strong>{item.name}</strong><Badge tone="neutral">v{item.version}</Badge></div>
                  <p>{item.description}</p>
                </div>
                <Button size="sm" variant={installed ? 'ghost' : 'primary'} disabled={installed || pluginBusyId === item.id} onClick={() => void installStorePlugin(item.id)}>{installed ? '已安装' : pluginBusyId === item.id ? '安装中…' : '安装'}</Button>
              </article>
            );
          })}
        </div>
      </section>

      <section className="settings-section plugin-settings" aria-label="插件管理">
        <div className="settings-section-head plugin-settings-head">
          <div><h2>插件管理</h2><p>内置适配器随应用提供；外部插件可从本地文件夹、GitHub 或 GitCode 安装，支持一个仓库包含多个插件。</p></div>
          <div className="plugin-header-actions">
            <Button size="sm" onClick={() => void loadPlugins()} disabled={pluginsLoading}>刷新</Button>
            <Button size="sm" variant="primary" onClick={() => void installPlugin()} disabled={installingPlugin || (installMode !== 'local' && !repositoryUrl.trim())}>{installingPlugin ? '正在安装…' : installMode === 'local' ? '从本地安装' : `从 ${installMode === 'gitcode' ? 'GitCode' : 'GitHub'} 安装`}</Button>
          </div>
        </div>
        <div className="plugin-install-panel">
          <div className="plugin-install-tabs" role="tablist" aria-label="插件安装方式">
            <button type="button" role="tab" aria-selected={installMode === 'local'} className={installMode === 'local' ? 'is-active' : ''} onClick={() => setInstallMode('local')}>本地安装</button>
            <button type="button" role="tab" aria-selected={installMode === 'github'} className={installMode === 'github' ? 'is-active' : ''} onClick={() => setInstallMode('github')}>GitHub 安装</button>
            <button type="button" role="tab" aria-selected={installMode === 'gitcode'} className={installMode === 'gitcode' ? 'is-active' : ''} onClick={() => setInstallMode('gitcode')}>GitCode 安装</button>
          </div>
          {installMode !== 'local' ? (
            <label className="plugin-github-field">
              <span>{installMode === 'gitcode' ? 'GitCode' : 'GitHub'} 仓库</span>
              <input value={repositoryUrl} onChange={(event) => setRepositoryUrl(event.target.value)} placeholder={`https://${installMode === 'gitcode' ? 'gitcode.com' : 'github.com'}/owner/repo`} />
            </label>
          ) : (
            <p className="plugin-install-help">点击“从本地安装”，选择包含 plugin.json 的插件文件夹，或包含多个插件的仓库目录。</p>
          )}
        </div>
        {pluginInstallError && <InlineNotice tone="danger" title="插件安装失败">{pluginInstallError}</InlineNotice>}
        <div className="plugin-directory-bar">
          <FolderOpen aria-hidden="true" />
          <div><strong>插件目录</strong><code>{pluginDirectory ?? '正在读取…'}</code></div>
          <Button size="sm" onClick={() => void openPluginDirectory()}>打开目录</Button>
        </div>
        <div className="plugin-list">
          {pluginsLoading && plugins.length === 0 && <div className="plugin-empty">正在读取插件列表…</div>}
          {!pluginsLoading && plugins.length === 0 && <div className="plugin-empty">暂无插件</div>}
          {plugins.map((plugin) => (
            <PluginRow
              key={plugin.id}
              plugin={plugin}
              busy={pluginBusyId === plugin.id}
              onToggle={togglePlugin}
            />
          ))}
        </div>
      </section>
    </section>
  );
}
