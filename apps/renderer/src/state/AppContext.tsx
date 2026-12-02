import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Context,
  type ReactNode,
} from 'react';
import { defaultSettings, mockConversations, mockTools } from '../data/mock';
import { bridge, hasNativeApi, isMockMode } from '../lib/bridge';
import {
  applyTheme,
  mergeSettings,
  persistThemeSettings,
  readInitialSettings,
} from '../lib/theme';
import type {
  AppSettings,
  Conversation,
  MigrationRecord,
  RuntimeInfo,
  Tool,
} from '../types';

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`${label}读取超时`)), timeoutMs);
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (error) => { window.clearTimeout(timer); reject(error); },
    );
  });
}

export type ToastTone = 'info' | 'success' | 'warning' | 'danger';

interface ToastMessage {
  id: number;
  message: string;
  tone: ToastTone;
}

interface AppContextValue {
  tools: Tool[];
  conversations: Conversation[];
  history: MigrationRecord[];
  settings: AppSettings;
  selectedIds: Set<string>;
  loading: boolean;
  refreshing: boolean;
  runtimeInfo: RuntimeInfo | null;
  usingMock: boolean;
  toast: ToastMessage | null;
  setSettings: (patch: Partial<AppSettings>) => Promise<void>;
  toggleSelected: (id: string) => void;
  setManySelected: (ids: string[], selected: boolean) => void;
  clearSelected: () => void;
  selectConversations: (ids: string[]) => void;
  refresh: () => Promise<void>;
  recordMigration: (record: MigrationRecord) => void;
  replaceHistoryRecord: (record: MigrationRecord) => void;
  notify: (message: string, tone?: ToastTone) => void;
  dismissToast: () => void;
}

const AppContext = createContext<AppContextValue | null>(null);

type AppActionsValue = Pick<
  AppContextValue,
  | 'setSettings'
  | 'toggleSelected'
  | 'setManySelected'
  | 'clearSelected'
  | 'selectConversations'
  | 'refresh'
  | 'recordMigration'
  | 'replaceHistoryRecord'
  | 'notify'
  | 'dismissToast'
>;

type AppToolsValue = Pick<AppContextValue, 'tools' | 'notify'>;
type AppLibraryValue = Pick<
  AppContextValue,
  'tools' | 'conversations' | 'selectedIds' | 'toggleSelected' | 'setManySelected' | 'clearSelected' | 'refresh' | 'notify'
>;
type AppHistoryValue = Pick<
  AppContextValue,
  'history' | 'tools' | 'recordMigration' | 'replaceHistoryRecord' | 'notify'
>;
type AppSettingsValue = Pick<
  AppContextValue,
  'settings' | 'setSettings' | 'tools' | 'refresh' | 'refreshing' | 'usingMock' | 'notify'
>;
type AppRuntimeValue = Pick<AppContextValue, 'loading' | 'refreshing' | 'runtimeInfo' | 'usingMock'>;
type AppToastValue = Pick<AppContextValue, 'toast' | 'dismissToast'>;

const AppActionsContext = createContext<AppActionsValue | null>(null);
const AppToolsContext = createContext<AppToolsValue | null>(null);
const AppLibraryContext = createContext<AppLibraryValue | null>(null);
const AppHistoryContext = createContext<AppHistoryValue | null>(null);
const AppSettingsContext = createContext<AppSettingsValue | null>(null);
const AppRuntimeContext = createContext<AppRuntimeValue | null>(null);
const AppToastContext = createContext<AppToastValue | null>(null);

