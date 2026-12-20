'use client';

import React from 'react';
import { SITE_NAME, SITE_SUBTITLE } from '@/lib/siteName';
import { RELATED_SITES } from '@/lib/relatedSites';

interface SiteColophonProps {
  /** Internal links (首頁, 本課分類, …), shown under the related sites. */
  links?: React.ReactNode;
  /** Element to focus after 回到頂端 (e.g. the course title). */
  topFocusId?: string;
  /** Fine print at the very bottom. */
  children?: React.ReactNode;
}

/** Scrolls the page (and the main pane, which scrolls on its own) to the top. */
export function scrollPageToTop(focusId?: string) {
  const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const behavior: ScrollBehavior = smooth ? 'smooth' : 'auto';
  window.scrollTo({ top: 0, behavior });
  document.querySelector('.main-content-wrapper')?.scrollTo({ top: 0, behavior });
  if (focusId) {
    // Keyboard and screen-reader users land at the top too.
    window.setTimeout(() => document.getElementById(focusId)?.focus({ preventScroll: true }), smooth ? 400 : 0);
  }
}

/**
 * The site's closing block, shared by the course page and the home page.
 * v3.1.0 compact layout: one row with the seal, the site name and 回到頂端,
 * then the three sister sites, then the fine print. Kept on every page so a
 * reader who reaches the end still has somewhere to go.
 */
export default function SiteColophon({ links, topFocusId, children }: SiteColophonProps) {
  return (
    <div className="site-colophon">
      <div className="sc-head">
        <span className="cf-seal" aria-hidden="true">玅</span>
        <div className="sc-brand">
          <span className="sc-brand-name">{SITE_NAME}</span>
          <span className="sc-brand-sub">{SITE_SUBTITLE}</span>
        </div>
        <button type="button" className="sc-top" onClick={() => scrollPageToTop(topFocusId)}>
          <span aria-hidden="true">↑</span> 回到頂端
        </button>
      </div>
      <nav className="sc-sites" aria-label="相關網站">
        <ul>
          {RELATED_SITES.map((site) => (
            <li key={site.url}>
              <a href={site.url} target="_blank" rel="noopener noreferrer">
                <span className="sc-site-name">
                  {site.name}
                  <span className="sc-site-arrow" aria-hidden="true">↗</span>
                </span>
                <span className="sc-site-host">{site.host}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
      {links && (
        <nav className="sc-links" aria-label="本站">
          {links}
        </nav>
      )}
      {children}
    </div>
  );
}
