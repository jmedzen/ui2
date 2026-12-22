import { NextResponse, type NextRequest } from 'next/server';

import { documentHeaders } from '@/lib/documentHeaders';

/**
 * Security headers for HTML documents.
 *
 * `/api/proxy` is deliberately excluded: PDF responses are embedded in a
 * same-origin iframe, so a blanket `frame-ancestors 'none'` / X-Frame-Options
 * header would stop the built-in PDF viewer from rendering lecture notes.
 * API routes set their own resource-specific headers.
 */

const DEVELOPMENT = process.env.NODE_ENV !== 'production';

function isApiOrInternal(pathname: string): boolean {
  return (
    pathname.startsWith('/api/') ||
    pathname.startsWith('/_next/') ||
    pathname === '/favicon.ico'
  );
}

export function proxy(request: NextRequest): NextResponse {
  if (isApiOrInternal(request.nextUrl.pathname)) {
    return NextResponse.next();
  }

  const response = NextResponse.next();
  const headers = documentHeaders({
    development: DEVELOPMENT,
    allowInsecureHttp: process.env.ADMIN_ALLOW_INSECURE_HTTP === '1'
  });
  for (const [name, value] of headers) response.headers.set(name, value);
  return response;
}

export default proxy;

export const config = {
  matcher: [
    /*
     * Run on page documents only. Excluding /api keeps proxied audio, video and
     * PDF responses free of document-level framing rules. _next assets and the
     * favicon do not need these headers and are skipped to avoid overhead.
     */
    '/((?!api|_next/static|_next/image|favicon.ico).*)'
  ]
};