function withToolStyles(tools: Tool[], styles: AppSettings['toolStyles']): Tool[] {
  if (!styles) return tools;
  return tools.map((tool) => {
    const style = styles[tool.id];
    return style ? { ...tool, ...style } : tool;
  });
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [tools, setTools] = useState<Tool[]>(hasNativeApi ? [] : mockTools);
  const [conversations, setConversations] = useState<Conversation[]>(
    hasNativeApi ? [] : mockConversations,
  );
  const [history, setHistory] = useState<MigrationRecord[]>([]);
  const [settings, setSettingsState] = useState<AppSettings>(() =>
    readInitialSettings(defaultSettings),
  );
  const [settingsReady, setSettingsReady] = useState(false);
  const settingsRef = useRef(settings);
  const settingsRevision = useRef(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(hasNativeApi ? [] : ['hb-1', 'hb-2', 'hb-3']),
  );
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeInfo | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const notify = useCallback((message: string, tone: ToastTone = 'info') => {
    window.clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), message, tone });
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  const dismissToast = useCallback(() => {
    window.clearTimeout(toastTimer.current);
    setToast(null);
  }, []);

  const refresh = useCallback(async () => {
    const revisionAtStart = settingsRevision.current;
    setRefreshing(true);
    try {
      const results = await Promise.allSettled([
        withTimeout(bridge.getTools(), 60_000, '工具索引'),
        withTimeout(bridge.listConversations({ lifecycle: 'all' }), 60_000, '对话索引'),
        withTimeout(bridge.getMigrationHistory(), 10_000, '迁移记录'),
        withTimeout(bridge.getSettings(), 10_000, '设置'),
        withTimeout(bridge.getRuntimeInfo(), 10_000, '运行状态'),
      ]);
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failures.length) notify(failures.map((failure) => failure.reason instanceof Error ? failure.reason.message : String(failure.reason)).join('；'), 'warning');
      const [toolsResult, conversationsResult, historyResult, settingsResult, runtimeResult] = results;
      if (runtimeResult.status === 'fulfilled') setRuntimeInfo(runtimeResult.value);
      if (toolsResult.status === 'fulfilled') setTools(toolsResult.value);
      if (conversationsResult.status === 'fulfilled') setConversations(conversationsResult.value);
      if (historyResult.status === 'fulfilled') setHistory(historyResult.value);
      if (settingsResult.status === 'fulfilled') {
        setSettingsState((current) => {
          const next = revisionAtStart === settingsRevision.current
            ? mergeSettings(current, settingsResult.value)
            : current;
          settingsRef.current = next;
          return next;
        });
      }
    } finally {
      setRefreshing(false);
      setLoading(false);
      setSettingsReady(true);
    }
  }, [notify]);

  useEffect(() => {
    void refresh();
    return () => window.clearTimeout(toastTimer.current);
  }, [refresh]);

  useEffect(() => {
    applyTheme(settings);
    if (settingsReady) persistThemeSettings(settings);
  }, [settings, settingsReady]);

  const setSettings = useCallback(
    async (patch: Partial<AppSettings>) => {
      const previous = settingsRef.current;
      const next = mergeSettings(previous, patch);
      settingsRevision.current += 1;
      const revisionAtSave = settingsRevision.current;
      settingsRef.current = next;
      setSettingsState(next);
      try {
        const saved = await bridge.saveSettings(next);
        if (settingsRevision.current === revisionAtSave) {
          const normalized = mergeSettings(next, saved);
          settingsRef.current = normalized;
          setSettingsState(normalized);
        }
      } catch (error) {
        settingsRef.current = previous;
        setSettingsState(previous);
        notify(error instanceof Error ? error.message : '设置保存失败', 'danger');
        throw error;
      }
    },
    [notify],
  );

  const toggleSelected = useCallback((id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const setManySelected = useCallback((ids: string[], selected: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      ids.forEach((id) => {
        if (selected) next.add(id);
        else next.delete(id);
      });
      return next;
    });
  }, []);

  const clearSelected = useCallback(() => setSelectedIds(new Set()), []);

  const selectConversations = useCallback((ids: string[]) => {
    setSelectedIds(new Set(ids));
  }, []);

  const recordMigration = useCallback((record: MigrationRecord) => {
    setHistory((current) => [record, ...current.filter((item) => item.id !== record.id)]);
    setConversations((current) =>
      current.map((conversation) =>
        record.conversationIds.includes(conversation.id)
          ? {
              ...conversation,
              status: 'migrated',
              disabled: true,
              disabledReason: '已是最新',
            }
          : conversation,
      ),
    );
    setSelectedIds((current) => {
      const next = new Set(current);
      record.conversationIds.forEach((id) => next.delete(id));
      return next;
    });
  }, []);

  const replaceHistoryRecord = useCallback((record: MigrationRecord) => {
    setHistory((current) => current.map((item) => (item.id === record.id ? record : item)));
  }, []);

  const styledTools = useMemo(() => withToolStyles(tools, settings.toolStyles), [tools, settings.toolStyles]);
  const usingMock = runtimeInfo?.mode === 'preview' || isMockMode;

  const actions = useMemo<AppActionsValue>(
    () => ({
      setSettings,
      toggleSelected,
      setManySelected,
      clearSelected,
      selectConversations,
      refresh,
      recordMigration,
      replaceHistoryRecord,
      notify,
      dismissToast,
    }),
    [
      setSettings,
      toggleSelected,
      setManySelected,
      clearSelected,
      selectConversations,
      refresh,
      recordMigration,
      replaceHistoryRecord,
      notify,
      dismissToast,
    ],
  );

  const toolsValue = useMemo<AppToolsValue>(
    () => ({ tools: styledTools, notify }),
    [styledTools, notify],
  );

  const libraryValue = useMemo<AppLibraryValue>(
    () => ({
      tools: styledTools,
      conversations,
      selectedIds,
      toggleSelected,
      setManySelected,
      clearSelected,
      refresh,
      notify,
    }),
    [styledTools, conversations, selectedIds, toggleSelected, setManySelected, clearSelected, refresh, notify],
  );

  const historyValue = useMemo<AppHistoryValue>(
    () => ({ history, tools: styledTools, recordMigration, replaceHistoryRecord, notify }),
    [history, styledTools, recordMigration, replaceHistoryRecord, notify],
  );

  const settingsValue = useMemo<AppSettingsValue>(
    () => ({ settings, setSettings, tools: styledTools, refresh, refreshing, usingMock, notify }),
    [settings, setSettings, styledTools, refresh, refreshing, usingMock, notify],
  );

  const runtimeValue = useMemo<AppRuntimeValue>(
    () => ({ loading, refreshing, runtimeInfo, usingMock }),
    [loading, refreshing, runtimeInfo, usingMock],
  );

  const toastValue = useMemo<AppToastValue>(
    () => ({ toast, dismissToast }),
    [toast, dismissToast],
  );

  const value = useMemo<AppContextValue>(
    () => ({
      tools: styledTools,
      conversations,
      history,
      settings,
      selectedIds,
      loading,
      refreshing,
      runtimeInfo,
      usingMock,
      toast,
      ...actions,
    }),
    [styledTools, conversations, history, settings, selectedIds, loading, refreshing, runtimeInfo, usingMock, toast, actions],
  );

  return (
    <AppContext.Provider value={value}>
      <AppActionsContext.Provider value={actions}>
        <AppToolsContext.Provider value={toolsValue}>
          <AppLibraryContext.Provider value={libraryValue}>
            <AppHistoryContext.Provider value={historyValue}>
              <AppSettingsContext.Provider value={settingsValue}>
                <AppRuntimeContext.Provider value={runtimeValue}>
                  <AppToastContext.Provider value={toastValue}>
                    {children}
                  </AppToastContext.Provider>
                </AppRuntimeContext.Provider>
              </AppSettingsContext.Provider>
            </AppHistoryContext.Provider>
          </AppLibraryContext.Provider>
        </AppToolsContext.Provider>
      </AppActionsContext.Provider>
    </AppContext.Provider>
  );
}

function useRequiredContext<T>(context: Context<T | null>, hookName: string): T {
  const value = useContext(context);
  if (!value) throw new Error(`${hookName} must be used within AppProvider`);
  return value;
}

export function useApp() {
  return useRequiredContext(AppContext, 'useApp');
}

export function useAppActions() {
  return useRequiredContext(AppActionsContext, 'useAppActions');
}

export function useAppTools() {
  return useRequiredContext(AppToolsContext, 'useAppTools');
}

export function useAppLibrary() {
  return useRequiredContext(AppLibraryContext, 'useAppLibrary');
}

export function useAppHistory() {
  return useRequiredContext(AppHistoryContext, 'useAppHistory');
}

export function useAppSettings() {
  return useRequiredContext(AppSettingsContext, 'useAppSettings');
}

export function useAppRuntime() {
  return useRequiredContext(AppRuntimeContext, 'useAppRuntime');
}

export function useAppToast() {
  return useRequiredContext(AppToastContext, 'useAppToast');
}
