import { BrowserWindow, nativeTheme } from "electron";
import type { ThemeName } from "../shared/types";

export const WINDOW_BACKGROUND_COLORS: Record<ThemeName, string> = {
  dark: "#0b0c10",
  light: "#f4f4f6",
};

export function applyNativeTheme(theme: ThemeName): void {
  nativeTheme.themeSource = theme;
  const backgroundColor = WINDOW_BACKGROUND_COLORS[theme];
  for (const window of BrowserWindow.getAllWindows()) {
    window.setBackgroundColor(backgroundColor);
  }
}

export function getWindowBackgroundColor(): string {
  return WINDOW_BACKGROUND_COLORS[nativeTheme.shouldUseDarkColors ? "dark" : "light"];
}
