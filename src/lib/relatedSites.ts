/**
 * Sister sites listed in the course and home page footers.
 * Opened in a new tab; the list is static, so it costs nothing to show.
 */
export interface RelatedSite {
  name: string;
  /** Shown under the name, without the scheme. */
  host: string;
  url: string;
}

export const RELATED_SITES: readonly RelatedSite[] = [
  { name: '大覺精舍', host: 'www.mahabodhi.co', url: 'https://www.mahabodhi.co' },
  { name: '大覺藏集', host: 'mbt.mahabodhi.co', url: 'https://mbt.mahabodhi.co' },
  { name: '行動聽課', host: 'miuking.mahabodhi.co', url: 'https://miuking.mahabodhi.co' }
];
