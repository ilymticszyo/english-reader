// localStorage-backed user data. Prefix ra:v1:, JSON strings. All writes are guarded (quota errors are surfaced).
import { toast } from './dom.ts';
import type { Level } from './shared/types.ts';
import { PROGRESS_SCHEMA, applyPatch, makeBackup, mergeProgress, mergeVocab, migrateProgress, parseBackupText } from './shared/history.ts';
import type { Backup, ParsedBackup, Progress, ProgressMap, Status, VocabCtx, VocabItem, VocabMap } from './shared/history.ts';
import { dayKey, dueToday, mergeReview, normalizeReview, pruneReview, schedule } from './shared/review.ts';
import type { DueInfo, Grade, ReviewFilter, ReviewMap, ReviewRecord } from './shared/review.ts';
import { mergeResults, normalizeResults, suggest } from './shared/leveltest.ts';
import type { LevelResult, Suggestion } from './shared/leveltest.ts';
import { mergeBuiltinProgress, normalizeBuiltinProgress } from './shared/builtin.ts';
import type { BuiltinProgressMap, BuiltinWord } from './shared/builtin.ts';
import { getSongs, importBackupSongs, importSongs } from './lyrics-store.ts';
export type { Backup, ParsedBackup, Progress, ProgressMap, Status, VocabCtx, VocabItem, VocabMap };
export type { DueInfo, Grade, ReviewFilter, ReviewMap, ReviewRecord };
export type { LevelResult, Suggestion };

export const PREFIX = 'ra:v1:';
/** storage schema (ra:v1:meta.schema): 2 = progress entries carry readAt (0.6.0); 3 = ra:v1:review added (0.7.0);
 *  4 = ra:v1:levelTest added (难度自测 results, 0.8.0) */
export const SCHEMA = 4;

export interface Settings {
  fontSize: number; // 0..3
  theme: 'light' | 'dark' | 'system';
  accent: 'en-US' | 'en-GB';
  autoCollect: boolean;
  autoMarkRead: boolean;
  highlightKnown: boolean;
  lastLevel: Level;
  /** reading speed for the estimated reading time (words per minute) */
  wpm: number;
}
export const DEFAULT_SETTINGS: Settings = {
  fontSize: 1,
  theme: 'system',
  accent: 'en-US',
  autoCollect: true,
  autoMarkRead: true,
  highlightKnown: true,
  lastLevel: 'B1',
  wpm: 200,
};
export const WPM_OPTIONS = [120, 160, 200, 250, 300];
export const minutesOf = (wordCount: number) => Math.max(1, Math.ceil(wordCount / (getSettings().wpm || 200)));

function read<T>(name: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + name);
    return raw ? ({ ...(Array.isArray(fallback) ? [] : {}), ...JSON.parse(raw) } as T) : fallback;
  } catch {
    return fallback;
  }
}

let warned = false;
function write(name: string, value: unknown): boolean {
  try {
    localStorage.setItem(PREFIX + name, JSON.stringify(value));
    return true;
  } catch (e) {
    if (!warned) {
      warned = true;
      toast('⚠️ 本地存储写入失败（可能已满），请到生词本页导出备份。', undefined, 8000);
      setTimeout(() => (warned = false), 10000);
    }
    console.error('localStorage write failed', e);
    return false;
  }
}

type Listener = (what: 'settings' | 'progress' | 'vocab' | 'review' | 'levelTest' | 'all') => void;
const listeners = new Set<Listener>();
export const onChange = (fn: Listener) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const emit: Listener = (w) => listeners.forEach((f) => f(w));

let settings: Settings = { ...DEFAULT_SETTINGS, ...read<Partial<Settings>>('settings', {}) };
let vocabOk = true;
let vocab: VocabMap = (() => {
  const raw = localStorage.getItem(PREFIX + 'vocab');
  try { return raw ? { ...JSON.parse(raw) } : {}; } catch { vocabOk = false; return {}; }
})();
type Meta = { schema: number; createdAt: number; lastBackupAt?: number; migratedAt?: number };
export const getMeta = () => read<Meta>('meta', { schema: SCHEMA, createdAt: 0 });
let progress: ProgressMap = {};
let review: ReviewMap = {};
let levelTest: LevelResult[] = [];
let builtinProgress: BuiltinProgressMap = {};
migrateStorage();

