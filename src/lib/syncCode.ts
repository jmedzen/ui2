/**
 * Sync codes (shared by the browser and the /api/sync route).
 *
 * 16 characters from a 31-letter alphabet without look-alikes (no 0/O, 1/I/L),
 * grouped by four: about 79 random bits, far beyond guessing.
 */
export const SYNC_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const GROUP = `[${SYNC_ALPHABET}]{4}`;
export const SYNC_CODE_PATTERN = new RegExp(`^${GROUP}-${GROUP}-${GROUP}-${GROUP}$`);

/** Upper-cases, drops spaces and fixes the dashes of a typed code. */
export function normalizeSyncCode(input: string): string {
  const compact = (input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (compact.length !== 16) return compact;
  return compact.match(/.{4}/g)!.join('-');
}

export function isValidSyncCode(code: string): boolean {
  return SYNC_CODE_PATTERN.test(code);
}

/** A new random code (crypto-strong). */
export function generateSyncCode(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    out += SYNC_ALPHABET[bytes[i] % SYNC_ALPHABET.length];
    if (i % 4 === 3 && i < 15) out += '-';
  }
  return out;
}

/** Hex SHA-256, the row key on the server. */
export async function syncCodeId(code: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`fayun-sync:${code}`));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Largest stored sync payload (JSON text). */
export const MAX_SYNC_BYTES = 768 * 1024;
