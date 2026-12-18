'use client';

import { useEffect, useState } from 'react';

/**
 * v3.0.7: true once the page's own heading (#course-title, used by course and
 * directory pages) has scrolled up under the phone's top bar. The top bar then
 * shows that title, as iOS navigation bars do, so a reader deep in an episode
 * list still sees which course this is. `watchKey` changes with the page so
 * the check restarts on navigation.
 */
export function useScrolledPastTitle(watchKey: string | null, barHeight = 56): boolean {
  // Tagged with the page it was measured on, so a new page starts at false.
  const [state, setState] = useState<{ key: string | null; past: boolean }>({ key: null, past: false });

  useEffect(() => {
    if (!watchKey) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      const heading = document.getElementById('course-title');
      const past = Boolean(heading && heading.getBoundingClientRect().bottom < barHeight);
      setState((prev) => (prev.key === watchKey && prev.past === past ? prev : { key: watchKey, past }));
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [watchKey, barHeight]);

  return Boolean(watchKey) && state.key === watchKey && state.past;
}
