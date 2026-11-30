import { NextResponse } from 'next/server';
import { adminStatus } from '@/lib/adminGate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' } as const;

/**
 * Sign-in status for the admin UI.
 *
 * Cheap and non-secret: whether Cloudflare Access is configured and whether
 * this request carries a valid Access user token. Never returns the token.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return NextResponse.json(await adminStatus(request), { headers: NO_STORE });
}