/** Loads progress + review and upgrades older stores in place. Nothing is dropped:
 *  schema 1 → 2: progress entries get readAt; the untouched old progress is kept once under ra:v1:progress.bak-v1.
 *  schema 2 → 3: ra:v1:review is added (empty; an existing one is kept); the old meta is kept under ra:v1:meta.bak-v2.
 *  schema 3 → 4: ra:v1:levelTest is added (empty list; an existing one is kept); the old meta is kept under ra:v1:meta.bak-v3.
 *  Review records of words that are neither in the vocab book nor in the built-in list are pruned once that list
 *  has loaded (setBuiltinWords). Pruning before the list loads would delete progress on built-in words. */
function migrateStorage() {
  const metaRaw = localStorage.getItem(PREFIX + 'meta');
  const raw = localStorage.getItem(PREFIX + 'progress');
  let parsed: unknown = {};
  try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = {}; }
  progress = migrateProgress(parsed);
  const revRaw = localStorage.getItem(PREFIX + 'review');
  let revParsed: unknown = {};
  try { revParsed = revRaw ? JSON.parse(revRaw) : {}; } catch { revParsed = {}; }
  review = normalizeReview(revParsed);
  const ltRaw = localStorage.getItem(PREFIX + 'levelTest');
  let ltParsed: unknown = [];
  try { ltParsed = ltRaw ? JSON.parse(ltRaw) : []; } catch { ltParsed = []; }
  levelTest = normalizeResults(ltParsed);
  try {
    builtinProgress = normalizeBuiltinProgress(JSON.parse(localStorage.getItem(PREFIX + 'builtin') || '{}'));
  } catch { builtinProgress = {}; }
  if (!metaRaw) {
    write('meta', { schema: SCHEMA, createdAt: Date.now() });
    if (raw) write('progress', progress);
    if (!revRaw) write('review', review);
    if (!ltRaw) write('levelTest', levelTest);
    return;
  }
  const meta = getMeta();
  const old = meta.schema ?? 1;
  if (old >= SCHEMA) return;
  if (old < PROGRESS_SCHEMA) {
    try { if (raw) localStorage.setItem(`${PREFIX}progress.bak-v${old}`, raw); } catch { /* quota: the migration itself is lossless */ }
    write('progress', progress);
  }
  try { localStorage.setItem(`${PREFIX}meta.bak-v${old}`, metaRaw); } catch { /* quota */ }
  if (!revRaw) write('review', review);
  if (!ltRaw) write('levelTest', levelTest);
  write('meta', { ...meta, schema: SCHEMA, migratedAt: Date.now() });
}
export function markBackup() {
  write('meta', { ...getMeta(), lastBackupAt: Date.now() });
  emit('settings');
}

export const getSettings = () => settings;
export function setSettings(patch: Partial<Settings>) {
  settings = { ...settings, ...patch };
  write('settings', settings);
  applyAppearance();
  emit('settings');
}
export function resetSettings() {
  settings = { ...DEFAULT_SETTINGS, lastLevel: settings.lastLevel };
  write('settings', settings);
  applyAppearance();
  emit('settings');
}

export const getProgress = () => progress;
export const getStatus = (id: string): Status => progress[id]?.status ?? 'unread';
export function setProgress(id: string, patch: Partial<Progress>, silent = false) {
  progress[id] = applyPatch(progress[id], patch, Date.now());
  write('progress', progress);
  if (!silent) emit('progress');
}
export function clearProgress(id: string) {
  delete progress[id];
  write('progress', progress);
  emit('progress');
}

export const getVocab = () => vocab;
export const hasWord = (lemma: string) => Object.prototype.hasOwnProperty.call(vocab, lemma);
/** Highlight in articles only words the learner saved. Built-in words would mark almost every token. */
export const isActiveWord = (lemma: string) => hasWord(lemma) && !vocab[lemma].mastered;

