/**
 * Which handout belongs to which episode (learning audit item 5).
 *
 * Most courses number both: episodes 01.mp3, 02.mp3 … and handouts
 * 「1. 尊者難陀…pdf」「2. …」. When numbers are not usable, a course with exactly
 * one handout per episode is matched by position. Anything else returns null
 * and the handout tab behaves as before: guessing wrong would be worse than
 * not following at all.
 */
import { parsePartNumber } from './courseSeries';

const NUM = '[0-9０-９]{1,4}|[零〇一二兩三四五六七八九十百]{1,5}';
const LEADING = new RegExp(`^\\s*(?:第\\s*)?(${NUM})(?=[\\s._、．\\-）)講集]|$)`);
const ANY = new RegExp(`(?:第\\s*)?(${NUM})\\s*(?:講|集)`);

function stripExtension(name: string): string {
  return name.replace(/\.[A-Za-z0-9]{2,4}$/, '');
}

/** The part number a file name starts with (or names as 第N講/集), or NaN. */
export function numberInName(name: string): number {
  const base = stripExtension(name || '').trim();
  const lead = LEADING.exec(base);
  if (lead) return parsePartNumber(lead[1]);
  const any = ANY.exec(base);
  if (any) return parsePartNumber(any[1]);
  return NaN;
}

/**
 * Index into `pdfNames` for the episode at `episodeIndex` (0-based) named
 * `episodeName`, or null when there is no confident match.
 */
export function pdfIndexForEpisode(
  pdfNames: readonly string[],
  episodeIndex: number,
  episodeName: string,
  episodeCount: number
): number | null {
  if (pdfNames.length === 0 || episodeIndex < 0) return null;

  const numbers = pdfNames.map(numberInName);
  const numbered = numbers.filter((n) => Number.isFinite(n));
  // Numbers are usable when most handouts carry one and they do not repeat.
  if (numbered.length >= Math.ceil(pdfNames.length * 0.6) && new Set(numbered).size === numbered.length) {
    const fromName = numberInName(episodeName);
    const wanted = Number.isFinite(fromName) ? fromName : episodeIndex + 1;
    const hit = numbers.indexOf(wanted);
    if (hit >= 0) return hit;
    return null;
  }
  if (pdfNames.length === episodeCount) return episodeIndex;
  return null;
}
