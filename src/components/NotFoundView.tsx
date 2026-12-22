'use client';

import { useSyncExternalStore } from 'react';
import {
  parseDarkPick,
  parseLightPick,
  parseThemePreference,
  resolveTheme,
  systemPrefersDark
} from '@/lib/themePreference';
import type { ThemeType } from '@/types/course';

/** The reader's palette, from the same keys the home page writes. */
function storedTheme(): ThemeType {
  let read = (key: string): string | null => localStorage.getItem(key);
  try {
    read('fayun_theme');
  } catch {
    read = () => null;
  }
  return resolveTheme(
    parseThemePreference(read('fayun_theme')),
    systemPrefersDark(),
    parseLightPick(read('fayun_theme_light')),
    parseDarkPick(read('fayun_theme_dark'))
  );
}

const subscribe = () => () => {};
const serverTheme = (): ThemeType => 'dark';

/** Body of the 404 page, in the reader's own theme. */
export default function NotFoundView() {
  const theme = useSyncExternalStore(subscribe, storedTheme, serverTheme);
  return (
    <div className={`app-root ${theme}`}>
      <main className="not-found-page">
        <span className="logo-seal" aria-hidden="true">玅</span>
        <h1 className="dir-title">找不到這個頁面</h1>
        <p className="dir-summary">網址可能打錯了，或這個頁面已經移除。</p>
        {/* A full load on purpose: the catalog page starts fresh. */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a className="home-action-btn primary" href="/">回到玅境法軒首頁</a>
      </main>
    </div>
  );
}
