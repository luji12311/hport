import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings } from '../src/main/mock-data';
import { normalizePersistedSettings } from '../src/main/settings';
import { applyNativeTheme, getWindowBackgroundColor } from '../src/main/theme';

const electron = vi.hoisted(() => ({
  themeSource: 'system' as 'system' | 'dark' | 'light',
  shouldUseDarkColors: true,
  windows: [] as Array<{ setBackgroundColor: ReturnType<typeof vi.fn> }>,
}));

vi.mock('electron', () => ({
  nativeTheme: {
    get themeSource() {
      return electron.themeSource;
    },
    set themeSource(value: 'system' | 'dark' | 'light') {
      electron.themeSource = value;
    },
    get shouldUseDarkColors() {
      return electron.shouldUseDarkColors;
    },
  },
  BrowserWindow: {
    getAllWindows: () => electron.windows,
  },
}));

beforeEach(() => {
  electron.themeSource = 'system';
  electron.shouldUseDarkColors = true;
  electron.windows = [];
});

describe('desktop theme synchronization', () => {
  it('fills missing legacy fields with dark and the default accent', () => {
    expect(normalizePersistedSettings({ mode: 'pro' })).toMatchObject({
      theme: 'dark',
      accentColor: '#3ec6f0',
      mode: 'pro',
      autoScan: defaultSettings.autoScan,
    });
  });

  it('normalizes invalid legacy theme fields', () => {
    expect(normalizePersistedSettings({ theme: 'sepia', accentColor: 'bad' })).toMatchObject({
      theme: 'dark',
      accentColor: '#3ec6f0',
    });
  });

  it('sets nativeTheme and every open window to the saved theme', () => {
    const first = { setBackgroundColor: vi.fn() };
    const second = { setBackgroundColor: vi.fn() };
    electron.windows = [first, second];

    applyNativeTheme('light');

    expect(electron.themeSource).toBe('light');
    expect(first.setBackgroundColor).toHaveBeenCalledWith('#f4f4f6');
    expect(second.setBackgroundColor).toHaveBeenCalledWith('#f4f4f6');
  });

  it('chooses the window background from nativeTheme state', () => {
    electron.shouldUseDarkColors = false;
    expect(getWindowBackgroundColor()).toBe('#f4f4f6');
    electron.shouldUseDarkColors = true;
    expect(getWindowBackgroundColor()).toBe('#0b0c10');
  });
});
