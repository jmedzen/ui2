/**
 * How an episode's file name is shown to readers.
 *
 * Episode lists come straight from fayun.org's directory listings, so a name
 * is a file name: 「尊者難陀為五百比丘尼說法2002-1.m4a」. The extension says
 * nothing to a listener and made each row wrap to three or four lines on a
 * phone, so it is dropped (the download keeps the real file name).
 */
const MEDIA_EXT = /\.(m4a|mp3|mp4|m4v|aac|wav|wma|ogg|oga|opus|flac|webm|mov|pdf|docx?)$/i;

export function cleanEpisodeName(name: string): string {
  const base = name.split('/').pop() ?? name;
  const stripped = base.replace(MEDIA_EXT, '').replace(/_/g, ' ').trim();
  return stripped || base;
}

/** 「第 2 集・尊者難陀為五百比丘尼說法2002-2」: the number first, so a cut-off title still says which episode. */
export function episodeTitle(index: number, name: string): string {
  return `第 ${index + 1} 集・${cleanEpisodeName(name)}`;
}
