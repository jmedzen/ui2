import { nestedAudioFiles } from '../courseMedia';
import { quoteUrl, type FayunNet, type ListResult } from './fayun';
import { dirname, isObject, pyEqual, pyStr, truthy, type Json, type JsonObject } from './py';

/**
 * Port of scripts/auto_heal_catalog.py's per-course audit
 * (verify_and_heal_course and its helpers). The comments in the Python explain
 * why each rule exists; this file keeps the same decisions, order of requests
 * and note texts, so the two implementations can be compared on the same
 * scripted network (tests/maintenance-parity.test.ts).
 */

const AUDIO_EXTS = ['.mp3', '.m4a', '.wav', '.wma', '.aac', '.ogg', '.mp4', '.m4v', '.webm'];

const GENERIC_FILENAME_TOKENS = new Set([
  '卷上', '卷中', '卷下', '上卷', '中卷', '下卷',
  '筆錄', '講記', '講義', '大意', '科表', '總科表', '冠科',
  '問答', '補充', '目錄', '前言', '附錄', '參考', '教材',
  '課程', '開示', '節錄', '整理', '全文', '講稿', '手稿',
  '摘錄', '講解', '導讀', '表解', '科判', '題解', '序文',
  '偈頌', '原文', 'audio', 'video', 'bilu', 'pdf', 'beizhu',
  'notes', 'note', 'doc', 'docs'
]);

const NAME_SPLIT = /[．·.:\s\-_/\\()（）[\]【】]+/u;

const strLen = (s: string) => Array.from(s).length;
const endsWithAudio = (name: string) => AUDIO_EXTS.some((ext) => name.toLowerCase().endsWith(ext));

export function nameTokens(name: unknown): string[] {
  if (!truthy(name)) return [];
  const tokens: string[] = [];
  for (const raw of String(name).split(NAME_SPLIT)) {
    const part = raw.trim();
    if (strLen(part) >= 2 && !GENERIC_FILENAME_TOKENS.has(part.toLowerCase())) tokens.push(part);
  }
  return tokens;
}

export interface Verdict {
  match: boolean;
  ambiguous: boolean;
  reason: string;
}

export function courseFilenameVerdict(cName: unknown, fname: unknown, otherNames: readonly unknown[] = []): Verdict {
  const candidate = String(cName || '').trim();
  const filename = String(fname || '').trim();
  if (!candidate || !filename) return { match: false, ambiguous: false, reason: 'empty' };

  const tokens = nameTokens(candidate);
  const fullHit = strLen(candidate) >= 4 && filename.includes(candidate);
  const tokenHits = tokens.filter((t) => filename.includes(t));
  const match = fullHit || tokenHits.length > 0;

  if (match && otherNames.length > 0) {
    for (const raw of otherNames) {
      const other = String(raw || '').trim();
      if (!other || other === candidate) continue;
      if (strLen(other) >= 4 && filename.includes(other)) {
        return { match: true, ambiguous: true, reason: `also matches '${other}'` };
      }
      if (nameTokens(other).some((t) => filename.includes(t))) {
        return { match: true, ambiguous: true, reason: `also matches '${other}'` };
      }
    }
  }
  return { match, ambiguous: false, reason: tokenHits.length > 0 ? 'token' : 'full' };
}

export function courseMatchesFilename(cName: unknown, fname: unknown): boolean {
  return courseFilenameVerdict(cName, fname).match;
}

export function extractFname(item: unknown): string {
  if (typeof item === 'string') return item;
  if (isObject(item)) {
    const name = item.name ?? '';
    return typeof name === 'string' ? name : '';
  }
  return '';
}

function len(value: ListResult): number {
  if (Array.isArray(value)) return value.length;
  if (isObject(value)) return Object.keys(value).length;
  if (typeof value === 'string') return value.length;
  throw new TypeError(`object of type '${typeof value}' has no len()`);
}

interface PdfEntry extends JsonObject {
  num: number;
  filename: string;
  url: string;
}

