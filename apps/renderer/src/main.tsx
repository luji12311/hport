import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { AppProvider } from './state/AppContext';
import './styles.css';

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Root element not found');

createRoot(rootElement).render(
  <StrictMode>
    <AppProvider>
      <App />
    </AppProvider>
  </StrictMode>,
);

// Start route chunk requests immediately after the first render is scheduled.
void Promise.allSettled([
  import('./pages/LibraryPage'),
  import('./pages/TransferPage'),
  import('./pages/HistoryPage'),
  import('./pages/PluginsPage'),
  import('./pages/SettingsPage'),
]);