// ---------- built-in vocabulary (内置常用词) ----------
let builtinWords: BuiltinWord[] = [];
let builtinReady = false;
const builtinKeys = new Set<string>();

export const getBuiltinWords = () => builtinWords;
export const getBuiltinProgress = () => builtinProgress;
export const isBuiltinWord = (lemma: string) => builtinKeys.has(lemma);

export interface NotebookRow {
  word: string;
  item: VocabItem;
  /** one of the fixed high-frequency words */
  builtin: boolean;
  /** the learner also saved this word (contexts, lookup count) */
  saved: boolean;
}

function builtinOnlyItem(b: BuiltinWord): VocabItem {
  const prog = builtinProgress[b.w];
  return {
    // frq is the rank: smaller = more common. addedAt uses it so the review queue introduces
    // frequent words first. lastAt is negative so 「最近查询」 still lists anything the learner
    // saved (lastAt ≥ 0) ahead of the built-in list, most common built-in word first.
    addedAt: b.frq,
    lastAt: -b.frq,
    count: 0,
    mastered: !!prog?.mastered,
    snap: { p: b.p, zh: b.zh, cefr: b.cefr },
    ctx: [],
  };
}

/** User words plus the fixed list. A word the learner saved keeps their entry (count, examples, mastered). */
export function getNotebook(): NotebookRow[] {
  const rows: NotebookRow[] = [];
  const seen = new Set<string>();
  for (const b of builtinWords) {
    seen.add(b.w);
    const saved = vocab[b.w];
    if (saved) rows.push({ word: b.w, item: saved, builtin: true, saved: true });
    else rows.push({ word: b.w, item: builtinOnlyItem(b), builtin: true, saved: false });
  }
  for (const [word, item] of Object.entries(vocab)) {
    if (!seen.has(word)) rows.push({ word, item, builtin: false, saved: true });
  }
  return rows;
}

function reviewAllow(): Record<string, unknown> {
  const allow: Record<string, unknown> = { ...vocab };
  for (const k of builtinKeys) allow[k] = allow[k] ?? 1;
  return allow;
}

/** Called once the built-in list has loaded. Prunes review records that belong to neither book. */
export function setBuiltinWords(words: BuiltinWord[]) {
  builtinWords = words;
  builtinKeys.clear();
  for (const w of words) builtinKeys.add(w.w);
  builtinReady = true;
  if (vocabOk) {
    const pruned = pruneReview(review, reviewAllow());
    if (Object.keys(pruned).length !== Object.keys(review).length) { review = pruned; write('review', review); }
  }
  emit('vocab');
}

/** Vocab the review screen and the due counter should see for this filter.
 *  Fresh built-in words are included only for the 内置常用词 filter, so they do not fill the daily queue.
 *  A built-in word the learner has already reviewed still comes back in the default queue when it is due. */
export function getReviewVocab(f: ReviewFilter = {}): Record<string, VocabItem & { builtin?: boolean }> {
  const out: Record<string, VocabItem & { builtin?: boolean }> = {};
  if (f.pool === 'builtin') {
    for (const b of builtinWords) {
      const saved = vocab[b.w];
      out[b.w] = saved ? { ...saved, builtin: true } : { ...builtinOnlyItem(b), builtin: true };
    }
    return out;
  }
  for (const [w, it] of Object.entries(vocab)) out[w] = builtinKeys.has(w) ? { ...it, builtin: true } : it;
  if (!f.pool) {
    for (const b of builtinWords) {
      if (!out[b.w] && review[b.w]) out[b.w] = { ...builtinOnlyItem(b), builtin: true };
    }
  }
  return out;
}

