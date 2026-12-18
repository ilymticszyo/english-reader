// 歌词 (lyrics): pure logic shared by the browser, the unit tests and the build (no DOM, no storage).
//   Import file  { type: 'english-reader-lyrics', version: 1, songs: [{ id, title, artist, sections: [{ label, lines }] }] }
//   Storage      localStorage `ra:v1:lyrics` = { v: 1, songs: Song[] }
//   Backup       schema 5 `lyrics: { v: 1, songs }` (merged, never a replace). The 歌词 page still imports a standalone file.
//   History/vocab use the key `ly:<song id>` (so song ids can never collide with article / classic ids).
// Lyrics are copyrighted: the app ships none; the user imports their own file.
import type { EntriesMap, FormsMap } from './types.ts';
import { LEVEL_RANK } from './types.ts';
import { tokenize } from './text.ts';

export const LYRICS_TYPE = 'english-reader-lyrics';
export const LYRICS_VERSION = 1;
export const SONG_PREFIX = 'ly:';
export const LIMITS = { songs: 2000, title: 200, artist: 200, label: 80, sections: 200, lines: 1000, line: 600, id: 120 };

export interface LyricSection { label: string; lines: string[] }
export interface SongInput { id: string; title: string; artist: string; sections: LyricSection[] }
export interface Song extends SongInput { importedAt: number; updatedAt: number }
export interface LyricsStore { v: 1; songs: Song[] }
/** data/lyrics/dict.json: general supplementary dictionary for the lyrics reader */
export interface LyricsDict { forms: FormsMap; entries: EntriesMap; informal: Record<string, string> }

/** a wrong file (not JSON, wrong type, unsupported version …): the whole import is refused with this message */
export class LyricsFormatError extends Error {}

