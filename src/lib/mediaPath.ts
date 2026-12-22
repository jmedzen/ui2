/**
 * Sanitizes path or URL to prevent double-encoding of /api/proxy
 */
export function cleanMediaPath(pathOrUrl: string): string {
  if (!pathOrUrl) return '';
  let result = pathOrUrl;
  while (result.includes('/api/proxy?path=') || result.includes('/api/proxy?url=')) {
    if (result.includes('/api/proxy?path=')) {
      const raw = result.split('/api/proxy?path=')[1];
      const val = raw.split('&')[0];
      try {
        result = decodeURIComponent(val);
      } catch {
        result = val;
      }
    } else if (result.includes('/api/proxy?url=')) {
      const raw = result.split('/api/proxy?url=')[1];
      const val = raw.split('&')[0];
      try {
        result = decodeURIComponent(val);
      } catch {
        result = val;
      }
    }
  }
  return result;
}
