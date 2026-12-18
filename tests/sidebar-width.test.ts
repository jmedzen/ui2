import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampSidebarWidth,
  parseSidebarWidth,
  sidebarWidthForKey
} from '@/lib/sidebarWidth';

test('stored sidebar width is validated and clamped', () => {
  assert.strictEqual(parseSidebarWidth(''), DEFAULT_SIDEBAR_WIDTH);
  assert.strictEqual(parseSidebarWidth('abc'), DEFAULT_SIDEBAR_WIDTH);
  assert.strictEqual(parseSidebarWidth('Infinity'), DEFAULT_SIDEBAR_WIDTH);
  assert.strictEqual(parseSidebarWidth('10'), MIN_SIDEBAR_WIDTH);
  assert.strictEqual(parseSidebarWidth('9999'), MAX_SIDEBAR_WIDTH);
  assert.strictEqual(parseSidebarWidth('432.6'), 433);
});

test('the sidebar never exceeds 60% of a narrow window', () => {
  assert.strictEqual(clampSidebarWidth(600, 1000), 600);
  assert.strictEqual(clampSidebarWidth(640, 1000), 600);
  assert.strictEqual(clampSidebarWidth(500, 400), MIN_SIDEBAR_WIDTH);
  assert.strictEqual(clampSidebarWidth(NaN, 1400), DEFAULT_SIDEBAR_WIDTH);
});

test('keyboard steps, Home/End and Enter reset', () => {
  assert.strictEqual(sidebarWidthForKey('ArrowRight', false, 380, 1600), 396);
  assert.strictEqual(sidebarWidthForKey('ArrowLeft', true, 380, 1600), 332);
  assert.strictEqual(sidebarWidthForKey('Home', false, 380, 1600), MIN_SIDEBAR_WIDTH);
  assert.strictEqual(sidebarWidthForKey('End', false, 380, 1600), MAX_SIDEBAR_WIDTH);
  assert.strictEqual(sidebarWidthForKey('End', false, 380, 900), 540);
  assert.strictEqual(sidebarWidthForKey('Enter', false, 500, 1600), DEFAULT_SIDEBAR_WIDTH);
  assert.strictEqual(sidebarWidthForKey('a', false, 380, 1600), null);
});

test('the resize handle is desktop-only and grows on hover', () => {
  const page = fs.readFileSync('src/app/page.tsx', 'utf-8');
  assert.match(page, /!isMobileViewport && !isZenMode && \(\s*<SidebarResizer/);
  const css = fs.readFileSync('src/app/styles/layout.css', 'utf-8');
  // v3.0.7: with no stored width the sidebar follows the window (26%, 260–380 px).
  assert.match(css, /width: min\(var\(--sidebar-width, clamp\(260px, 26vw, 380px\)\), 60vw\)/);
  assert.match(css, /\.sidebar-resizer:hover \.sidebar-resizer-line[\s\S]*?width: 6px/);
  assert.match(css, /\.app-root\.is-mobile-screen \.sidebar-resizer/);
});