export function recordLookup(lemma: string, snap: VocabItem['snap'], ctx: VocabCtx | null, add: boolean) {
  const now = Date.now();
  let it = vocab[lemma];
  if (!it) {
    if (!add) return;
    it = vocab[lemma] = { addedAt: now, lastAt: now, count: 0, mastered: false, snap, ctx: [] };
  }
  it.count += 1;
  it.lastAt = now;
  if (snap && (snap.zh || snap.p)) it.snap = snap;
  if (ctx && !it.ctx.some((c) => c.a === ctx.a && c.s === ctx.s)) {
    it.ctx.push(ctx);
    if (it.ctx.length > 5) it.ctx.shift();
  }
  write('vocab', vocab);
  emit('vocab');
}

export function addWord(lemma: string, snap: VocabItem['snap'], ctx: VocabCtx | null) {
  const now = Date.now();
  if (hasWord(lemma)) {
    vocab[lemma].mastered = false;
  } else {
    vocab[lemma] = { addedAt: now, lastAt: now, count: 1, mastered: false, snap, ctx: ctx ? [ctx] : [] };
  }
  write('vocab', vocab);
  emit('vocab');
}
/** review records of words removed in this session, so 撤销 (undo) brings the schedule back too */
const removedReview = new Map<string, ReviewRecord>();
export function removeWord(lemma: string): VocabItem | undefined {
  const it = vocab[lemma];
  delete vocab[lemma];
  write('vocab', vocab);
  // The fixed entry stays. Keep "mastered" on it so removing a saved copy does not resurrect a known word.
  if (it?.mastered && builtinKeys.has(lemma)) {
    builtinProgress[lemma] = { mastered: true, updatedAt: Date.now() };
    write('builtin', builtinProgress);
  }
  if (review[lemma]) {
    removedReview.set(lemma, review[lemma]);
    delete review[lemma];
    write('review', review);
  }
  emit('vocab');
  return it;
}
export function restoreWord(lemma: string, it: VocabItem) {
  vocab[lemma] = it;
  write('vocab', vocab);
  const r = removedReview.get(lemma);
  if (r && !review[lemma]) { review[lemma] = r; write('review', review); }
  removedReview.delete(lemma);
  emit('vocab');
}
export function setMastered(lemma: string, v: boolean) {
  if (vocab[lemma]) {
    vocab[lemma].mastered = v;
    write('vocab', vocab);
  } else if (builtinKeys.has(lemma)) {
    builtinProgress[lemma] = { mastered: v, updatedAt: Date.now() };
    write('builtin', builtinProgress);
  } else return;
  emit('vocab');
}

// ---------- review (生词复习) ----------
export const getReview = () => review;
export const today = () => dayKey(Date.now());
export const getDue = (f: ReviewFilter = {}): DueInfo => dueToday(getReviewVocab(f), review, today(), f);
/** Grade one card (0 忘了 … 3 简单) and store the new schedule. Built-in words can be graded too. */
export function gradeWord(lemma: string, g: Grade): ReviewRecord | undefined {
  if (!vocab[lemma] && !builtinKeys.has(lemma)) return undefined;
  const now = Date.now();
  review[lemma] = schedule(review[lemma], g, now, dayKey(now));
  write('review', review);
  emit('review');
  return review[lemma];
}

// ---------- 难度自测 (level self-test) ----------
/** all results, oldest first */
export const getLevelResults = () => levelTest;
export const getLatestLevel = (): LevelResult | undefined => levelTest.at(-1);
export function addLevelResult(r: LevelResult) {
  levelTest = mergeResults(levelTest, [r]).list;
  write('levelTest', levelTest);
  emit('levelTest');
}
export const getSuggestion = (): Suggestion => suggest(getLatestLevel(), progress, vocab, Date.now());

// ---------- backup ----------
function builtinForExport(): BuiltinProgressMap {
  const out: BuiltinProgressMap = {};
  for (const [k, p] of Object.entries(builtinProgress)) {
    if (builtinReady && !builtinKeys.has(k)) continue;
    out[k] = p;
  }
  return out;
}

