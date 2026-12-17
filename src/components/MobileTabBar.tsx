'use client';

import React from 'react';
import Icon from './Icon';

interface MobileTabBarProps {
  /** Which tab reflects where the reader is. */
  current: 'home' | 'drawer' | 'search' | 'settings' | null;
  onHome: () => void;
  onDrawer: () => void;
  onSearch: () => void;
  onSettings: () => void;
  isDrawerOpen: boolean;
}

/**
 * Phones: the site's top-level places in a bar at the bottom, where a thumb
 * reaches (designing-for-ios.md › "it tends to be easier … to reach a control
 * when it's located in the middle or bottom area of the display";
 * sidebars.md › "Consider using a tab bar first"). The top bar's 目錄 and 設定
 * were in the corners one-handed use reaches last. Hidden by CSS on wide
 * windows and on short (landscape) ones, where the top bar keeps both.
 */
export default function MobileTabBar({
  current,
  onHome,
  onDrawer,
  onSearch,
  onSettings,
  isDrawerOpen
}: MobileTabBarProps) {
  const item = (
    key: string,
    icon: string,
    label: string,
    onClick: () => void,
    active: boolean,
    extra: Record<string, unknown> = {}
  ) => (
    <button
      key={key}
      type="button"
      className={`mobile-tab ${active ? 'active' : ''}`}
      onClick={onClick}
      aria-current={active && key === 'home' ? 'page' : undefined}
      {...extra}
    >
      <Icon name={icon} size={1.35} />
      <span className="mobile-tab-label">{label}</span>
    </button>
  );

  return (
    <nav className="mobile-tab-bar" aria-label="主要導覽">
      {item('home', 'home', '首頁', onHome, current === 'home')}
      {item('drawer', 'menu', '目錄', onDrawer, current === 'drawer', {
        'aria-expanded': isDrawerOpen,
        'aria-controls': 'course-drawer'
      })}
      {item('search', 'search', '搜尋', onSearch, current === 'search')}
      {item('settings', 'settings', '設定', onSettings, current === 'settings')}
    </nav>
  );
}
