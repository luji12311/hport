export const DEFAULT_ACCENT_COLOR = '#0e6f7c';
const LEGACY_DEFAULT_ACCENT_COLOR = '#3ec6f0';

export function normalizeHexColor(value: string | undefined, fallback = DEFAULT_ACCENT_COLOR): string {
  const match = /^#?([0-9a-f]{6})$/i.exec(value?.trim() ?? '');
  if (!match) return fallback;
  const normalized = `#${match[1].toLowerCase()}`;
  return normalized === LEGACY_DEFAULT_ACCENT_COLOR ? DEFAULT_ACCENT_COLOR : normalized;
}

function rgb(hex: string): [number, number, number] {
  const normalized = normalizeHexColor(hex);
  return [
    Number.parseInt(normalized.slice(1, 3), 16),
    Number.parseInt(normalized.slice(3, 5), 16),
    Number.parseInt(normalized.slice(5, 7), 16),
  ];
}

function toHex(value: number): string {
  return Math.round(Math.max(0, Math.min(255, value))).toString(16).padStart(2, '0');
}

export function mixHexColor(hex: string, target: string, amount: number): string {
  const from = rgb(hex);
  const to = rgb(target);
  const ratio = Math.max(0, Math.min(1, amount));
  return `#${from.map((channel, index) => toHex(channel + (to[index] - channel) * ratio)).join('')}`;
}

export function applyAccentColor(value: string | undefined): string {
  const hex = normalizeHexColor(value);
  const [red, green, blue] = rgb(hex);
  const luminance = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
  const root = document.documentElement;
  if (hex === DEFAULT_ACCENT_COLOR) {
    [
      '--accent',
      '--accent-hover',
      '--accent-active',
      '--accent-soft',
      '--accent-foreground',
      '--focus-ring',
      '--text-link',
    ].forEach((property) => root.style.removeProperty(property));
    return hex;
  }
  root.style.setProperty('--accent', hex);
  root.style.setProperty('--accent-hover', mixHexColor(hex, '#ffffff', 0.18));
  root.style.setProperty('--accent-active', mixHexColor(hex, '#000000', 0.16));
  root.style.setProperty('--accent-soft', `rgba(${red}, ${green}, ${blue}, 0.14)`);
  root.style.setProperty('--accent-foreground', luminance > 0.58 ? '#08111a' : '#ffffff');
  root.style.setProperty('--focus-ring', hex);
  root.style.setProperty('--text-link', hex);
  return hex;
}