export interface Invalid { index: number; title: string; reason: string }
export interface ParsedLyrics { songs: SongInput[]; invalid: Invalid[]; total: number; duplicates: number }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const clean = (s: string) => s.replace(/\r/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();

/** small stable hash (FNV-1a, base 36) for songs without an id */
export function hashId(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

/** One song from the file → normalised song, or the reason it is skipped. */
export function validateSong(raw: unknown): { song: SongInput } | { reason: string } {
  if (!isObj(raw)) return { reason: '不是对象' };
  if (typeof raw.title !== 'string' || !clean(raw.title)) return { reason: '缺少歌名（title）' };
  const title = clean(raw.title).slice(0, LIMITS.title);
  if (raw.artist != null && typeof raw.artist !== 'string') return { reason: '歌手（artist）不是文本' };
  const artist = clean((raw.artist as string | undefined) ?? '').slice(0, LIMITS.artist);
  let id: string;
  if (raw.id == null || (typeof raw.id === 'string' && !raw.id.trim())) id = `gen-${hashId(`${title.toLowerCase()}|${artist.toLowerCase()}`)}`;
  else if (typeof raw.id === 'string' || typeof raw.id === 'number') id = String(raw.id).trim();
  else return { reason: 'id 不是文本' };
  if (id.length > LIMITS.id) return { reason: `id 太长（超过 ${LIMITS.id} 个字符）` };
  if (!Array.isArray(raw.sections) || !raw.sections.length) return { reason: '缺少段落（sections）' };
  if (raw.sections.length > LIMITS.sections) return { reason: `段落太多（超过 ${LIMITS.sections} 段）` };
  const sections: LyricSection[] = [];
  let nLines = 0;
  for (const s of raw.sections) {
    if (!isObj(s) || !Array.isArray(s.lines)) return { reason: '段落格式不对（需要 { label, lines: [...] }）' };
    if (s.label != null && typeof s.label !== 'string') return { reason: '段落标题（label）不是文本' };
    const lines: string[] = [];
    for (const l of s.lines) {
      if (typeof l !== 'string') return { reason: '歌词行不是文本' };
      // a line with embedded line breaks is several lines; a blank line inside a section is kept as a short gap
      for (const part of l.replace(/\r\n?/g, '\n').split('\n')) lines.push(clean(part).slice(0, LIMITS.line));
    }
    while (lines.length && !lines[0]) lines.shift();
    while (lines.length && !lines.at(-1)) lines.pop();
    const collapsed = lines.filter((l, i) => l || lines[i - 1]); // no double blank lines
    if (!collapsed.length) continue; // an empty section is dropped, not an error
    nLines += collapsed.length;
    sections.push({ label: clean((s.label as string | undefined) ?? '').slice(0, LIMITS.label), lines: collapsed });
  }
  if (!sections.length) return { reason: '没有歌词行' };
  if (nLines > LIMITS.lines) return { reason: `歌词行太多（超过 ${LIMITS.lines} 行）` };
  if (!sections.some((s) => s.lines.some((l) => tokenize(l).length))) return { reason: '歌词里没有英文单词' };
  return { song: { id, title, artist, sections } };
}

/** Parses an import file. Throws LyricsFormatError (user-facing Chinese message) when the whole file is wrong;
 *  single bad songs are skipped and listed in `invalid`. Within one file the last song with an id wins. */
export function parseLyricsFile(text: string): ParsedLyrics {
  let o: unknown;
  try { o = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new LyricsFormatError('不是有效的 JSON 文件'); }
  if (!isObj(o)) throw new LyricsFormatError('文件格式不对：最外层应该是一个对象 { "type": "english-reader-lyrics", … }');
  if (o.app === 'english-reader') throw new LyricsFormatError('这是生词本 / 阅读记录的备份文件，请到「生词本」或「设置」页导入');
  if (o.type !== LYRICS_TYPE) throw new LyricsFormatError(`文件类型不对：需要 "type": "${LYRICS_TYPE}"` + (typeof o.type === 'string' ? `，这个文件是 "${o.type.slice(0, 40)}"` : ''));
  if (o.version !== LYRICS_VERSION) {
    if (typeof o.version === 'number' && o.version > LYRICS_VERSION) throw new LyricsFormatError(`歌词文件版本 ${o.version} 高于当前支持的版本（${LYRICS_VERSION}），请先更新应用`);
    throw new LyricsFormatError(`不支持的歌词文件版本：${JSON.stringify(o.version ?? null)}（需要 "version": ${LYRICS_VERSION}）`);
  }
  if (!Array.isArray(o.songs)) throw new LyricsFormatError('缺少 songs 数组');
  if (o.songs.length > LIMITS.songs) throw new LyricsFormatError(`一次最多导入 ${LIMITS.songs} 首歌`);
  const byId = new Map<string, SongInput>();
  const invalid: Invalid[] = [];
  let duplicates = 0;
  o.songs.forEach((raw, index) => {
    const r = validateSong(raw);
    if ('reason' in r) {
      invalid.push({ index, title: isObj(raw) && typeof raw.title === 'string' ? clean(raw.title).slice(0, 60) : '', reason: r.reason });
      return;
    }
    if (byId.has(r.song.id)) { duplicates++; byId.delete(r.song.id); }
    byId.set(r.song.id, r.song);
  });
  return { songs: [...byId.values()], invalid, total: o.songs.length, duplicates };
}

const sameContent = (a: SongInput, b: SongInput) => a.title === b.title && a.artist === b.artist && JSON.stringify(a.sections) === JSON.stringify(b.sections);

/** Merge imported songs into the stored list: a new id is appended, the same id overwrites (title, artist, lyrics).
 *  An overwritten song keeps its first importedAt; updatedAt changes only when the content did. */
export function mergeSongs(existing: Song[], incoming: SongInput[], now: number): { songs: Song[]; added: number; updated: number; unchanged: number } {
  const songs = existing.map((s) => ({ ...s }));
  const pos = new Map(songs.map((s, i) => [s.id, i]));
  let added = 0, updated = 0, unchanged = 0;
  for (const s of incoming) {
    const i = pos.get(s.id);
    if (i === undefined) {
      pos.set(s.id, songs.length);
      songs.push({ ...s, importedAt: now, updatedAt: now });
      added++;
    } else if (sameContent(songs[i], s)) {
      unchanged++;
    } else {
      songs[i] = { ...s, importedAt: songs[i].importedAt, updatedAt: now };
      updated++;
    }
  }
  return { songs, added, updated, unchanged };
}

/** Backup merge. A song the file does not mention stays. Same id: the newer updatedAt replaces the lyrics;
 *  a tie, or identical content, keeps the copy already on this device. New ids are appended with the file's timestamps. */
export function mergeBackupSongs(existing: Song[], incoming: Song[]): { songs: Song[]; added: number; updated: number; unchanged: number } {
  const songs = existing.map((s) => ({ ...s, sections: s.sections.map((sec) => ({ ...sec, lines: [...sec.lines] })) }));
  const pos = new Map(songs.map((s, i) => [s.id, i]));
  let added = 0, updated = 0, unchanged = 0;
  for (const raw of incoming) {
    const s: Song = { ...raw, sections: raw.sections.map((sec) => ({ ...sec, lines: [...sec.lines] })) };
    const i = pos.get(s.id);
    if (i === undefined) {
      pos.set(s.id, songs.length);
      songs.push(s);
      added++;
    } else if (sameContent(songs[i], s)) {
      unchanged++;
    } else if (s.updatedAt > songs[i].updatedAt) {
      const stamps = [songs[i].importedAt, s.importedAt].filter((n) => n > 0);
      songs[i] = { ...s, importedAt: stamps.length ? Math.min(...stamps) : s.importedAt };
      updated++;
    } else {
      unchanged++;
    }
  }
  return { songs, added, updated, unchanged };
}

/** Stored value → songs (drops junk instead of failing; a corrupted key never breaks the app). */
export function normalizeStore(raw: unknown): Song[] {
  const list = isObj(raw) && Array.isArray(raw.songs) ? raw.songs : Array.isArray(raw) ? raw : [];
  const out: Song[] = [];
  const seen = new Set<string>();
  for (const x of list) {
    const r = validateSong(x);
    if ('reason' in r || seen.has(r.song.id)) continue;
    seen.add(r.song.id);
    const o = x as Record<string, unknown>;
    const importedAt = typeof o.importedAt === 'number' ? o.importedAt : 0;
    out.push({ ...r.song, importedAt, updatedAt: typeof o.updatedAt === 'number' ? o.updatedAt : importedAt });
  }
  return out;
}

export const songKey = (id: string) => SONG_PREFIX + id;
export const isSongKey = (a: string) => a.startsWith(SONG_PREFIX);
export const songIdOf = (a: string) => a.slice(SONG_PREFIX.length);
export const songHref = (id: string) => `#/lyrics/${encodeURIComponent(id)}`;

/** Every line of the song in order with its section; `p` (the flat line index) is the vocab context paragraph. */
export function flatLines(song: SongInput): { text: string; sec: number; p: number }[] {
  const out: { text: string; sec: number; p: number }[] = [];
  song.sections.forEach((s, sec) => s.lines.forEach((text) => out.push({ text, sec, p: out.length })));
  return out;
}
export const wordCountOf = (song: SongInput) => song.sections.reduce((n, s) => n + s.lines.reduce((m, l) => m + tokenize(l).length, 0), 0);
export const lineCountOf = (song: SongInput) => song.sections.reduce((n, s) => n + s.lines.filter(Boolean).length, 0);

/**
 * Dictionary keys to try for a token in a lyric line, in order (sung / informal spellings):
 *  'cause / 'til / 'bout (apostrophe before the word) → the elided form first;
 *  nothin' / runnin' (in + apostrophe) → the -ing form first; a bare "nothin" tries itself first, then "nothing".
 */
export function lyricCandidates(line: string, start: number, end: number): string[] {
  const tok = line.slice(start, end);
  const out: string[] = [];
  const before = line[start - 1];
  if ((before === "'" || before === '’') && !/[A-Za-z]/.test(line[start - 2] ?? '') && !tok.startsWith("'") && !tok.startsWith('’')) out.push("'" + tok);
  const gDrop = /[a-z]in$/i.test(tok) && tok.length > 3;
  const after = line[end];
  if (gDrop && (after === "'" || after === '’')) out.push(tok + 'g');
  out.push(tok);
  if (gDrop) out.push(tok + 'g');
  return [...new Set(out)];
}

// ---------- CEFR level estimate (the same coverage rule the build uses for articles) ----------
/** coverage needed at a level (build.config.json: B1 / B2 97 %, C1 94 %; A2 uses the B1 rule) */
export const COVERAGE_NEED: Record<string, number> = { A2: 0.97, B1: 0.97, B2: 0.97, C1: 0.94 };
export const EST_LEVELS = ['A2', 'B1', 'B2', 'C1'] as const;
export interface TokenLevel {
  /** CEFR level of the word's lemma (or the highest level of a hyphenated word's parts); undefined = not in the CEFR lists */
  cefr?: string;
  /** names, unknown tokens: not counted (articles leave names out the same way) */
  skip?: boolean;
  word?: string;
}
export interface LevelEstimate {
  /** lowest level whose coverage meets the rule; 'C2' when even C1 does not */
  level: string;
  coverage: Record<string, number>;
  counted: number;
  skipped: number;
  /** most frequent words above the estimated level (for the tooltip) */
  hard: string[];
}
export function estimateLevel(tokens: TokenLevel[]): LevelEstimate {
  const counted = tokens.filter((t) => !t.skip);
  const coverage: Record<string, number> = {};
  for (const lv of EST_LEVELS) {
    const ok = counted.filter((t) => t.cefr && LEVEL_RANK[t.cefr] <= LEVEL_RANK[lv]).length;
    coverage[lv] = counted.length ? Math.round((ok / counted.length) * 1000) / 1000 : 1;
  }
  const level = EST_LEVELS.find((lv) => coverage[lv] >= COVERAGE_NEED[lv]) ?? 'C2';
  const freq = new Map<string, number>();
  for (const t of counted) if (t.word && (!t.cefr || LEVEL_RANK[t.cefr] > LEVEL_RANK[level])) freq.set(t.word, (freq.get(t.word) ?? 0) + 1);
  const hard = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([w]) => w).slice(0, 8);
  return { level, coverage, counted: counted.length, skipped: tokens.length - counted.length, hard };
}

// ---------- list: search + sort ----------
export type SongSort = 'recent' | 'title' | 'artist' | 'level';
const cmpText = (a: string, b: string) => a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true });
const LV_ORDER: Record<string, number> = { A2: 2, B1: 3, B2: 4, C1: 5, C2: 6 };
export function filterSongs(songs: Song[], q: string, sort: SongSort, levelOf: (s: Song) => string | undefined = () => undefined): Song[] {
  const needle = q.trim().toLowerCase();
  const items = songs.filter((s) => !needle || s.title.toLowerCase().includes(needle) || s.artist.toLowerCase().includes(needle));
  const byTitle = (a: Song, b: Song) => cmpText(a.title, b.title) || cmpText(a.artist, b.artist) || a.id.localeCompare(b.id);
  if (sort === 'title') items.sort(byTitle);
  else if (sort === 'artist') items.sort((a, b) => cmpText(a.artist, b.artist) || byTitle(a, b));
  else if (sort === 'level') items.sort((a, b) => (LV_ORDER[levelOf(a) ?? ''] ?? 9) - (LV_ORDER[levelOf(b) ?? ''] ?? 9) || byTitle(a, b));
  else items.sort((a, b) => b.updatedAt - a.updatedAt || songs.indexOf(a) - songs.indexOf(b));
  return items;
}
