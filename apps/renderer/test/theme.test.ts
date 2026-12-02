import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings, mockApi } from '../src/data/mock';
import {
  applyTheme,
  mergeSettings,
  readInitialSettings,
  THEME_BACKGROUND_COLORS,
} from '../src/lib/theme';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mockStorage(values: Record<string, string> = {}) {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values[key] ?? null,
    setItem: vi.fn(),
  });
}

function mockDocument() {
  const setProperty = vi.fn();
  const root = {
    dataset: {} as Record<string, string>,
    style: {
      colorScheme: '',
      backgroundColor: '',
      setProperty,
      removeProperty: vi.fn(),
    },
  };
  vi.stubGlobal('document', { documentElement: root });
  return { root, setProperty };
}

function runBootstrapScript(values: Record<string, string>) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  expect(script).toBeTruthy();
  const { root, setProperty } = mockDocument();
  runInNewContext(script!, {
    document: { documentElement: root },
    localStorage: { getItem: (key: string) => values[key] ?? null },
  });
  return { root, setProperty };
}

describe('renderer theme bootstrap', () => {
  it('applies saved light theme and accent before React mounts', () => {
    const { root, setProperty } = runBootstrapScript({
      'harnessbridge-theme': 'light',
      'harnessbridge-accent': '#4c8dff',
    });

    expect(root.dataset.theme).toBe('light');
    expect(root.style.colorScheme).toBe('light');
    expect(root.style.backgroundColor).toBe(THEME_BACKGROUND_COLORS.light);
    expect(setProperty).toHaveBeenCalledWith('--accent', '#4c8dff');
    expect(setProperty).toHaveBeenCalledWith('--accent-soft', 'rgba(76, 141, 255, 0.14)');
    expect(setProperty).toHaveBeenCalledWith('--focus-ring', '#4c8dff');
  });

  it('falls back to dark and the default accent for missing or invalid values', () => {
    const { root, setProperty } = runBootstrapScript({
      'harnessbridge-theme': 'sepia',
      'harnessbridge-accent': 'invalid',
    });

    expect(root.dataset.theme).toBe('dark');
    expect(root.style.backgroundColor).toBe(THEME_BACKGROUND_COLORS.dark);
    expect(setProperty).not.toHaveBeenCalledWith('--accent', '#0e6f7c');
  });
});

describe('renderer theme settings', () => {
  it('merges partial settings and normalizes legacy theme fields', () => {
    expect(mergeSettings(defaultSettings, { mode: 'pro' })).toMatchObject({
      theme: 'dark',
      accentColor: '#0e6f7c',
      mode: 'pro',
    });
    expect(mergeSettings(defaultSettings, { theme: 'light', accentColor: '#AABBCC' })).toMatchObject({
      theme: 'light',
      accentColor: '#aabbcc',
    });
  });

  it('uses the separate bootstrap keys before serialized settings', () => {
    mockStorage({
      'harnessbridge-settings': JSON.stringify({ theme: 'dark', accentColor: '#111111', mode: 'pro' }),
      'harnessbridge-theme': 'light',
      'harnessbridge-accent': '#4c8dff',
    });

    expect(readInitialSettings(defaultSettings)).toMatchObject({
      theme: 'light',
      accentColor: '#4c8dff',
      mode: 'pro',
    });
  });

  it('fills missing fields in old serialized settings', () => {
    mockStorage({
      'harnessbridge-settings': JSON.stringify({ mode: 'pro' }),
    });

    expect(readInitialSettings(defaultSettings)).toMatchObject({
      theme: 'dark',
      accentColor: '#0e6f7c',
      mode: 'pro',
    });
  });

  it('keeps bootstrap theme keys when mock settings are refreshed', async () => {
    mockStorage({
      'harnessbridge-theme': 'light',
      'harnessbridge-accent': '#4c8dff',
    });

    await expect(mockApi.getSettings()).resolves.toMatchObject({
      theme: 'light',
      accentColor: '#4c8dff',
    });
  });

  it('applies theme, motion, canvas color, and accent variables together', () => {
    const { root, setProperty } = mockDocument();

    applyTheme({ theme: 'light', accentColor: '#4c8dff', reduceMotion: true });

    expect(root.dataset).toEqual({ theme: 'light', motion: 'reduced' });
    expect(root.style.colorScheme).toBe('light');
    expect(root.style.backgroundColor).toBe(THEME_BACKGROUND_COLORS.light);
    expect(setProperty).toHaveBeenCalledWith('--accent', '#4c8dff');
  });
});
