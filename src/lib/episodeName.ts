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
