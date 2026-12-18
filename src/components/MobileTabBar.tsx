'use client';

import React, { useEffect, useState } from 'react';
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

  const collapsed = useCollapseOnScroll(isDrawerOpen);

  return (
    <nav className={`mobile-tab-bar ${collapsed ? 'collapsed' : ''}`} aria-label="主要導覽">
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

/**
 * v3.0.7: while the reader scrolls down a page, the tab bar slides away and
 * the mini player drops into its place, giving the content back about 56 pt;
 * any upward scroll, the top of the page or the end of the page brings it
 * back (the same rule Safari uses for its own toolbar). The class also goes
 * on <html> so the mini player's CSS can follow. Only phone CSS reacts to it.
 */
function useCollapseOnScroll(disabled: boolean): boolean {
  const [collapsed, setCollapsed] = useState(false);

  const shown = collapsed && !disabled;

  useEffect(() => {
    if (disabled) return;
    let lastY = window.scrollY;
    let travel = 0;
    let frame = 0;
    const update = () => {
      frame = 0;
      const y = window.scrollY;
      const dy = y - lastY;
      lastY = y;
      // Opposite direction: start counting again.
      travel = Math.sign(dy) === Math.sign(travel) ? travel + dy : dy;
      const nearTop = y < 80;
      const nearEnd = y + window.innerHeight >= document.documentElement.scrollHeight - 40;
      if (nearTop || nearEnd || travel < -12) setCollapsed(false);
      else if (travel > 24) setCollapsed(true);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [disabled]);

  useEffect(() => {
    document.documentElement.classList.toggle('tabbar-collapsed', shown);
    return () => document.documentElement.classList.remove('tabbar-collapsed');
  }, [shown]);

  return shown;
}
