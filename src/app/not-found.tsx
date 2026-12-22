import type { Metadata } from 'next';
import NotFoundView from '@/components/NotFoundView';
import { SITE_NAME } from '@/lib/site';

export const metadata: Metadata = { title: { absolute: `找不到這個頁面 | ${SITE_NAME}` } };

/** 404 page (audit 2026-12-22, B4): it used to be Next's English default. */
export default function NotFound() {
  return <NotFoundView />;
}
