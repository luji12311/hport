import type { AppSettings } from "../shared/types";
import { defaultSettings } from "./mock-data";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function normalizePersistedSettings(value: unknown): AppSettings {
  const incoming = isRecord(value) ? value : {};
  const theme = incoming.theme === "light" ? "light" : "dark";
  const accentColor =
    typeof incoming.accentColor === "string" && /^#[0-9a-f]{6}$/i.test(incoming.accentColor)
      ? incoming.accentColor.toLowerCase()
      : defaultSettings.accentColor;

  return {
    ...defaultSettings,
    ...incoming,
    theme,
    accentColor,
  } as AppSettings;
}
