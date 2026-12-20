/**
 * How an episode's file name is shown to readers.
 *
 * Episode lists come straight from fayun.org's directory listings, so a name
 * is a file name: 「尊者難陀為五百比丘尼說法2002-1.m4a」. The extension says
 * nothing to a listener and made each row wrap to three or four lines on a
 * phone, so it is dropped (the download keeps the real file name).
 */
const MEDIA_EXT = /\.(m4a|mp3|mp4|m4v|aac|wav|wma|ogg|oga|opus|flac|webm|mov|pdf|docx?)$/i;

/** A catalogue code in front of a video name: 「U21.」「A3-」「V012_」. */
const LEADING_CODE = /^[A-Za-z]{1,3}\d{1,4}[.\-_、\s]+/;
/** Separators between a title part and the rest of a name. */
const SEPARATORS = /^[\s.\-_．・·、:：|｜]+/;

/** The pieces of a course title, longest first: 「雜阿含經．尊者難陀為五百比丘尼說法」 → two parts. */
function titleParts(courseTitle: string): string[] {
  const whole = courseTitle.trim();
  const parts = whole
    .split(/[\s．・·.、:：|｜()（）《》〈〉「」-]+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2);
  return [...new Set([whole, ...parts])].filter(Boolean).sort((a, b) => b.length - a.length);
}

/**
 * The episode's file name without its extension, and, when the course title
 * is given, without the course name the file repeats in front
 * (「尊者難陀為五百比丘尼說法2002-1.m4a」 in that course → 「2002-1」).
 * Each list row and the mini player then show only what tells episodes apart.
 * A name that would become empty keeps its full form.
 */
export function cleanEpisodeName(name: string, courseTitle?: string): string {
  const base = name.split('/').pop() ?? name;
  const stripped = base.replace(MEDIA_EXT, '').replace(/_/g, ' ').trim();
  const clean = stripped || base;
  if (!courseTitle) return clean;

  let rest = clean.replace(LEADING_CODE, '');
  const parts = titleParts(courseTitle);
  for (let changed = true; changed; ) {
    changed = false;
    for (const part of parts) {
      if (rest.startsWith(part)) {
        const next = rest.slice(part.length).replace(SEPARATORS, '');
        if (next) {
          rest = next;
          changed = true;
        }
      }
    }
  }
  return rest || clean;
}

/** 「第 2 集・2002-2」: the number first, so a cut-off title still says which episode. */
export function episodeTitle(index: number, name: string, courseTitle?: string): string {
  const short = cleanEpisodeName(name, courseTitle);
  // A bare number repeats what 「第 n 集」 already says.
  if (courseTitle && /^\d{1,3}$/.test(short) && Number(short) === index + 1) return `第 ${index + 1} 集`;
  return `第 ${index + 1} 集・${short}`;
}

/** Characters an episode name is split at when a shared beginning is cut off. */
const PREFIX_BREAK = /[\s.\-_．・·、:：|｜()（）]/;

/**
 * The beginning every episode name in a list shares (v3.1.0), so the list can
 * say it once above the rows and each row keeps only what tells it apart:
 * 「無量壽經第24-26章-法雲寺1996-1a … -3b」 → prefix 「無量壽經第24-26章-法雲寺1996」,
 * rows 「1a」…「3b」. The cut is made at a separator, never inside a word or
 * number, and only when at least 2 names share 4 or more characters and every
 * row keeps something. `names` are already cleaned (cleanEpisodeName).
 */
export function commonEpisodePrefix(names: readonly string[]): string {
  if (names.length < 2) return '';
  let prefix = names[0];
  for (const name of names) {
    let i = 0;
    while (i < prefix.length && i < name.length && prefix[i] === name[i]) i++;
    prefix = prefix.slice(0, i);
    if (!prefix) return '';
  }
  // Back up to a word boundary so 「…1996-1」 never loses half a number:
  // after a separator, or where a title in CJK meets a number (「金剛經|01」).
  const isBoundary = (at: number) =>
    at === 0 ||
    PREFIX_BREAK.test(prefix[at - 1]) ||
    names.every((n) => n.length === at || PREFIX_BREAK.test(n[at])) ||
    (!/[0-9A-Za-z]/.test(prefix[at - 1]) && names.every((n) => /[0-9]/.test(n[at] ?? '')));
  let cut = prefix.length;
  while (cut > 0 && !isBoundary(cut)) cut--;
  const shared = prefix.slice(0, cut);
  const label = shared.replace(/[\s.\-_．・·、:：|｜(（]+$/, '');
  // Too short to help, or only a year (「2002」 alone says little as a heading).
  if (label.length < 4 || /^\d+$/.test(label)) return '';
  if (names.some((n) => !n.slice(cut).replace(SEPARATORS, ''))) return '';
  return shared;
}

/** A row's name once the list's shared beginning is cut off. */
export function episodeRowName(name: string, prefix: string, index: number): string {
  if (!prefix || !name.startsWith(prefix)) return name;
  const rest = name.slice(prefix.length).replace(SEPARATORS, '');
  if (!rest) return name;
  // A bare number repeats the row's own number.
  return /^\d{1,4}$/.test(rest) && Number(rest) === index + 1 ? `第 ${index + 1} 集` : rest;
}

/** The shared beginning as a heading: without the separator it ended on. */
export function episodePrefixLabel(prefix: string): string {
  return prefix.replace(/[\s.\-_．・·、:：|｜(（]+$/, '');
}

/**
 * 「第 1 集・1a」 for the player bar: like episodeTitle, with the list's shared
 * beginning (commonEpisodePrefix) left out too.
 */
export function playerEpisodeTitle(index: number, name: string, courseTitle?: string, prefix = ''): string {
  const row = episodeRowName(cleanEpisodeName(name, courseTitle), prefix, index);
  const label = `第 ${index + 1} 集`;
  if (row === label) return label;
  if (courseTitle && /^\d{1,3}$/.test(row) && Number(row) === index + 1) return label;
  return `${label}・${row}`;
}