async function findRealPdfsForCourse(course: JsonObject, net: FayunNet): Promise<PdfEntry[]> {
  const audioPath = course.audio_path;
  const videoPath = course.video_path;
  const lecturePath = course.lecture_path;

  const potential: string[] = [];
  if (truthy(lecturePath)) potential.push(String(lecturePath));
  if (truthy(audioPath)) {
    const parent = String(audioPath).split('/audio')[0];
    potential.push(parent, `${parent}/bilu`, `${parent}/beizhu`, `${parent}/pdf`);
  }
  if (truthy(videoPath)) {
    const parent = String(videoPath).split('/video')[0];
    potential.push(parent, `${parent}/bilu`, `${parent}/beizhu`, `${parent}/pdf`);
  }

  const unique = [...new Set(potential)];
  const verified: PdfEntry[] = [];

  for (const dirPath of unique) {
    const data = await net.list(dirPath);
    if (!truthy(data)) continue;

    const files: Array<[string, string]> = [];
    if (Array.isArray(data)) {
      for (const item of data) {
        const fname = extractFname(item);
        if (fname.toLowerCase().endsWith('.pdf')) files.push([fname, dirPath]);
      }
    } else if (isObject(data)) {
      for (const [key, listVal] of Object.entries(data)) {
        if (Array.isArray(listVal)) {
          const sub = `${dirPath}/${key}`;
          for (const item of listVal) {
            const fname = extractFname(item);
            if (fname.toLowerCase().endsWith('.pdf')) files.push([fname, sub]);
          }
        }
      }
    }

    for (const [fname, sub] of files) {
      const storeUrl = quoteUrl(`https://www.fayun.org/ftpadmin${sub}/${fname}`);
      const [ok] = await net.verify(storeUrl);
      if (ok && !verified.some((x) => x.url === storeUrl)) {
        verified.push({ num: verified.length + 1, filename: fname, url: storeUrl });
      }
    }
  }
  return verified;
}

/**
 * Audit B3: only an answer that proves a link is gone (404/410, the HTML SPA
 * fallback, no URL at all) counts as invalid. A timeout, a 5xx or a refused
 * connection says nothing about the file, so the PDF is kept; before, one
 * slow reply during the nightly run could replace a good handout.
 */
export function isDefinitiveFailure(reason: string): boolean {
  return /^HTTP (404|410)$/.test(reason) || reason === 'Returned HTML SPA fallback page' || reason === 'Empty or invalid URL scheme';
}

/**
 * Verifies and repairs one course in place.
 * Returns `[modified, notes]` like the Python.
 */
