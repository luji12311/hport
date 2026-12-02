import type { AppSettings, ThemeName } from '../types';
import { applyAccentColor, DEFAULT_ACCENT_COLOR, normalizeHexColor } from './color';

export const DEFAULT_THEME: ThemeName = 'dark';
export const THEME_STORAGE_KEY = 'harnessbridge-theme';
export const ACCENT_STORAGE_KEY = 'harnessbridge-accent';
export const SETTINGS_STORAGE_KEY = 'harnessbridge-settings';

export const THEME_BACKGROUND_COLORS: Record<ThemeName, string> = {
  dark: '#1c1c1e',
  light: '#f5f5f7',
};

export function normalizeTheme(value: unknown): ThemeName {
  return value === 'light' ? 'light' : DEFAULT_THEME;
}

export function mergeSettings(
  base: AppSettings,
  incoming?: Partial<AppSettings> | null,
): AppSettings {
  const patch = incoming ?? {};
  return {
    ...base,
    ...patch,
    theme: normalizeTheme(patch.theme ?? base.theme),
    accentColor: normalizeHexColor(
      typeof patch.accentColor === 'string' ? patch.accentColor : base.accentColor,
    ),
    reduceMotion:
      typeof patch.reduceMotion === 'boolean' ? patch.reduceMotion : base.reduceMotion,
  };
}

export function readInitialSettings(defaults: AppSettings): AppSettings {
  let stored: Partial<AppSettings> = {};
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        stored = parsed as Partial<AppSettings>;
      }
    }
  } catch {
    // The bootstrap theme keys below still provide a usable first paint.
  }

  let theme: unknown = stored.theme ?? defaults.theme;
  let accentColor: unknown = stored.accentColor ?? defaults.accentColor;
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    const savedAccent = localStorage.getItem(ACCENT_STORAGE_KEY);
    if (savedTheme !== null) theme = savedTheme;
    if (savedAccent !== null) accentColor = savedAccent;
  } catch {
    // Keep the values recovered from the serialized settings object.
  }

  return mergeSettings(defaults, {
    ...stored,
    theme: normalizeTheme(theme),
    accentColor: normalizeHexColor(
      typeof accentColor === 'string' ? accentColor : defaults.accentColor,
    ),
  });
}

export function applyTheme(
  settings: Pick<AppSettings, 'theme' | 'accentColor' | 'reduceMotion'>,
): void {
  const root = document.documentElement;
  const theme = normalizeTheme(settings.theme);
  root.dataset.theme = theme;
  root.dataset.motion = settings.reduceMotion ? 'reduced' : 'full';
  root.style.colorScheme = theme;
  root.style.backgroundColor = THEME_BACKGROUND_COLORS[theme];
  applyAccentColor(settings.accentColor);
}

export function persistThemeSettings(
  settings: Pick<AppSettings, 'theme' | 'accentColor'>,
): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, settings.theme);
    localStorage.setItem(ACCENT_STORAGE_KEY, settings.accentColor);
  } catch {
    // Theme still applies for the current session when storage is unavailable.
  }
}

export { DEFAULT_ACCENT_COLOR };
