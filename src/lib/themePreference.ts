import type { ThemeType } from '@/types/course';

/**
 * Theme preferences and their resolution.
 *
 * The stored value and the applied CSS class are deliberately separate types:
 * `system` is a preference, not a theme. Persisting `system` and resolving it at
 * render time (rather than writing `light`/`dark` on mount) is what makes the
 * site follow the OS when a user switches appearance at sunset without
 * reloading the page.
 */

export type ThemePreference = ThemeType | 'system';

export const LIGHT_THEMES: ThemeType[] = ['light', 'celadon', 'moonlight'];
export const DARK_THEMES: ThemeType[] = ['dark', 'sandalwood', 'pine'];

export const THEME_PREFERENCES: ThemePreference[] = ['system', ...LIGHT_THEMES, ...DARK_THEMES];

export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'dark';

/**
 * Themes that existed before the 2026-11 redesign, mapped to their nearest
 * successor so a returning reader keeps a similar look instead of being reset
 * to the default.
 */
const LEGACY_THEMES: Record<string, ThemePreference> = {
  zen: 'light',
  gruvbox: 'sandalwood'
};

/** Parses a stored value, upgrading retired theme names. */
export function parseThemePreference(raw: unknown): ThemePreference {
  if (isThemePreference(raw)) return raw;
  if (typeof raw === 'string' && raw in LEGACY_THEMES) return LEGACY_THEMES[raw];
  return DEFAULT_THEME_PREFERENCE;
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return typeof value === 'string' && (THEME_PREFERENCES as string[]).includes(value);
}

/**
 * Resolves a preference to the concrete theme to apply.
 *
 * `system` maps to `dark`/`light` only — the themed palettes (pine, gruvbox…) are
 * opinionated choices a user makes explicitly, so the OS preference must never
 * silently pick one of them.
 */
export function resolveTheme(
  preference: ThemePreference,
  systemPrefersDark: boolean
): ThemeType {
  if (preference === 'system') return systemPrefersDark ? 'dark' : 'light';
  return preference;
}

/** Reads the OS appearance preference, defaulting to dark when unavailable. */
export function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return true;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return true;
  }
}

export interface ThemeMeta {
  /** Display name in the settings picker. */
  name: string;
  /** Romanised or English subtitle, shown small under the name. */
  latin: string;
  /** One short line on the mood of the theme. */
  desc: string;
}

/** Human-readable labels for the settings panel. */
export const THEME_LABELS: Record<ThemePreference, ThemeMeta> = {
  system: { name: '跟隨系統', latin: 'Auto', desc: '白天宣紙，夜晚玄夜，隨裝置外觀自動切換' },
  light: { name: '宣紙', latin: 'Rice Paper', desc: '暖白紙色、墨字、古銅金' },
  celadon: { name: '青瓷', latin: 'Celadon', desc: '宋瓷灰青、釉綠、清涼明淨' },
  moonlight: { name: '月白', latin: 'Moon White', desc: '淡藍月白、藍染靛青' },
  dark: { name: '玄夜', latin: 'Ink Night', desc: '墨黑、紙色字、燈下柔金' },
  sandalwood: { name: '沉香', latin: 'Agarwood', desc: '深木色、香琥珀、溫暖夜讀' },
  pine: { name: '松煙', latin: 'Pine Soot', desc: '松煙墨綠、淡青瓷、山寺幽靜' }
};
