/**
 * Security headers for HTML documents, in one place for the three things that
 * send them: Next's proxy (src/proxy.ts), the Worker's page-shell fast path
 * (workersFastPath.ts) and the static `_headers` file written after the
 * Cloudflare build (scripts/cf-static-shell.ts).
 */

export interface DocumentHeaderOptions {
  /** `next dev`: allows eval and websockets, no HTTPS upgrade, no HSTS. */
  development?: boolean;
  /** A deliberately plain-HTTP LAN deployment (ADMIN_ALLOW_INSECURE_HTTP=1). */
  allowInsecureHttp?: boolean;
}

function contentSecurityPolicy({ development = false, allowInsecureHttp = false }: DocumentHeaderOptions): string {
  // Next's App Router ships inline bootstrap scripts and React uses inline
  // style attributes in several components. A nonce-based policy would require
  // threading a nonce through the whole app; these origins and the remaining
  // directives still block external script injection, plugins, framing and
  // form exfiltration. The dev-only eval/ws allowances are absent in builds.
  // Cloudflare Web Analytics (cookie-free, anonymous) injects its beacon from
  // static.cloudflareinsights.com and reports to cloudflareinsights.com when
  // it is switched on in the dashboard; without these the CSP would block it.
  const scriptSrc = [
    "'self'",
    "'unsafe-inline'",
    'https://static.cloudflareinsights.com',
    ...(development ? ["'unsafe-eval'", 'blob:'] : [])
  ];
  const connectSrc = [
    "'self'",
    'https://www.fayun.org',
    'https://fayun.org',
    'https://cloudflareinsights.com',
    ...(development ? ['ws:', 'wss:'] : [])
  ];

  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob: https://www.fayun.org https://fayun.org",
    `connect-src ${connectSrc.join(' ')}`,
    "worker-src 'self' blob:",
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Upgrading subresources on a deliberately plain-HTTP LAN deployment would
    // request HTTPS on a port that does not speak TLS and break every asset.
    ...(development || allowInsecureHttp ? [] : ['upgrade-insecure-requests'])
  ].join('; ');
}

/** Header name/value pairs for a page response. */
export function documentHeaders(options: DocumentHeaderOptions = {}): [string, string][] {
  const headers: [string, string][] = [
    ['Content-Security-Policy', contentSecurityPolicy(options)],
    ['X-Frame-Options', 'DENY'],
    ['X-Content-Type-Options', 'nosniff'],
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
    ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'],
    ['Cross-Origin-Opener-Policy', 'same-origin']
  ];
  // Audit S8: browsers that have seen the site once never try plain HTTP
  // again. Not on development or a deliberately plain-HTTP LAN deployment, and
  // without includeSubDomains, which would bind every other mahabodhi.co host.
  if (!options.development && !options.allowInsecureHttp) {
    headers.push(['Strict-Transport-Security', 'max-age=31536000']);
  }
  return headers;
}