/** One JSON file: reading history + vocab book + review + level-test results + lyrics + built-in progress (+ settings). */
export const exportBackup = (): Backup<Settings> => makeBackup(
  progress,
  vocab,
  settings,
  new Date(),
  review,
  levelTest,
  { v: 1, songs: getSongs() },
  builtinForExport(),
  builtinReady ? [...builtinKeys] : Object.keys(review),
);
export const parseBackup = (text: string): ParsedBackup => parseBackupText(text);

/** Import always merges (never replaces): local-only words, history, songs and built-in progress stay.
 *  Settings in the file are ignored (they are device preferences).
 *  A standalone lyrics file only merges songs (same id is overwritten; other songs stay) and does not write the other stores.
 *  Lyrics are applied first so a storage-quota error leaves the other stores untouched. */
export function importBackup(b: ParsedBackup): { wordsAdded: number; historyAdded: number; historyUpdated: number; reviewAdded: number; reviewUpdated: number; levelTestAdded: number; lyricsAdded: number; lyricsUpdated: number; lyricsUnchanged: number; lyricsSkipped: number; builtinAdded: number; builtinUpdated: number } {
  if (b.lyricsFile) {
    const r = importSongs({ songs: b.lyrics.songs, invalid: b.lyricsInvalid, total: b.lyrics.songs.length + b.lyricsInvalid.length, duplicates: 0 });
    return { wordsAdded: 0, historyAdded: 0, historyUpdated: 0, reviewAdded: 0, reviewUpdated: 0, levelTestAdded: 0, lyricsAdded: r.added, lyricsUpdated: r.updated, lyricsUnchanged: r.unchanged, lyricsSkipped: r.skipped, builtinAdded: 0, builtinUpdated: 0 };
  }
  const lyricStats = b.hasLyrics ? importBackupSongs(b.lyrics.songs) : { added: 0, updated: 0, unchanged: 0 };
  const v = mergeVocab(vocab, b.vocab);
  const lt = mergeResults(levelTest, b.levelTest ?? []);
  const bp = b.hasBuiltin ? mergeBuiltinProgress(builtinProgress, b.builtin, builtinReady ? builtinKeys : null) : { map: builtinProgress, added: 0, updated: 0 };
  const allow: Record<string, unknown> = { ...v.map };
  if (builtinReady) for (const k of builtinKeys) allow[k] = allow[k] ?? 1;
  else {
    for (const k of Object.keys(review)) allow[k] = 1;
    for (const k of Object.keys(b.review)) allow[k] = 1;
    for (const k of Object.keys(bp.map)) allow[k] = 1;
  }
  for (const k of Object.keys(b.builtin)) if (!builtinReady || builtinKeys.has(k)) allow[k] = allow[k] ?? 1;
  levelTest = lt.list;
  write('levelTest', levelTest);
  const p = mergeProgress(progress, b.history);
  const r = mergeReview(review, pruneReview(b.review ?? {}, allow));
  vocab = v.map;
  progress = p.map;
  builtinProgress = bp.map;
  review = pruneReview(r.map, allow);
  write('vocab', vocab);
  write('progress', progress);
  write('builtin', builtinProgress);
  write('review', review);
  emit('all');
  return { wordsAdded: v.added, historyAdded: p.added, historyUpdated: p.updated, reviewAdded: r.added, reviewUpdated: r.updated, levelTestAdded: lt.added, lyricsAdded: lyricStats.added, lyricsUpdated: lyricStats.updated, lyricsUnchanged: lyricStats.unchanged, lyricsSkipped: 0, builtinAdded: bp.added, builtinUpdated: bp.updated };
}

export const STORAGE_WARN_BYTES = 4 * 1024 * 1024;
export function storageUsage(): number {
  let n = 0;
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)!;
    if (k.startsWith(PREFIX)) n += (k.length + (localStorage.getItem(k)?.length ?? 0)) * 2;
  }
  return n;
}

// ---------- appearance ----------
const mq = window.matchMedia('(prefers-color-scheme: dark)');
export function applyAppearance() {
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && mq.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.fs = String(settings.fontSize);
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', dark ? 'dark' : 'light');
}
mq.addEventListener('change', () => settings.theme === 'system' && applyAppearance());