export async function verifyAndHealCourse(
  course: unknown,
  otherCourseNames: readonly unknown[],
  net: FayunNet
): Promise<[boolean, string]> {
  if (!isObject(course)) {
    throw new TypeError(`course is ${Array.isArray(course) ? 'list' : typeof course}, not a dict`);
  }
  const courseName = course.name ?? '';
  let modified = false;
  const notes: string[] = [];

  // 1. PDFs
  let pdfs: Json = course.pdfs ?? [];
  if (!Array.isArray(pdfs)) pdfs = [];

  const failed: Array<[Json, string]> = [];
  const inconclusive: string[] = [];
  if (pdfs.length > 0) {
    for (const entry of pdfs) {
      const url = isObject(entry) ? (entry.url ?? null) : null;
      const [ok, reason] = await net.verify(typeof url === 'string' ? url : '');
      if (ok) continue;
      if (isDefinitiveFailure(reason)) failed.push([url, reason]);
      else inconclusive.push(reason);
    }
  }

  if (inconclusive.length > 0) notes.push(`PDF check inconclusive (${inconclusive[0]}); kept existing PDFs`);
  if (pdfs.length === 0 || failed.length > 0) {
    if (failed.length > 0) notes.push(`PDF link invalid (${failed[0][1]})`);
    const realPdfs = await findRealPdfsForCourse(course, net);
    if (realPdfs.length === 0) {
      notes.push(pdfs.length > 0 ? 'PDF probe failed but finder returned no replacements; kept existing PDFs' : 'No PDFs found');
    } else {
      const failedSet = new Set(failed.map(([u]) => u).filter((u) => truthy(u)));
      const merged: Json[] = [];
      const seen = new Set<string>();
      const keyOf = (value: Json) => JSON.stringify(value);
      for (const entry of pdfs) {
        const url = isObject(entry) ? (entry.url ?? null) : null;
        if (truthy(url) && failedSet.has(url)) continue;
        const key = truthy(url) ? url : isObject(entry) ? (entry.filename ?? null) : String(entry);
        if (seen.has(keyOf(key))) continue;
        seen.add(keyOf(key));
        merged.push(entry);
      }
      let added = 0;
      for (const pdf of realPdfs) {
        const url = pdf.url;
        if (url && !seen.has(keyOf(url))) {
          seen.add(keyOf(url));
          merged.push(pdf);
          added += 1;
        }
      }
      merged.forEach((entry, i) => {
        if (isObject(entry)) entry.num = i + 1;
      });
      if (!pyEqual(merged, pdfs)) {
        course.pdfs = merged;
        modified = true;
        notes.push(`Repaired PDFs: kept ${pdfs.length - failedSet.size} curated, added ${added} discovered`);
      }
    }
  }

  // 2. Audio
  const audioPath = course.audio_path;
  if (truthy(audioPath)) {
    const audioPathStr = String(audioPath);
    let audioData = await net.list(audioPathStr);
    const audioProbeFailed = audioData === null;

    let mismatched = false;
    if (Array.isArray(audioData) && audioData.length > 0) {
      const matched = audioData.some((f) => courseMatchesFilename(courseName, extractFname(f)));
      if (!matched) mismatched = true;
    }

    if (audioData === null) {
      notes.push('Audio directory probe failed (network); skipped audio repair');
    } else if (mismatched || !truthy(audioData)) {
      const parentDir = audioPathStr.includes('/audio') ? audioPathStr.split('/audio')[0] : dirname(audioPathStr);
      const topicDir = dirname(parentDir);
      const name = pyStr(courseName);
      const candidates = [
        `${parentDir}/${name}/audio`,
        `${parentDir}/${name}`,
        `${topicDir}/${name}/audio`,
        `${topicDir}/${name}`
      ];

      let repaired: string | null = null;
      for (const cand of candidates) {
        const candData = await net.list(cand);
        if (Array.isArray(candData) && candData.length > 0) {
          const verdicts = candData.map((f) => courseFilenameVerdict(courseName, extractFname(f), otherCourseNames));
          if (verdicts.some((v) => v.match && !v.ambiguous)) {
            repaired = cand;
            audioData = candData;
            break;
          }
        }
      }

      if (repaired) {
        course.audio_path = repaired;
        mismatched = false;
        modified = true;
        notes.push(`Repaired mismatched audio_path to ${repaired}`);
      } else if (!truthy(audioData) && audioPathStr.includes('/audio')) {
        const parent = audioPathStr.split('/audio')[0];
        const alt = await net.list(parent);
        if (Array.isArray(alt) && alt.some((f) => endsWithAudio(extractFname(f)))) {
          course.audio_path = parent;
          audioData = alt;
          modified = true;
          notes.push(`Repaired audio_path to ${parent}`);
        }
      }
    }

    if ((Array.isArray(audioData) || isObject(audioData)) && !mismatched) {
      // A course in volumes is listed as an object; it was never recounted,
      // so 本地分 stayed at 478 while its page lists every volume (U6).
      const audioFiles = Array.isArray(audioData)
        ? audioData.filter((f) => endsWithAudio(extractFname(f)))
        : nestedAudioFiles(audioData).tracks.map((t) => t.filename);
      const oldCount = course.total_episodes;
      if (audioFiles.length > 0 && !pyEqual(oldCount, audioFiles.length)) {
        const namesMatch = audioFiles.some((f) => courseMatchesFilename(courseName, extractFname(f)));
        const isInt = typeof oldCount === 'number' && Number.isInteger(oldCount);
        const canShrink = isInt && oldCount > 0 && audioFiles.length < oldCount && !audioProbeFailed && namesMatch;
        const canGrow = !isInt || oldCount <= 0 || audioFiles.length > oldCount;
        if (canGrow || canShrink) {
          course.total_episodes = audioFiles.length;
          modified = true;
          notes.push(`Updated audio total_episodes: ${pyStr(oldCount)} -> ${audioFiles.length}`);
        }
      }
    }
  }

  // 3. Video
  const videoPath = course.video_path;
  if (truthy(videoPath)) {
    const videoPathStr = String(videoPath);
    const vdata = await net.list(videoPathStr);
    if (vdata !== null && len(vdata) === 0) {
      const parent = videoPathStr.split('/video')[0];
      const vparent = parent !== videoPathStr ? await net.list(parent) : null;
      const videoEntry = isObject(vparent) && 'video' in vparent ? vparent.video : undefined;
      if (isObject(vparent) && 'video' in vparent && len(videoEntry as ListResult) > 0) {
        const repaired = `${parent}/video`;
        if (course.video_path !== repaired) {
          course.video_path = repaired;
          modified = true;
          notes.push(`Repaired video_path to ${repaired}`);
        }
      } else if (vparent !== null && !(Array.isArray(vparent) && vparent.length === 0) && isObject(vparent) && !('video' in vparent)) {
        course.video_path = null;
        modified = true;
        notes.push('Cleared invalid video_path (verified absent on server)');
      } else {
        notes.push('video listing empty but absence not confirmed; kept video_path');
      }
    }
  }

  return [modified, notes.join('; ')];
}
