import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import {
  DARK_THEMES,
  LIGHT_THEMES,
  THEME_LABELS,
  THEME_PREFERENCES,
  DEFAULT_THEME_PREFERENCE,
  parseThemePreference,
  parseLightPick,
  parseDarkPick,
  themeModeOf,
  resolveTheme
} from '../src/lib/themePreference';

/**
 * The theme palette promises WCAG AA (4.5:1) for every text colour and accent
 * on every surface it is drawn on. This test parses themes.css and holds the
 * palette to that promise, so a later colour tweak cannot quietly regress it.
 */

const CSS = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'styles', 'themes.css'), 'utf-8');

function paletteOf(theme: string): Record<string, string> {
  const match = CSS.match(new RegExp(`\\.app-root\\.${theme},[^{]*\\{([^}]*)\\}`));
  assert.ok(match, `themes.css must define .app-root.${theme}`);
  const vars: Record<string, string> = {};
  for (const [, name, value] of match[1].matchAll(/--([a-z-]+):\s*([^;]+);/g)) vars[name] = value.trim();
  return vars;
}

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

const THEMES = [...LIGHT_THEMES, ...DARK_THEMES];
const SURFACES = ['bg-main', 'bg-sidebar', 'bg-card', 'bg-hover'];
const INKS = ['text-primary', 'text-secondary', 'text-muted', 'gold-accent', 'jade-accent', 'purple-accent', 'danger'];
const REQUIRED = [...SURFACES, 'bg-active', 'border-color', ...INKS, 'gold-glow', 'purple-glow', 'on-gold', 'on-jade', 'on-purple', 'shadow-color', 'shadow-strong', 'scrim'];

test('there are exactly three light and three dark themes', () => {
  assert.strictEqual(LIGHT_THEMES.length, 3);
  assert.strictEqual(DARK_THEMES.length, 3);
  assert.deepStrictEqual(THEME_PREFERENCES, ['system', ...THEMES]);
  for (const theme of THEMES) assert.ok(THEME_LABELS[theme]?.name, `${theme} needs a label`);
});

for (const theme of THEMES) {
  test(`${theme}: every palette variable is defined`, () => {
    const p = paletteOf(theme);
    for (const name of REQUIRED) assert.ok(p[name], `${theme} is missing --${name}`);
    const scheme = LIGHT_THEMES.includes(theme) ? 'light' : 'dark';
    assert.strictEqual(p['color-scheme'], undefined); // not a custom property
    assert.match(CSS, new RegExp(`\\.app-root\\.${theme},[^{]*\\{\\s*color-scheme: ${scheme};`));
  });

  test(`${theme}: text and accents clear WCAG AA on every surface`, () => {
    const p = paletteOf(theme);
    for (const ink of INKS) {
      for (const surface of SURFACES) {
        const ratio = contrast(p[ink], p[surface]);
        assert.ok(ratio >= 4.5, `${theme}: --${ink} on --${surface} is ${ratio.toFixed(2)}:1`);
      }
    }
    const onActive = contrast(p['text-primary'], p['bg-active']);
    assert.ok(onActive >= 4.5, `${theme}: text on --bg-active is ${onActive.toFixed(2)}:1`);
  });

  test(`${theme}: ink on solid accent fills clears WCAG AA`, () => {
    const p = paletteOf(theme);
    for (const [ink, fill] of [['on-gold', 'gold-accent'], ['on-jade', 'jade-accent'], ['on-purple', 'purple-accent']]) {
      const ratio = contrast(p[ink], p[fill]);
      assert.ok(ratio >= 4.5, `${theme}: --${ink} on --${fill} is ${ratio.toFixed(2)}:1`);
    }
  });
}

test('follow-system resolves to the rice-paper and ink-night pair', () => {
  assert.strictEqual(resolveTheme('system', false), 'light');
  assert.strictEqual(resolveTheme('system', true), 'dark');
  assert.strictEqual(resolveTheme('celadon', true), 'celadon');
});

test('retired theme names are upgraded, unknown values fall back', () => {
  assert.strictEqual(parseThemePreference('zen'), 'light');
  assert.strictEqual(parseThemePreference('gruvbox'), 'sandalwood');
  assert.strictEqual(parseThemePreference('pine'), 'pine');
  assert.strictEqual(parseThemePreference('moonlight'), 'moonlight');
  assert.strictEqual(parseThemePreference('nonsense'), 'system');
  assert.strictEqual(parseThemePreference(null), 'system');
});

test('the default follows the device; each appearance has its own palette', () => {
  assert.strictEqual(DEFAULT_THEME_PREFERENCE, 'system');
  assert.strictEqual(resolveTheme('system', false, 'celadon', 'pine'), 'celadon');
  assert.strictEqual(resolveTheme('system', true, 'celadon', 'pine'), 'pine');
  // A held palette ignores the device.
  assert.strictEqual(resolveTheme('sandalwood', false, 'celadon', 'pine'), 'sandalwood');
  assert.strictEqual(parseLightPick('pine'), 'light', 'a dark palette is never the light pick');
  assert.strictEqual(parseDarkPick('moonlight'), 'dark', 'a light palette is never the dark pick');
  assert.strictEqual(themeModeOf('system'), 'system');
  assert.strictEqual(themeModeOf('celadon'), 'light');
  assert.strictEqual(themeModeOf('pine'), 'dark');
});
