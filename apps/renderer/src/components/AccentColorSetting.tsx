import { ArrowCounterClockwise, Check } from '@phosphor-icons/react';
import { DEFAULT_ACCENT_COLOR } from '../lib/color';
import { Button } from './ui';

export { DEFAULT_ACCENT_COLOR } from '../lib/color';

const ACCENT_COLOR_OPTIONS = [
  { label: '青', value: DEFAULT_ACCENT_COLOR },
  { label: '蓝', value: '#4f97c7' },
  { label: '灰蓝', value: '#8fa6c8' },
  { label: '绿', value: '#7ee7a8' },
  { label: '橙', value: '#ff8f6b' },
] as const;

const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

interface AccentColorSettingProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export default function AccentColorSetting({
  value,
  onChange,
  disabled = false,
}: AccentColorSettingProps) {
  const normalizedValue = HEX_COLOR_PATTERN.test(value) ? value.toLowerCase() : DEFAULT_ACCENT_COLOR;

  return (
    <div style={{ display: 'grid', gap: 12, width: '100%', maxWidth: 360 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
        }}
      >
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <span style={{ color: 'var(--app-muted)', fontSize: 'var(--text-caption)', fontWeight: 600 }}>
            主题色
          </span>
          <input
            type="color"
            value={normalizedValue}
            onChange={(event) => onChange(event.target.value)}
            disabled={disabled}
            aria-label="自定义主题色"
            style={{
              width: 44,
              height: 34,
              flexShrink: 0,
              padding: 3,
              border: '1px solid var(--input-border)',
              borderRadius: 'var(--radius-md)',
              background: 'var(--input-bg)',
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled ? 0.5 : 1,
            }}
          />
          <code
            style={{
              minWidth: 62,
              color: 'var(--app-text)',
              fontFamily: 'var(--font-mono)',
              fontSize: 'var(--text-caption)',
            }}
          >
            {normalizedValue.toUpperCase()}
          </code>
        </label>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={() => onChange(DEFAULT_ACCENT_COLOR)}
        >
          <ArrowCounterClockwise aria-hidden="true" />
          恢复默认
        </Button>
      </div>

      <div role="group" aria-label="常用主题色" style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
        {ACCENT_COLOR_OPTIONS.map((option) => {
          const selected = option.value === normalizedValue;

          return (
            <button
              key={option.value}
              type="button"
              aria-label={`选择${option.label}色 ${option.value}`}
              aria-pressed={selected}
              title={option.label}
              disabled={disabled}
              onClick={() => onChange(option.value)}
              style={{
                width: 36,
                height: 36,
                display: 'grid',
                placeItems: 'center',
                padding: 0,
                border: '1px solid color-mix(in srgb, var(--app-text) 14%, transparent)',
                borderRadius: '50%',
                background: option.value,
                color: '#102033',
                outline: selected ? '2px solid var(--app-text)' : 'none',
                outlineOffset: 2,
                transition: 'transform var(--motion-fast), outline-color var(--motion-fast)',
              }}
            >
              {selected && <Check size={16} weight="bold" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
