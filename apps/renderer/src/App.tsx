import { CheckCircle, Info, WarningCircle, X, XCircle } from '@phosphor-icons/react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
} from 'react';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { IconButton } from './components/ui';
import { MigrationWizard } from './pages/MigrationWizard';
import { cx } from './lib/format';
import { useAppRuntime, useAppToast } from './state/AppContext';
import type { PageId } from './types';

const validPages: PageId[] = ['library', 'migrate', 'transfer', 'history', 'plugins', 'settings'];

const readPage = (): PageId => {
  const value = window.location.hash.replace(/^#\/?/, '').split('?')[0] as PageId;
  return validPages.includes(value) ? value : 'migrate';
};

function lazyWithPreload<P extends object>(loader: () => Promise<ComponentType<P>>) {
  let promise: Promise<{ default: ComponentType<P> }> | undefined;
  let loadedComponent: ComponentType<P> | null = null;
  const preload = () => {
    if (!promise) {
      promise = loader()
        .then((Component) => {
          loadedComponent = Component;
          return { default: Component };
        })
        .catch((error: unknown) => {
          promise = undefined;
          throw error;
        });
    }
    return promise;
  };
  const LazyComponent = lazy(preload);
  // A resolved React.lazy payload can still suspend for one fallback cycle.
  // Render the resolved component directly once background prefetch finishes.
  function PreloadableComponent(props: P) {
    const Component = loadedComponent ?? LazyComponent;
    return <Component {...props} />;
  }
  return { Component: PreloadableComponent, preload };
}

const libraryRoute = lazyWithPreload(async () => (await import('./pages/LibraryPage')).LibraryPage);
const transferRoute = lazyWithPreload(async () => (await import('./pages/TransferPage')).TransferPage);
const historyRoute = lazyWithPreload(async () => (await import('./pages/HistoryPage')).HistoryPage);
const pluginsRoute = lazyWithPreload(async () => (await import('./pages/PluginsPage')).PluginsPage);
const settingsRoute = lazyWithPreload(async () => (await import('./pages/SettingsPage')).SettingsPage);

const routePreloaders: Record<PageId, () => Promise<unknown>> = {
  library: libraryRoute.preload,
  migrate: () => Promise.resolve(MigrationWizard),
  transfer: transferRoute.preload,
  history: historyRoute.preload,
  plugins: pluginsRoute.preload,
  settings: settingsRoute.preload,
};

const LibraryPage = libraryRoute.Component;
const TransferPage = transferRoute.Component;
const HistoryPage = historyRoute.Component;
const PluginsPage = pluginsRoute.Component;
const SettingsPage = settingsRoute.Component;

function scheduleIdle(callback: () => void): number {
  if (typeof window.requestIdleCallback === 'function') {
    return window.requestIdleCallback(() => callback(), { timeout: 900 });
  }
  return window.setTimeout(callback, 120);
}

function cancelScheduledIdle(handle: number): void {
  if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(handle);
  else window.clearTimeout(handle);
}

function focusLibrarySearch(): void {
  let attempts = 0;
  const tryFocus = () => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索我的对话"]');
    if (input) {
      input.focus();
      return;
    }
    attempts += 1;
    if (attempts < 24) window.setTimeout(tryFocus, 25);
  };
  tryFocus();
}

function RouteFallback() {
  return (
    <div className="page-loading-bar" role="status" aria-live="polite">
      <span className="spinner spinner-dark" />
      正在加载页面…
    </div>
  );
}

function Toast() {
  const { toast, dismissToast } = useAppToast();
  if (!toast) return null;
  const Icon = toast.tone === 'success'
    ? CheckCircle
    : toast.tone === 'warning'
      ? WarningCircle
      : toast.tone === 'danger'
        ? XCircle
        : Info;
  return (
    <div className={cx('toast', `toast-${toast.tone}`)} role="status" aria-live="polite" aria-atomic="true">
      <Icon aria-hidden="true" />
      <span>{toast.message}</span>
      <IconButton label="关闭提示" onClick={dismissToast}><X aria-hidden="true" /></IconButton>
    </div>
  );
}

export default function App() {
  const [page, setPage] = useState<PageId>(readPage);
  const { loading } = useAppRuntime();
  const prefetched = useRef(new Set<PageId>());

  const prefetchRoute = useCallback((next: PageId) => {
    if (prefetched.current.has(next)) return;
    prefetched.current.add(next);
    void routePreloaders[next]().catch(() => {
      prefetched.current.delete(next);
    });
  }, []);

  const navigate = useCallback((next: PageId) => {
    prefetchRoute(next);
    const nextHash = `#/${next}`;
    if (window.location.hash !== nextHash) {
      window.history.pushState(null, '', nextHash);
    }
    setPage(next);
  }, [prefetchRoute]);

  useEffect(() => {
    const syncPage = () => {
      const next = readPage();
      prefetchRoute(next);
      setPage(next);
    };
    window.addEventListener('hashchange', syncPage);
    window.addEventListener('popstate', syncPage);
    return () => {
      window.removeEventListener('hashchange', syncPage);
      window.removeEventListener('popstate', syncPage);
    };
  }, [prefetchRoute]);

  useEffect(() => {
    prefetchRoute(page);
    const timers: number[] = [];
    const idleHandle = scheduleIdle(() => {
      validPages.forEach((next, index) => {
        if (prefetched.current.has(next)) return;
        timers.push(window.setTimeout(() => prefetchRoute(next), index * 70));
      });
    });
    return () => {
      cancelScheduledIdle(idleHandle);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [page, prefetchRoute]);

  useEffect(() => {
    document.getElementById('mainContent')?.scrollTo({ top: 0, behavior: 'instant' });
  }, [page]);

  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      console.error('[renderer-error]', event.message, event.error?.stack ?? '');
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      console.error('[renderer-rejection]', event.reason);
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        navigate('library');
        focusLibrarySearch();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate]);

  const renderPage = () => {
    switch (page) {
      case 'library':
        return <LibraryPage onNavigate={navigate} />;
      case 'migrate':
        return <MigrationWizard onNavigate={navigate} />;
      case 'transfer':
        return <TransferPage />;
      case 'history':
        return <HistoryPage onNavigate={navigate} />;
      case 'plugins':
        return <PluginsPage />;
      case 'settings':
        return <SettingsPage />;
    }
  };

  return (
    <div className="app-root">
      <AppShell page={page} onNavigate={navigate}>
        {loading && (
          <div className="page-loading-bar" role="status" aria-live="polite">
            <span className="spinner spinner-dark" />
            正在读取本机对话，页面可以正常切换
          </div>
        )}
        <ErrorBoundary>
          <Suspense fallback={<RouteFallback />}>
            <div className="page-transition" aria-busy={loading}>
              {renderPage()}
            </div>
          </Suspense>
        </ErrorBoundary>
      </AppShell>
      <Toast />
    </div>
  );
}
