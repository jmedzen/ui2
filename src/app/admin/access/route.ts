import { NextResponse } from 'next/server';

import { accessIdentityFor } from '@/lib/accessAuth';
import { isWorkers } from '@/lib/platform';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' } as const;

function plain(status: number, text: string): NextResponse {
  return new NextResponse(text, {
    status,
    headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

/**
 * Admin sign-in entry for the Workers build.
 *
 * The Cloudflare Access application protects this path, so by the time a
 * request reaches the Worker, Access has signed the user in and set the
 * CF_Authorization cookie for the host. The Worker verifies the token like
 * any admin request, then sends the browser back to the home page with the
 * settings panel open. Reaching it without a valid token means the Access
 * application does not cover this path (or is not set up), which is reported
 * rather than silently redirected.
 */
export async function GET(request: Request): Promise<NextResponse> {
  if (!isWorkers()) return plain(404, 'Not found');

  const access = await accessIdentityFor(request);
  if (access.status === 'ok' && !access.service) {
    return NextResponse.redirect(new URL('/#admin', request.url), { status: 303, headers: NO_STORE });
  }
  if (access.status === 'unconfigured') {
    return plain(503, '此部署尚未設定 Cloudflare Access（ACCESS_TEAM_DOMAIN、ACCESS_AUD）。');
  }
  return plain(
    401,
    '沒有有效的 Cloudflare Access 登入。請確認 Access 應用程式有保護 /admin/ 路徑，並使用允許名單中的 Email 登入。'
  );
}
