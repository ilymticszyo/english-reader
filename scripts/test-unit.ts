// Unit tests for the reading history (+ 歌词 lyrics import / merge / level estimate, src/shared/lyrics.ts)
// Unit tests for the reading history (阅读记录) storage, migration, merge and backup file format (src/shared/history.ts)
// the vocabulary review scheduler (生词复习, src/shared/review.ts) and the level self-test (难度自测, src/shared/leveltest.ts).
//   npm run test:unit
import { deepStrictEqual as eq, ok, throws } from 'node:assert/strict';
import { BACKUP_SCHEMA, PROGRESS_SCHEMA, applyPatch, makeBackup, mergeEntry, mergeProgress, mergeVocab, migrateEntry, migrateProgress, parseBackupText, readCounts } from '../src/shared/history.ts';
import { mergeBuiltinProgress, normalizeBuiltinProgress } from '../src/shared/builtin.ts';
import type { ProgressMap, VocabItem } from '../src/shared/history.ts';
import { EASE_MAX, EASE_MIN, EASE_START, MAX_INTERVAL, NEW_PER_DAY, addDays, dayKey, daysBetween, dueToday, fmtInterval, isDue, matchesFilter, mergeRecord, mergeReview, nextInterval, normalizeRecord, normalizeReview, poolOf, pruneReview, schedule } from '../src/shared/review.ts';
import type { Grade, ReviewMap, ReviewRecord } from '../src/shared/review.ts';
import { BANDS, BAND_PASS, DOWN_RATE, MAX_RESULTS, MIN_READ, PSEUDO_N, READ_PASS, RETAKE_DAYS, RETAKE_READ, UP_RATE, UP_READ, VOCAB_PER_BAND, correct, estimateOf, levelStats, makePlan, mergeResults, normalizeResult, normalizeResults, readingLevel, rng, scoreTest, suggest, vocabLevel, vocabSize } from '../src/shared/leveltest.ts';
import type { Answers, LevelTestData, TestPlan } from '../src/shared/leveltest.ts';
import { COVERAGE_NEED, LIMITS, LyricsFormatError, estimateLevel, filterSongs, flatLines, hashId, isSongKey, lineCountOf, lyricCandidates, mergeBackupSongs, mergeSongs, normalizeStore, parseLyricsFile, songHref, songIdOf, songKey, validateSong, wordCountOf } from '../src/shared/lyrics.ts';
import type { Song, SongInput } from '../src/shared/lyrics.ts';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let n = 0, fails = 0;
const t = (name: string, fn: () => void) => {
  n++;
  try { fn(); } catch (e) { fails++; console.log(`  ✗ ${name}\n    ${(e as Error).message.split('\n').join('\n    ')}`); }
};
const W = (o: Partial<VocabItem> = {}): VocabItem => ({ addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: { zh: 'x' }, ctx: [], ...o });

// ---- schema versions
t('schema versions: progress 2, backup 5', () => { eq(PROGRESS_SCHEMA, 2); eq(BACKUP_SCHEMA, 5); });

// ---- migration (progress schema 1 → 2)
const v1: Record<string, unknown> = {
  'b1-001': { status: 'read', scroll: 1, updatedAt: 1000 },
  'b1-002': { status: 'reading', scroll: 0.4, updatedAt: 2000 },
  'b2-010': { status: 'unread', scroll: 0, updatedAt: 3000 },
  'cl-005': { status: 'read', scroll: 1, updatedAt: 4000, extra: 'kept' },
};
t('migration keeps every entry, status, scroll and updatedAt', () => {
  const m = migrateProgress(v1);
  eq(Object.keys(m), Object.keys(v1));
  for (const [id, old] of Object.entries(v1) as [string, any][]) { eq(m[id].status, old.status); eq(m[id].scroll, old.scroll); eq(m[id].updatedAt, old.updatedAt); }
});
t('migration adds readAt (= updatedAt) to read entries only', () => {
  const m = migrateProgress(v1);
  eq(m['b1-001'].readAt, 1000);
  eq(m['cl-005'].readAt, 4000);
  ok(!('readAt' in m['b1-002']) && !('readAt' in m['b2-010']));
});
t('migration keeps unknown extra fields', () => eq((migrateProgress(v1)['cl-005'] as any).extra, 'kept'));
t('migration is idempotent', () => { const m = migrateProgress(v1); eq(migrateProgress(m), m); });
t('migration keeps an existing readAt', () => eq(migrateEntry({ status: 'read', scroll: 1, updatedAt: 9, readAt: 5 })!.readAt, 5));
t('migration repairs partial entries instead of dropping them', () => {
  eq(migrateEntry({ scroll: 1 }), { scroll: 1, status: 'read', updatedAt: 0, readAt: 0 });
  eq(migrateEntry({ scroll: 0.3 })!.status, 'reading');
  eq(migrateEntry({ status: 'bogus' })!.status, 'unread');
  eq(migrateEntry({ status: 'reading', scroll: 7 })!.scroll, 1);
  eq(migrateEntry('read')!.status, 'read');
});
t('migration drops only junk values', () => { eq(Object.keys(migrateProgress({ a: null, b: 5, c: [], d: { status: 'read' } })), ['d']); eq(migrateProgress(null), {}); eq(migrateProgress('x'), {}); });

// ---- status changes (auto-mark at bottom, manual mark / unmark)
t('marking read sets readAt', () => { const p = applyPatch(undefined, { status: 'read', scroll: 1 }, 50); eq(p, { status: 'read', scroll: 1, updatedAt: 50, readAt: 50 }); });
t('scrolling a read article keeps the first readAt', () => { const p = applyPatch({ status: 'read', scroll: 1, updatedAt: 50, readAt: 50 }, { scroll: 0.995 }, 80); eq(p.readAt, 50); eq(p.updatedAt, 80); eq(p.status, 'read'); });
t('unmarking removes readAt', () => { const p = applyPatch({ status: 'read', scroll: 1, updatedAt: 50, readAt: 50 }, { status: 'unread', scroll: 0 }, 90); ok(!('readAt' in p)); eq(p.status, 'unread'); });
t('re-marking after unmark gets a new readAt', () => eq(applyPatch({ status: 'unread', scroll: 0, updatedAt: 90 }, { status: 'read', scroll: 1 }, 120).readAt, 120));
t('opening an unread article → reading, position saved', () => { const p = applyPatch(applyPatch(undefined, { status: 'reading', scroll: 0 }, 1), { scroll: 0.42 }, 2); eq([p.status, p.scroll], ['reading', 0.42]); });

// ---- merge
t('merge: newer change wins (unmark on another device sticks)', () => {
  const m = mergeEntry({ status: 'read', scroll: 1, updatedAt: 10, readAt: 10 }, { status: 'unread', scroll: 0, updatedAt: 20 });
  eq(m, { status: 'unread', scroll: 0, updatedAt: 20 });
});
t('merge: older incoming change does not downgrade', () => eq(mergeEntry({ status: 'read', scroll: 1, updatedAt: 30, readAt: 30 }, { status: 'reading', scroll: 0.5, updatedAt: 20 }).status, 'read'));
t('merge: tie → further status wins, then further scroll', () => {
  eq(mergeEntry({ status: 'reading', scroll: 0.5, updatedAt: 5 }, { status: 'read', scroll: 1, updatedAt: 5, readAt: 5 }).status, 'read');
  eq(mergeEntry({ status: 'reading', scroll: 0.2, updatedAt: 5 }, { status: 'reading', scroll: 0.6, updatedAt: 5 }).scroll, 0.6);
});
t('merge: both read → earliest readAt kept', () => eq(mergeEntry({ status: 'read', scroll: 1, updatedAt: 40, readAt: 40 }, { status: 'read', scroll: 1, updatedAt: 30, readAt: 12 }).readAt, 12));
t('merge: is commutative', () => {
  const a = { status: 'read' as const, scroll: 1, updatedAt: 40, readAt: 33 }, b = { status: 'reading' as const, scroll: 0.3, updatedAt: 40 };
  eq(mergeEntry(a, b), mergeEntry(b, a));
});
t('mergeProgress: union, local-only kept, counts added/updated', () => {
  const local: ProgressMap = { 'b1-001': { status: 'read', scroll: 1, updatedAt: 10, readAt: 10 }, 'b1-002': { status: 'reading', scroll: 0.3, updatedAt: 10 } };
  const inc: ProgressMap = { 'b1-002': { status: 'read', scroll: 1, updatedAt: 20, readAt: 20 }, 'cl-001': { status: 'read', scroll: 1, updatedAt: 5, readAt: 5 }, 'b1-001': { status: 'unread', scroll: 0, updatedAt: 1 } };
  const r = mergeProgress(local, inc);
  eq(Object.keys(r.map).sort(), ['b1-001', 'b1-002', 'cl-001']);
  eq(r.map['b1-001'].status, 'read');
  eq(r.map['b1-002'].status, 'read');
  eq([r.added, r.updated], [1, 1]);
  eq(local['b1-002'].status, 'reading'); // inputs untouched
});
t('mergeProgress: merging the same data twice changes nothing', () => {
  const a: ProgressMap = { x: { status: 'read', scroll: 1, updatedAt: 3, readAt: 3 } };
  const r = mergeProgress(a, a);
  eq(r.map, a);
  eq([r.added, r.updated], [0, 0]);
});
t('mergeVocab: keeps local-only words, adds missing, combines counts/contexts', () => {
  const ctx = (s: string) => ({ a: 'b1-001', v: 1, p: 0, s, form: 'x', at: 1 });
  const r = mergeVocab({ go: W({ count: 2, ctx: [ctx('A')] }), zebra: W() }, { go: W({ count: 5, addedAt: 0, lastAt: 9, ctx: [ctx('A'), ctx('B')] }), cat: W() });
  eq(Object.keys(r.map).sort(), ['cat', 'go', 'zebra']);
  eq([r.map.go.count, r.map.go.addedAt, r.map.go.lastAt, r.map.go.ctx.length], [5, 0, 9, 2]);
  eq(r.added, 1);
});
t('mergeVocab: mastered only if mastered on both sides', () => eq(mergeVocab({ a: W({ mastered: true }) }, { a: W({ mastered: false }) }).map.a.mastered, false));

// ---- backup file
const vocab = { go: W() };
const hist: ProgressMap = { 'b1-001': { status: 'read', scroll: 1, updatedAt: 10, readAt: 10 } };
t('export: one file with schema version, history and vocab', () => {
  const b = makeBackup(hist, vocab, { theme: 'dark' }, new Date(0));
  eq(b, { schema: 5, app: 'english-reader', exportedAt: '1970-01-01T00:00:00.000Z', history: hist, vocab, review: {}, levelTest: [], lyrics: { v: 1, songs: [] }, builtin: {}, settings: { theme: 'dark' } });
});
t('export → import round-trip is lossless', () => {
  const p = parseBackupText(JSON.stringify(makeBackup(hist, vocab, {})));
  eq(p.history, hist); eq(p.vocab, vocab); eq(p.fileSchema, 5); ok(p.hasHistory); ok(p.hasReview); eq(p.review, {}); ok(p.hasLevelTest); eq(p.levelTest, []); ok(p.hasLyrics); eq(p.lyrics.songs, []); ok(p.hasBuiltin); eq(p.builtin, {});
});
t('import: schema-1 file with progress → history (migrated)', () => {
  const p = parseBackupText(JSON.stringify({ schema: 1, app: 'english-reader', exportedAt: 'x', settings: {}, progress: { 'b2-001': { status: 'read', scroll: 1, updatedAt: 7 } }, vocab }));
  eq(p.fileSchema, 1); eq(p.history['b2-001'].readAt, 7); ok(p.hasHistory);
});
t('import: old vocab-only file (schema 1, no progress)', () => {
  const p = parseBackupText(JSON.stringify({ schema: 1, app: 'english-reader', exportedAt: '2026-01-01T00:00:00Z', vocab }));
  eq(p.vocab, vocab); eq(p.history, {}); ok(!p.hasHistory); eq(p.fileSchema, 1);
});
t('import: bare { vocab } and bare vocab map (no app / schema field)', () => {
  eq(parseBackupText(JSON.stringify({ vocab })).vocab, vocab);
  const p = parseBackupText(JSON.stringify(vocab));
  eq(p.vocab, vocab); eq(p.fileSchema, 0); ok(!p.hasHistory);
});
t('import: vocab items with missing fields are repaired', () => eq(parseBackupText(JSON.stringify({ vocab: { a: { addedAt: 3, ctx: [] } } })).vocab.a, { addedAt: 3, lastAt: 3, count: 1, mastered: false, snap: {}, ctx: [] }));
t('import: rejects future schema, foreign files, bad JSON, missing vocab', () => {
  throws(() => parseBackupText(JSON.stringify({ schema: 6, app: 'english-reader', vocab })), /schema 版本（6）/);
  throws(() => parseBackupText(JSON.stringify({ app: 'other', vocab })), /不是本应用/);
  throws(() => parseBackupText('{"hello": 1}'), /不是本应用/);
  throws(() => parseBackupText('nope'), /JSON/);
  throws(() => parseBackupText(JSON.stringify({ schema: 2, app: 'english-reader' })), /vocab/);
  throws(() => parseBackupText(JSON.stringify({ app: 'english-reader', vocab })), /schema/);
});
t('import of an old vocab-only file merges without touching history', () => {
  const p = parseBackupText(JSON.stringify({ schema: 1, app: 'english-reader', vocab: { cat: W() } }));
  const h = mergeProgress(hist, p.history), v = mergeVocab(vocab, p.vocab);
  eq(h.map, hist); eq(Object.keys(v.map).sort(), ['cat', 'go']);
});

// ---- progress lines
t('readCounts: one line per pool, only ids in the pool count', () => {
  const prog: ProgressMap = { 'b1-001': { status: 'read', scroll: 1, updatedAt: 1 }, 'b1-002': { status: 'reading', scroll: 0.5, updatedAt: 1 }, 'cl-001': { status: 'read', scroll: 1, updatedAt: 1 }, 'zz-gone': { status: 'read', scroll: 1, updatedAt: 1 } };
  eq(readCounts(prog, { B1: ['b1-001', 'b1-002', 'b1-003'], B2: ['b2-001'], C1: [], classics: ['cl-001', 'cl-002'] }), { B1: { read: 1, total: 3 }, B2: { read: 0, total: 1 }, C1: { read: 0, total: 0 }, classics: { read: 1, total: 2 } });
});

// ======================================================= vocabulary review (生词复习)
const R = (o: Partial<ReviewRecord> = {}): ReviewRecord => ({ due: '2026-11-21', interval: 0, ease: 2.5, reps: 0, lapses: 0, lastGrade: 0, updatedAt: 1, ...o });
const NOW = Date.parse('2026-11-21T04:00:00Z'); // 12:00 in Asia/Shanghai
const TODAY = '2026-11-21';
const chain = (gs: Grade[], start?: ReviewRecord) => {
  let r = start, day = TODAY, now = NOW;
  for (const g of gs) { r = schedule(r, g, now, day); day = r.due > day ? r.due : day; now += 864e5; }
  return r!;
};

// ---- timezone-safe "today"
t('dayKey: local calendar day for the given zone offset', () => {
  const ts = Date.parse('2026-11-21T16:30:00Z');
  eq(dayKey(ts, -480), '2026-11-22'); // Asia/Shanghai (UTC+8): already 00:30 next day
  eq(dayKey(ts, 300), '2026-11-21'); // New York (UTC−5): 11:30
  eq(dayKey(ts, 0), '2026-11-21');
  eq(dayKey(Date.parse('2026-11-21T15:59:59Z'), -480), '2026-11-21'); // 23:59:59 local
  eq(dayKey(Date.parse('2026-11-21T16:00:00Z'), -480), '2026-11-22'); // local midnight
});
t('dayKey: half-hour zones and the date line', () => {
  eq(dayKey(Date.parse('2026-11-21T18:45:00Z'), -330), '2026-11-22'); // India UTC+5:30 → 00:15
  eq(dayKey(Date.parse('2026-11-21T10:30:00Z'), -840), '2026-11-22'); // Kiribati UTC+14
  eq(dayKey(Date.parse('2026-11-21T10:30:00Z'), 660), '2026-11-20'); // Niue UTC−11
});
t('addDays / daysBetween: month, year, leap day and DST weekends (UTC arithmetic)', () => {
  eq(addDays('2026-11-30', 1), '2026-12-01');
  eq(addDays('2026-12-31', 1), '2027-01-01');
  eq(addDays('2028-02-28', 1), '2028-02-29');
  eq(addDays('2027-03-13', 1), '2027-03-14'); // US DST starts 2027-03-14
  eq(addDays('2027-10-30', 2), '2027-11-01'); // EU DST ends 2027-10-31
  eq(addDays('2026-11-21', 0), '2026-11-21');
  eq(addDays('2026-11-21', -21), '2026-10-31');
  eq(daysBetween('2026-11-21', '2027-11-21'), 365);
  eq(daysBetween('2027-03-13', '2027-03-15'), 2);
});
t('isDue: due today or earlier, not tomorrow', () => {
  ok(isDue(R({ due: TODAY }), TODAY)); ok(isDue(R({ due: '2026-11-01' }), TODAY)); ok(!isDue(R({ due: '2026-11-22' }), TODAY));
});

// ---- intervals
t('new card: 忘了 0 (again today) · 模糊 1 · 记得 1 · 简单 4 days', () => eq(([0, 1, 2, 3] as Grade[]).map((g) => nextInterval(undefined, g)), [0, 1, 1, 4]));
t('second success: 模糊 2 · 记得 3 · 简单 6 days', () => eq(([1, 2, 3] as Grade[]).map((g) => nextInterval(R({ reps: 1, interval: 1 }), g)), [2, 3, 6]));
t('mature card: 模糊 ×1.2, 记得 ×ease, 简单 ×ease×1.3 (always ≥ previous + 1)', () => {
  const r = R({ reps: 3, interval: 10, ease: 2.5 });
  eq(nextInterval(r, 1), 12); // ease 2.35 not used; ×1.2
  eq(nextInterval(r, 2), 25);
  eq(nextInterval(r, 3), Math.round(10 * 2.65 * 1.3)); // 34
  eq(nextInterval(R({ reps: 3, interval: 2, ease: 1.3 }), 1), 3); // round(2.4)=2 → at least prev + 1
});
t('schedule: new card graded 记得 → due tomorrow, reps 1, firstDay today', () => {
  const r = schedule(undefined, 2, NOW, TODAY);
  eq(r, { due: '2026-11-22', interval: 1, ease: 2.5, reps: 1, lapses: 0, lastGrade: 2, updatedAt: NOW, firstDay: TODAY });
});
t('schedule: 记得 ×4 grows 1 → 3 → 8 → 20 days', () => {
  const ivs: number[] = [];
  let r: ReviewRecord | undefined;
  for (let i = 0; i < 4; i++) { r = schedule(r, 2, NOW, TODAY); ivs.push(r.interval); }
  eq(ivs, [1, 3, 8, 20]);
});
t('schedule: due = today + interval, computed from the review day (not the old due day)', () => {
  const late = schedule(R({ due: '2026-11-01', reps: 2, interval: 4 }), 2, NOW, TODAY); // reviewed 20 days late
  eq(late.interval, 10); eq(late.due, addDays(TODAY, 10));
});
t('schedule: interval capped at 365 days', () => {
  eq(nextInterval(R({ reps: 9, interval: 300, ease: 3 }), 3), MAX_INTERVAL);
  eq(chain([3, 3, 3, 3, 3, 3, 3, 3, 3, 3]).interval, MAX_INTERVAL);
});
t('schedule: input record is not mutated', () => { const r = R({ reps: 2, interval: 3 }); const c = { ...r }; schedule(r, 0, NOW, TODAY); eq(r, c); });

// ---- ease bounds
t('ease: 忘了 −0.2, 模糊 −0.15, 记得 ±0, 简单 +0.15', () => eq(([0, 1, 2, 3] as Grade[]).map((g) => schedule(R({ reps: 2, interval: 3 }), g, NOW, TODAY).ease), [2.3, 2.35, 2.5, 2.65]));
t(`ease never below ${EASE_MIN}`, () => { eq(chain([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]).ease, EASE_MIN); eq(chain([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]).ease, EASE_MIN); });
t(`ease never above ${EASE_MAX}`, () => eq(chain([3, 3, 3, 3, 3, 3, 3]).ease, EASE_MAX));
t('ease has no float drift (2 decimals)', () => { const e = chain([3, 1, 3, 1, 0, 3, 2]).ease; eq(e, Math.round(e * 100) / 100); });
t(`new cards start at ease ${EASE_START}`, () => eq(schedule(undefined, 2, NOW, TODAY).ease, EASE_START));

// ---- lapses
t('lapse: 忘了 on a learned card → interval 0, due today, reps reset, lapses +1', () => {
  const r = schedule(R({ reps: 4, interval: 30, ease: 2.5, lapses: 1 }), 0, NOW, TODAY);
  eq([r.interval, r.due, r.reps, r.lapses, r.lastGrade, r.ease], [0, TODAY, 0, 2, 0, 2.3]);
});
t('lapse: relearning restarts at 1 day, then 3 (ease kept lower)', () => {
  const r1 = schedule(schedule(R({ reps: 4, interval: 30 }), 0, NOW, TODAY), 2, NOW, TODAY);
  eq([r1.interval, r1.reps], [1, 1]);
  eq(schedule(r1, 2, NOW, '2026-11-22').interval, 3);
});
t('lapse: 忘了 on a brand-new card is not counted as a lapse', () => eq(schedule(undefined, 0, NOW, TODAY).lapses, 0));
t('lapse: firstDay is kept from the first review', () => eq(schedule(R({ firstDay: '2026-01-01', reps: 2, interval: 5 }), 0, NOW, TODAY).firstDay, '2026-01-01'));

// ---- due computation, new-card limit, filters
const V = (o: Partial<VocabItem> = {}): VocabItem => W({ ctx: [], ...o });
const ctxOf = (a: string) => ({ a, v: 1, p: 0, s: 'x', form: 'x', at: 1 });
t('dueToday: due reviews (oldest first) + new words (oldest saved first); mastered, future and orphans skipped', () => {
  const vocab = { a: V({ addedAt: 3 }), b: V({ addedAt: 1 }), c: V(), d: V(), e: V({ mastered: true }), f: V() };
  const review: ReviewMap = { c: R({ due: '2026-11-20', reps: 2 }), d: R({ due: '2026-11-22', reps: 2 }), f: R({ due: '2026-11-01', reps: 1 }), gone: R({ due: '2026-01-01' }) };
  const d = dueToday(vocab, review, TODAY);
  eq(d.review, ['f', 'c']); eq(d.fresh, ['b', 'a']); eq(d.total, 4); eq(d.freshLeft, 0);
});
t('dueToday: "today" is the local day passed in — a card due 11-22 is due in Shanghai at 00:30 but not yet in New York', () => {
  const vocab = { x: V() }, review = { x: R({ due: '2026-11-22', reps: 1, interval: 1 }) };
  const ts = Date.parse('2026-11-21T16:30:00Z');
  eq(dueToday(vocab, review, dayKey(ts, -480)).total, 1);
  eq(dueToday(vocab, review, dayKey(ts, 300)).total, 0);
});
t(`dueToday: at most ${NEW_PER_DAY} new words a day, counting new words already started today`, () => {
  const vocab: Record<string, VocabItem> = {};
  for (let i = 0; i < 30; i++) vocab['w' + String(i).padStart(2, '0')] = V({ addedAt: i });
  eq(dueToday(vocab, {}, TODAY).fresh.length, NEW_PER_DAY);
  eq(dueToday(vocab, {}, TODAY).freshLeft, 10);
  const started: ReviewMap = {};
  for (let i = 0; i < 5; i++) started['w' + String(i).padStart(2, '0')] = R({ due: '2026-11-22', reps: 1, interval: 1, firstDay: TODAY });
  const d = dueToday(vocab, started, TODAY);
  eq(d.fresh.length, 15); eq(d.fresh[0], 'w05'); eq(d.review.length, 0);
  eq(dueToday(vocab, started, '2026-11-22').fresh.length, 20); // a new day, a new quota
  eq(dueToday(vocab, started, '2026-11-22').review.length, 5);
});
t('dueToday: a new card graded 忘了 stays due today (counted as a review)', () => {
  const r = schedule(undefined, 0, NOW, TODAY);
  eq(dueToday({ x: V() }, { x: r }, TODAY), { review: ['x'], fresh: [], freshLeft: 0, total: 1 });
});
t('grading 记得 removes the card from today and brings it back tomorrow', () => {
  const vocab = { x: V() };
  const r = schedule(undefined, 2, NOW, TODAY);
  eq(dueToday(vocab, { x: r }, TODAY).total, 0);
  eq(dueToday(vocab, { x: r }, '2026-11-22').review, ['x']);
});
t('poolOf: article id → pool', () => eq(['b1-001', 'b2-100', 'c1-050', 'cl-007', 'zz-1'].map(poolOf), ['B1', 'B2', 'C1', 'classics', '']));
t('filters: pool (any saved sentence), CEFR (word level, "-" = none), article; AND-combined', () => {
  const w = V({ snap: { cefr: 'B2' }, ctx: [ctxOf('b1-002'), ctxOf('cl-010')] });
  const none = V({ snap: {}, ctx: [ctxOf('c1-001')] });
  ok(matchesFilter(w, {})); ok(matchesFilter(w, { pool: 'B1' })); ok(matchesFilter(w, { pool: 'classics' })); ok(!matchesFilter(w, { pool: 'C1' }));
  ok(matchesFilter(w, { cefr: 'B2' })); ok(!matchesFilter(w, { cefr: 'C1' })); ok(!matchesFilter(w, { cefr: '-' })); ok(matchesFilter(none, { cefr: '-' }));
  ok(matchesFilter(w, { article: 'cl-010' })); ok(!matchesFilter(w, { article: 'b1-003' }));
  ok(matchesFilter(w, { pool: 'B1', cefr: 'B2', article: 'b1-002' })); ok(!matchesFilter(w, { pool: 'B1', cefr: 'C1' }));
  ok(!matchesFilter(V({ ctx: [] }), { pool: 'B1' })); // a word without saved sentences has no source
});
t('dueToday with a filter only counts matching words', () => {
  const vocab = { a: V({ snap: { cefr: 'B1' }, ctx: [ctxOf('b1-001')] }), b: V({ snap: { cefr: 'C1' }, ctx: [ctxOf('cl-001')] }) };
  eq(dueToday(vocab, {}, TODAY, { pool: 'classics' }).fresh, ['b']);
  eq(dueToday(vocab, {}, TODAY, { cefr: 'B1' }).fresh, ['a']);
  eq(dueToday(vocab, {}, TODAY, { article: 'b1-001', cefr: 'C1' }).total, 0);
});
t('fmtInterval', () => eq([0, 1, 5, 60, 365].map(fmtInterval), ['今天', '1 天', '5 天', '2 个月', '1 年']));

// ---- review storage: normalize, merge, prune
t('normalizeRecord: repairs fields, clamps ease, converts a timestamp due, drops junk', () => {
  eq(normalizeRecord({ due: '2026-11-21', ease: 9, interval: 2.6, reps: -1, lastGrade: 7 }), { due: '2026-11-21', interval: 3, ease: EASE_MAX, reps: 0, lapses: 0, lastGrade: 0, updatedAt: 0 });
  eq(normalizeRecord({ due: Date.parse('2026-11-21T12:00:00Z') })!.due.length, 10);
  eq(normalizeRecord({ due: 'tomorrow' }), null); eq(normalizeRecord(null), null); eq(normalizeRecord([1]), null);
  eq(Object.keys(normalizeReview({ a: R(), b: { due: 'x' }, c: 5 })), ['a']); eq(normalizeReview('x'), {});
});
t('mergeRecord: newer updatedAt wins; tie → more reps (commutative)', () => {
  const a = R({ updatedAt: 10, reps: 1 }), b = R({ updatedAt: 20, reps: 0, due: '2026-11-21' });
  eq(mergeRecord(a, b), b); eq(mergeRecord(b, a), b);
  const c = R({ updatedAt: 5, reps: 3 }), d = R({ updatedAt: 5, reps: 1 });
  eq(mergeRecord(c, d), c); eq(mergeRecord(d, c), c);
});
t('mergeReview: union, local-only kept, counts added / updated, idempotent', () => {
  const local: ReviewMap = { go: R({ updatedAt: 10, reps: 2 }), cat: R({ updatedAt: 50 }) };
  const inc: ReviewMap = { go: R({ updatedAt: 30, reps: 3, due: '2026-12-01' }), cat: R({ updatedAt: 40, reps: 9 }), dog: R() };
  const r = mergeReview(local, inc);
  eq(Object.keys(r.map).sort(), ['cat', 'dog', 'go']); eq(r.map.go.reps, 3); eq(r.map.cat.reps, 0); eq([r.added, r.updated], [1, 1]);
  eq(local.go.reps, 2);
  const again = mergeReview(r.map, r.map); eq(again.map, r.map); eq([again.added, again.updated], [0, 0]);
});
t('pruneReview: drops records of words not in the vocab book', () => eq(Object.keys(pruneReview({ go: R(), gone: R() }, { go: W() })), ['go']));

// ---- backup schema 3
const rev: ReviewMap = { go: R({ due: '2026-11-25', interval: 4, reps: 2, updatedAt: 99 }) };
t('export (schema 5): review included, orphan records left out, built-in words kept', () => {
  const b = makeBackup(hist, vocab, {}, new Date(0), { ...rev, gone: R(), apple: R({ due: '2026-12-01' }) }, [], { v: 1, songs: [] }, {}, ['apple']);
  eq(b.schema, 5); eq(b.review.go, rev.go); ok(b.review.apple); ok(!b.review.gone);
});
t('export → import round-trip keeps the review data', () => {
  const p = parseBackupText(JSON.stringify(makeBackup(hist, vocab, {}, new Date(), rev)));
  eq(p.review, rev); ok(p.hasReview); eq(p.fileSchema, 5);
});
t('import schema 2 (no review): history + vocab merge, review untouched', () => {
  const p = parseBackupText(JSON.stringify({ schema: 2, app: 'english-reader', exportedAt: 'x', history: hist, vocab: { cat: W() }, settings: {} }));
  ok(!p.hasReview); eq(p.review, {}); eq(p.fileSchema, 2);
  eq(mergeReview(rev, p.review).map, rev);
  eq(Object.keys(mergeVocab(vocab, p.vocab).map).sort(), ['cat', 'go']);
});
t('import schema 1 / bare vocab files: no review, still merge', () => {
  for (const f of [{ schema: 1, app: 'english-reader', vocab: { cat: W() } }, { vocab: { cat: W() } }, { cat: W() }]) {
    const p = parseBackupText(JSON.stringify(f));
    ok(!p.hasReview); eq(p.review, {}); ok('cat' in p.vocab);
  }
});
t('import schema 2 file that happens to carry a review field ignores it (not part of that format)', () => ok(!parseBackupText(JSON.stringify({ schema: 2, app: 'english-reader', vocab, review: rev })).hasReview));
t('import schema 3: bad review records dropped, good ones kept', () => {
  const p = parseBackupText(JSON.stringify({ schema: 3, app: 'english-reader', vocab, history: {}, review: { go: rev.go, bad: { due: 7e99 }, junk: 'x' } }));
  eq(p.review, rev);
});
t('import schema 3 merge: newest updatedAt wins per word', () => {
  const local: ReviewMap = { go: R({ updatedAt: 200, reps: 5, due: '2027-01-01' }) };
  const p = parseBackupText(JSON.stringify(makeBackup(hist, vocab, {}, new Date(), rev)));
  eq(mergeReview(local, p.review).map.go.reps, 5); // local is newer
  eq(mergeReview({ go: R({ updatedAt: 1 }) }, p.review).map.go, rev.go); // file is newer
});


// ======================================================= level self-test (难度自测)
{
const DATA: LevelTestData = {
  schema: 1,
  bands: Object.fromEntries(BANDS.map((b) => [b, Array.from({ length: 30 }, (_, i) => ({ w: `${b.toLowerCase()}w${i}`, zh: `义${i}` }))])) as LevelTestData['bands'],
  bandSizes: { A1: 1000, A2: 1000, B1: 2000, B2: 2000, C1: 1000, C2: 1000 },
  pseudo: Array.from({ length: 40 }, (_, i) => `pseudo${i}`),
  passages: (['B1', 'B2', 'C1'] as const).flatMap((lv) => [1, 2].map((k) => ({ id: `${lv}-${k}`, level: lv, article: `${lv.toLowerCase()}-00${k}`, title: 't', paras: [0], text: ['x'], questions: [0, 1, 2].map((q) => ({ q: `q${q}`, options: ['right', 'w1', 'w2', 'w3'], answer: 0 })) }))),
};
const plan = makePlan(DATA, 42);
/** answer pattern: per band the share of real words answered "认识", the number of pseudo-words answered "认识", reading correct per level */
const answer = (pl: TestPlan, yesShare: Partial<Record<string, number>>, pseudoYes: number, readCorrect: Partial<Record<string, number>>): Answers => {
  const vocab: Record<string, boolean> = {};
  const seen: Record<string, number> = {};
  let py = 0;
  for (const it of pl.vocab) {
    if (it.band === 'pseudo') { vocab[it.w] = py++ < pseudoYes; continue; }
    seen[it.band] = (seen[it.band] ?? 0) + 1;
    vocab[it.w] = seen[it.band] <= Math.round((yesShare[it.band] ?? 0) * VOCAB_PER_BAND);
  }
  const reading = pl.reading.map((ri) => ri.questions.map((q, j) => (j < (readCorrect[ri.passage.level] ?? 0) ? q.answer : (q.answer + 1) % 4)));
  return { vocab, reading };
};
const ALL = { A2: 1, B1: 1, B2: 1, C1: 1, C2: 1 };

// ---- sampling
t('plan: 8 words per band + 12 pseudo-words, one passage per level, 3 questions each', () => {
  eq(plan.vocab.length, VOCAB_PER_BAND * 5 + PSEUDO_N);
  for (const b of BANDS) eq(plan.vocab.filter((x) => x.band === b).length, VOCAB_PER_BAND);
  eq(plan.vocab.filter((x) => x.band === 'pseudo').length, PSEUDO_N);
  eq(plan.reading.map((r) => r.passage.level), ['B1', 'B2', 'C1']);
  ok(plan.reading.every((r) => r.questions.length === 3));
  eq(new Set(plan.vocab.map((x) => x.w)).size, plan.vocab.length);
});
t('plan: same seed → same test (deterministic); different seed → a different sample', () => {
  eq(makePlan(DATA, 42), plan);
  const other = makePlan(DATA, 43);
  ok(other.vocab.map((x) => x.w).join() !== plan.vocab.map((x) => x.w).join());
});
t('plan: options shuffled, answer index follows the correct option', () => {
  for (const r of [...plan.reading, ...makePlan(DATA, 7).reading]) for (const q of r.questions) eq(q.options[q.answer], 'right');
  const positions = new Set<number>();
  for (let s = 1; s < 30; s++) for (const r of makePlan(DATA, s).reading) positions.add(r.questions[0].answer);
  ok(positions.size > 1);
});
t('plan: the sample is mixed (pseudo-words are not all at the end)', () => ok(plan.vocab.slice(0, 20).some((x) => x.band === 'pseudo')));
t('rng: stays in [0, 1) and is reproducible', () => { const a = rng(5), b = rng(5); for (let i = 0; i < 100; i++) { const x = a(); ok(x >= 0 && x < 1); eq(x, b()); } });

// ---- guessing correction
t('correction: (h − f) / (1 − f), clamped', () => {
  eq(correct(1, 0), 1); eq(correct(0.5, 0), 0.5); eq(correct(0.75, 0.5), 0.5); eq(correct(0.25, 0.5), 0); eq(correct(1, 1), 0); ok(Math.abs(correct(0.6, 0.2) - 0.5) < 1e-9);
});
t('scoring: all real words yes, no false alarms → every band 100%, false-alarm 0, reliable', () => {
  const r = scoreTest(plan, answer(plan, ALL, 0, { B1: 3, B2: 3, C1: 3 }), DATA.bandSizes, 1000, 300000);
  for (const b of BANDS) eq(r.vocab.corrected[b], 1);
  eq([r.vocab.falseAlarm, r.reliable, r.score, r.vocab.level, r.reading.level, r.estimate, r.recommended], [0, true, 100, 'C2', 'C1', 'C1+', 'C1']);
  eq(r.vocab.pseudo, { yes: 0, n: PSEUDO_N }); eq(r.unknown, []); eq(r.pseudoYes, []); eq(r.durationMs, 300000); eq(r.seed, 42);
});
t('scoring: saying "认识" to everything (incl. all pseudo-words) scores 0 vocabulary and is flagged unreliable', () => {
  const r = scoreTest(plan, answer(plan, ALL, PSEUDO_N, { B1: 3, B2: 3, C1: 3 }), DATA.bandSizes, 1, 1);
  for (const b of BANDS) eq(r.vocab.corrected[b], 0);
  eq([r.vocab.falseAlarm, r.reliable, r.vocab.level, r.vocab.size], [1, false, 'A1', 0]);
  eq(r.pseudoYes.length, PSEUDO_N);
});
t('scoring: false alarms lower every band (6/8 yes with 3/12 pseudo → 67%)', () => {
  const r = scoreTest(plan, answer(plan, { A2: 0.75, B1: 0.75, B2: 0.75, C1: 0.75, C2: 0.75 }, 3, {}), DATA.bandSizes, 1, 1);
  eq(r.vocab.falseAlarm, 0.25); eq(r.vocab.corrected.B1, 0.67); ok(r.reliable); // exactly at the 25% warning line = still reliable
  ok(!scoreTest(plan, answer(plan, ALL, 4, {}), DATA.bandSizes, 1, 1).reliable);
});
t('scoring: "不认识" words are listed for the result page', () => {
  const r = scoreTest(plan, answer(plan, { A2: 1, B1: 1, B2: 1, C1: 0.5, C2: 0 }, 0, {}), DATA.bandSizes, 1, 1);
  eq(r.unknown.length, 4 + 8); ok(r.unknown.every((w) => /^(c1|c2)w/.test(w)));
});
t('vocabulary size: Σ corrected × band size (+ A1 × A2), rounded to 50', () => {
  eq(vocabSize({ A2: 1, B1: 1, B2: 0.5, C1: 0, C2: 0 }, DATA.bandSizes), 1000 + 1000 + 2000 + 1000);
  eq(vocabSize({ A2: 0, B1: 0, B2: 0, C1: 0, C2: 0 }, DATA.bandSizes), 0);
});

// ---- estimate boundaries
const C = (o: Partial<Record<string, number>>) => ({ A2: 0, B1: 0, B2: 0, C1: 0, C2: 0, ...o }) as Record<'A2' | 'B1' | 'B2' | 'C1' | 'C2', number>;
t('vocab level: pass at exactly 60%, 59% fails; must pass every band from A2 up', () => {
  eq(BAND_PASS, 0.6);
  eq(vocabLevel(C({ A2: 0.6, B1: 0.6 })), 'B1');
  eq(vocabLevel(C({ A2: 0.6, B1: 0.59 })), 'A2');
  eq(vocabLevel(C({ A2: 0.5, B1: 1, B2: 1 })), 'A1');
  eq(vocabLevel(C({ A2: 1, B1: 1, B2: 0.4, C1: 1, C2: 1 })), 'B1');
  eq(vocabLevel(C({ A2: 1, B1: 1, B2: 1, C1: 1, C2: 1 })), 'C2');
});
t('reading level: ≥ 2 of 3 passes, 1 of 3 fails; consecutive from B1', () => {
  eq(READ_PASS, 2);
  eq(readingLevel({ B1: { correct: 2, n: 3 }, B2: { correct: 2, n: 3 }, C1: { correct: 1, n: 3 } }), 'B2');
  eq(readingLevel({ B1: { correct: 1, n: 3 }, B2: { correct: 3, n: 3 }, C1: { correct: 3, n: 3 } }), 'A2');
  eq(readingLevel({ B1: { correct: 3, n: 3 }, B2: { correct: 3, n: 3 }, C1: { correct: 2, n: 3 } }), 'C1');
  eq(readingLevel({}), 'A2');
});
t('estimate = lower of vocab and reading; recommendation clamped to B1…C1', () => {
  eq(estimateOf('B2', 'C1'), { estimate: 'B2', recommended: 'B2' });
  eq(estimateOf('C1', 'B2'), { estimate: 'B2', recommended: 'B2' });
  eq(estimateOf('C1', 'C1'), { estimate: 'C1', recommended: 'C1' });
  eq(estimateOf('C2', 'C1'), { estimate: 'C1+', recommended: 'C1' });
  eq(estimateOf('C2', 'B2'), { estimate: 'B2', recommended: 'B2' });
  eq(estimateOf('A2', 'B1'), { estimate: 'A2', recommended: 'B1' });
  eq(estimateOf('A1', 'A2'), { estimate: 'A2', recommended: 'B1' });
  eq(estimateOf('B1', 'A2'), { estimate: 'A2', recommended: 'B1' });
});
t('estimate: reading ≥ 2 levels above vocab (very cautious answers) → vocab + 1', () => {
  eq(estimateOf('A2', 'C1'), { estimate: 'B1', recommended: 'B1' });
  eq(estimateOf('B1', 'C1'), { estimate: 'B2', recommended: 'B2' });
  eq(estimateOf('A1', 'B2'), { estimate: 'A2', recommended: 'B1' });
});
t('end-to-end scoring → recommendation for typical profiles', () => {
  const rec = (y: Partial<Record<string, number>>, rd: Partial<Record<string, number>>, fa = 0) => scoreTest(plan, answer(plan, y, fa, rd), DATA.bandSizes, 1, 1).recommended;
  eq(rec({ A2: 1, B1: 0.75, B2: 0.25 }, { B1: 3, B2: 1 }), 'B1');
  eq(rec({ A2: 1, B1: 1, B2: 0.75, C1: 0.25 }, { B1: 3, B2: 2, C1: 1 }), 'B2');
  eq(rec({ A2: 1, B1: 1, B2: 1, C1: 0.75, C2: 0.25 }, { B1: 3, B2: 3, C1: 2 }), 'C1');
  eq(rec({ A2: 1, B1: 1, B2: 1, C1: 0.75 }, { B1: 3, B2: 3, C1: 1 }), 'B2'); // reading holds back
  eq(rec({ A2: 0.75, B1: 0.75, B2: 0.75, C1: 0.75, C2: 0.75 }, { B1: 3, B2: 3, C1: 3 }, 6), 'B1'); // 50% false alarms: 75% yes → 50% corrected, every band fails
  eq(rec(ALL, { B1: 3, B2: 3, C1: 3 }, 6), 'C1'); // …but knowing every real word still counts fully
});

// ---- recommendation logic (reading history + lookups)
const P = (ids: string[], at = 2000) => Object.fromEntries(ids.map((id) => [id, { status: 'read', scroll: 1, updatedAt: at, readAt: at }]));
const ids = (lv: string, n: number) => Array.from({ length: n }, (_, i) => `${lv}-${String(i + 1).padStart(3, '0')}`);
/** k distinct saved words per article */
const V = (arts: string[], k: number) => Object.fromEntries(arts.flatMap((a) => Array.from({ length: k }, (_, i) => [`${a}-w${i}`, { ctx: [{ a }] }])));
const res = (recommended: 'B1' | 'B2' | 'C1', takenAt = 1000) => normalizeResult({ takenAt, recommended, estimate: recommended, score: 50 })!;
t('thresholds are as documented', () => eq([MIN_READ, UP_READ, UP_RATE, DOWN_RATE, RETAKE_DAYS, RETAKE_READ], [5, 8, 3, 10, 30, 10]));
t('suggest: no test yet → take the test', () => eq(suggest(undefined, {}, {}, 0).kind, 'test'));
t('levelStats: read per level, lookups = saved (word, read article) pairs, rate per article', () => {
  const prog = { ...P(ids('b1', 4)), 'b1-099': { status: 'reading', scroll: 0.5, updatedAt: 1 }, 'cl-001': { status: 'read', scroll: 1, updatedAt: 1 } };
  const vocab = { ...V(ids('b1', 4), 2), x: { ctx: [{ a: 'b1-099' }] }, y: { ctx: [{ a: 'b1-001' }, { a: 'b1-001' }, { a: 'cl-001' }] } };
  const s = levelStats(prog, vocab);
  eq(s.B1, { read: 4, lookups: 9, rate: 2.3 }); eq(s.B2, { read: 0, lookups: 0, rate: 0 });
});
t('suggest: fewer than 5 read at the recommended level → "more" with the count still needed', () => {
  const s = suggest(res('B2'), P(ids('b2', 3)), {}, 2000);
  eq([s.kind, s.level, s.need], ['more', 'B2', 2]);
});
t('suggest: 8 read with ≤ 3 lookups per article → move up (B1 → B2, B2 → C1, C1 → classics)', () => {
  eq([suggest(res('B1'), P(ids('b1', 8)), V(ids('b1', 8), 3), 2000).kind, suggest(res('B1'), P(ids('b1', 8)), V(ids('b1', 8), 3), 2000).target], ['up', 'B2']);
  eq(suggest(res('B2'), P(ids('b2', 9)), V(ids('b2', 9), 1), 2000).target, 'C1');
  eq(suggest(res('C1'), P(ids('c1', 8)), {}, 2000).target, 'classics');
});
t('suggest: boundaries — 7 read or 3.1 lookups per article is not enough to move up', () => {
  eq(suggest(res('B1'), P(ids('b1', 7)), {}, 2000).kind, 'stay');
  const arts = ids('b1', 10);
  const v = { ...V(arts, 3), extra: { ctx: [{ a: 'b1-001' }] } }; // 31 / 10 = 3.1
  eq(suggest(res('B1'), P(arts), v, 2000).kind, 'stay');
  eq(suggest(res('B1'), P(arts), V(arts, 3), 2000).kind, 'up'); // 3.0 exactly
});
t('suggest: ≥ 10 lookups per article → step down (C1 → B2); at B1 → stay and review', () => {
  const s = suggest(res('C1'), P(ids('c1', 5)), V(ids('c1', 5), 10), 2000);
  eq([s.kind, s.target], ['down', 'B2']);
  eq(suggest(res('B1'), P(ids('b1', 6)), V(ids('b1', 6), 12), 2000).kind, 'stay');
  eq(suggest(res('B2'), P(ids('b2', 6)), V(ids('b2', 6), 9), 2000).kind, 'stay'); // 9 < 10
});
t('suggest: evaluates the highest level actually read (≥ 5 articles), not only the test result', () => {
  const prog = { ...P(ids('b1', 20)), ...P(ids('b2', 6)) };
  const s = suggest(res('B1'), prog, V(ids('b2', 6), 11), 2000);
  eq([s.level, s.kind, s.target], ['B2', 'down', 'B1']);
});
t('suggest: reading below the recommendation with few lookups → up to the recommended level', () => {
  const s = suggest(res('C1'), P(ids('b1', 6)), V(ids('b1', 6), 1), 2000);
  eq([s.kind, s.level, s.target], ['up', 'B1', 'C1']);
});
t('suggest: retake after 30 days and ≥ 10 articles finished since the test', () => {
  const day = 864e5;
  ok(suggest(res('B1', 1000), P(ids('b1', 10), 1000 + day), {}, 1000 + 31 * day).retake);
  ok(!suggest(res('B1', 1000), P(ids('b1', 10), 1000 + day), {}, 1000 + 29 * day).retake);
  ok(!suggest(res('B1', 1000), P(ids('b1', 9), 1000 + day), {}, 1000 + 31 * day).retake);
  ok(!suggest(res('B1', 5000), P(ids('b1', 10), 1000), {}, 5000 + 31 * day).retake); // read before the test
});

// ---- storage, merge, backup schema 4
const full = scoreTest(plan, answer(plan, ALL, 1, { B1: 3, B2: 2, C1: 1 }), DATA.bandSizes, 1700000000000, 280000);
t('normalizeResult: a real result survives unchanged (JSON round trip)', () => eq(normalizeResult(JSON.parse(JSON.stringify(full))), full));
t('normalizeResult: junk dropped (no takenAt / bad level), partial records repaired', () => {
  eq(normalizeResult(null), null); eq(normalizeResult({ recommended: 'B1' }), null); eq(normalizeResult({ takenAt: 5, recommended: 'A1' }), null); eq(normalizeResult({ takenAt: -1, recommended: 'B1' }), null);
  const r = normalizeResult({ takenAt: 5, recommended: 'B2', score: 250, vocab: { corrected: { B1: 7 } } })!;
  eq([r.score, r.vocab.corrected.B1, r.vocab.level, r.reading.level, r.reliable, r.unknown], [100, 1, 'A1', 'A2', true, []]);
});
t('normalizeResults: non-array → [], sorted oldest first, duplicates by takenAt collapsed, capped at 100', () => {
  eq(normalizeResults({ a: 1 }), []); eq(normalizeResults(null), []);
  const many = Array.from({ length: 130 }, (_, i) => ({ ...full, takenAt: 1000 + i }));
  const n = normalizeResults(([...many].reverse() as unknown[]).concat([{ ...full, takenAt: 1000 }, 'junk']));
  eq(n.length, MAX_RESULTS); eq(n[0].takenAt, 1030); eq(n.at(-1)!.takenAt, 1129);
});
t('mergeResults: union by takenAt (commutative on the set), counts added, local copy kept on a duplicate', () => {
  const a = [{ ...full, takenAt: 1 }, { ...full, takenAt: 3 }], b = [{ ...full, takenAt: 2 }, { ...full, takenAt: 3, score: 1 }];
  const m = mergeResults(a, b);
  eq(m.list.map((x) => x.takenAt), [1, 2, 3]); eq(m.added, 1); eq(m.list[2].score, full.score);
  eq(mergeResults(b, a).list.map((x) => x.takenAt), [1, 2, 3]);
  eq(mergeResults(m.list, m.list).added, 0);
});
t('export schema 5 includes levelTest; round trip is lossless', () => {
  const b = makeBackup(hist, vocab, {}, new Date(0), {}, [full]);
  eq(b.schema, 5); eq(b.levelTest, [full]);
  const p = parseBackupText(JSON.stringify(b));
  eq(p.levelTest, [full]); ok(p.hasLevelTest); eq(p.fileSchema, 5);
});
t('import schema 3 / 2 / 1 / bare vocab: no level-test data, local results untouched by the merge', () => {
  for (const f of [{ schema: 3, app: 'english-reader', vocab, history: {}, review: {} }, { schema: 2, app: 'english-reader', vocab, history: {} }, { schema: 1, app: 'english-reader', vocab }, { vocab }, vocab]) {
    const p = parseBackupText(JSON.stringify(f));
    ok(!p.hasLevelTest); eq(p.levelTest, []);
    eq(mergeResults([full], p.levelTest), { list: [full], added: 0 });
  }
});
t('import schema 3 file carrying a levelTest field ignores it (not part of that format)', () => ok(!parseBackupText(JSON.stringify({ schema: 3, app: 'english-reader', vocab, levelTest: [full] })).hasLevelTest));
t('import schema 4: junk results dropped, good ones kept, merged by takenAt', () => {
  const p = parseBackupText(JSON.stringify({ schema: 4, app: 'english-reader', vocab, history: {}, review: {}, levelTest: [full, { nope: 1 }, 'x', { ...full, takenAt: 5 }] }));
  eq(p.levelTest.map((x) => x.takenAt), [5, full.takenAt]);
  eq(mergeResults([{ ...full, takenAt: 5 }], p.levelTest).added, 1);
});
t('import schema 4 with a non-array levelTest → treated as absent', () => ok(!parseBackupText(JSON.stringify({ schema: 4, app: 'english-reader', vocab, levelTest: {} })).hasLevelTest));
t('import schema 4 ignores lyrics and builtin fields (not part of that format)', () => {
  const p = parseBackupText(JSON.stringify({ schema: 4, app: 'english-reader', vocab, history: {}, review: {}, levelTest: [], lyrics: { v: 1, songs: [{ id: 'x', title: 'T', artist: '', sections: [{ label: '', lines: ['Hello there'] }], importedAt: 1, updatedAt: 1 }] }, builtin: { apple: { mastered: true, updatedAt: 3 } } }));
  ok(!p.hasLyrics); eq(p.lyrics.songs, []); ok(!p.hasBuiltin); eq(p.builtin, {}); ok(p.hasLevelTest);
});

// ---- the built data file (public/data/leveltest.json), when present
const built = resolve(import.meta.dirname, '../public/data/leveltest.json');
if (existsSync(built)) {
  const D: LevelTestData = JSON.parse(readFileSync(built, 'utf8'));
  t('built data: ≥ 3× the sampled words per band and pseudo-words; 2 passages per level with 3 questions', () => {
    for (const b of BANDS) ok(D.bands[b].length >= VOCAB_PER_BAND * 3 && D.bands[b].every((x) => /^[a-z]+$/.test(x.w) && x.zh), b);
    ok(D.pseudo.length >= PSEUDO_N * 3);
    for (const lv of ['B1', 'B2', 'C1']) eq(D.passages.filter((p) => p.level === lv).length, 2);
    ok(D.passages.every((p) => p.questions.length === 3 && p.text.length >= 1 && p.article.startsWith(p.level.toLowerCase() + '-')));
  });
  t('built data: pseudo-words are never real bank words, and banks do not overlap', () => {
    const real = new Set(BANDS.flatMap((b) => D.bands[b].map((x) => x.w)));
    eq(real.size, BANDS.reduce((s, b) => s + D.bands[b].length, 0));
    ok(D.pseudo.every((w) => !real.has(w) && /^[a-z]{5,9}$/.test(w)));
  });
  t('built data: a full plan from the real data has 52 words and 3 passages', () => { const pl = makePlan(D, 1); eq([pl.vocab.length, pl.reading.length], [52, 3]); });
}
}

// ---- 歌词 (lyrics): import file, validation, merge, sections, level estimate, list (placeholder lyrics only)
{
const FIX = JSON.parse(readFileSync(resolve(import.meta.dirname, '../tests/fixtures/placeholder-lyrics.json'), 'utf8'));
const FIX2 = readFileSync(resolve(import.meta.dirname, '../tests/fixtures/placeholder-lyrics-update.json'), 'utf8');
const file = (songs: unknown[], o: Record<string, unknown> = {}) => JSON.stringify({ type: 'english-reader-lyrics', version: 1, songs, ...o });
const S = (o: Record<string, unknown> = {}) => ({ id: 'x-1', title: 'Song', artist: 'Band', sections: [{ label: 'Verse', lines: ['Hello there my friend'] }], ...o });
const msg = (fn: () => unknown) => { try { fn(); } catch (e) { ok(e instanceof LyricsFormatError, 'LyricsFormatError'); return (e as Error).message; } throw new Error('did not throw'); };

t('lyrics: fixture parses: 5 valid songs, 2 invalid with reasons, a song without id gets a stable generated id', () => {
  const p = parseLyricsFile(JSON.stringify(FIX));
  eq([p.songs.length, p.invalid.length, p.total], [5, 2, 7]);
  eq(p.invalid.map((x) => x.index), [5, 6]);
  ok(/title/.test(p.invalid[0].reason) && /sections/.test(p.invalid[1].reason));
  const gen = p.songs.find((s) => s.title === 'Untitled Hum')!;
  ok(/^gen-[0-9a-z]+$/.test(gen.id));
  eq(parseLyricsFile(JSON.stringify(FIX)).songs.find((s) => s.title === 'Untitled Hum')!.id, gen.id);
  eq(gen.id, `gen-${hashId('untitled hum|nobody in particular')}`);
});
t('lyrics: wrong file → clear errors (not JSON, not an object, backup file, wrong type, newer / missing version, no songs)', () => {
  ok(/JSON/.test(msg(() => parseLyricsFile('{oops'))));
  ok(/对象/.test(msg(() => parseLyricsFile('[1,2]'))));
  ok(/备份文件/.test(msg(() => parseLyricsFile(JSON.stringify({ schema: 4, app: 'english-reader', vocab: {} })))));
  ok(/english-reader-lyrics/.test(msg(() => parseLyricsFile(JSON.stringify({ type: 'playlist', version: 1, songs: [] })))));
  ok(/"playlist"/.test(msg(() => parseLyricsFile(JSON.stringify({ type: 'playlist', version: 1, songs: [] })))));
  ok(/版本 2.*更新/.test(msg(() => parseLyricsFile(file([], { version: 2 })))));
  ok(/不支持的歌词文件版本/.test(msg(() => parseLyricsFile(file([], { version: '1' })))));
  ok(/不支持的歌词文件版本/.test(msg(() => parseLyricsFile(JSON.stringify({ type: 'english-reader-lyrics', songs: [] })))));
  ok(/songs/.test(msg(() => parseLyricsFile(JSON.stringify({ type: 'english-reader-lyrics', version: 1 })))));
  eq(parseLyricsFile('\uFEFF' + file([S()])).songs.length, 1); // BOM
});
t('backup import accepts a standalone lyrics file: songs only, other data empty, invalid songs listed', () => {
  const p = parseBackupText(file([S(), { title: '' }]));
  ok(p.lyricsFile && p.hasLyrics);
  eq(p.lyrics.songs.map((s) => s.title), ['Song']);
  eq(p.vocab, {});
  eq(p.history, {});
  ok(!p.hasHistory && !p.hasReview && !p.hasLevelTest && !p.hasBuiltin);
  eq(p.lyricsInvalid.length, 1);
  eq(p.lyricsInvalid[0].reason.includes('title') || p.lyricsInvalid[0].reason.length > 0, true);
});
t('backup import rejects a newer standalone lyrics file', () => throws(() => parseBackupText(file([], { version: 2 })), /版本 2/));
t('lyrics: validation reasons', () => {
  const r = (o: unknown) => { const v = validateSong(o); return 'reason' in v ? v.reason : ''; };
  ok(r(null) && r([]) && r('x'));
  ok(/title/.test(r(S({ title: '  ' }))));
  ok(/artist/.test(r(S({ artist: 5 }))));
  ok(/id/.test(r(S({ id: { a: 1 } }))));
  ok(/id 太长/.test(r(S({ id: 'x'.repeat(LIMITS.id + 1) }))));
  ok(/sections/.test(r(S({ sections: 'abc' }))));
  ok(/段落格式/.test(r(S({ sections: [{ label: 'x' }] }))));
  ok(/label/.test(r(S({ sections: [{ label: 3, lines: ['a b'] }] }))));
  ok(/歌词行不是文本/.test(r(S({ sections: [{ label: '', lines: ['ok', 7] }] }))));
  ok(/没有歌词行/.test(r(S({ sections: [{ label: 'x', lines: ['', '   '] }] }))));
  ok(/英文单词/.test(r(S({ sections: [{ label: '', lines: ['你好世界', '123'] }] }))));
  ok(/行太多/.test(r(S({ sections: [{ label: '', lines: Array.from({ length: LIMITS.lines + 1 }, () => 'la') }] }))));
  eq(r(S({ artist: undefined })), '');
  eq(r(S({ id: 123 })), '');
});
t('lyrics: normalisation: whitespace, embedded line breaks, blank lines (kept once inside, trimmed at the ends), empty sections dropped', () => {
  const v = validateSong(S({ title: '  A   Title ', artist: null, sections: [
    { label: ' Verse 1 ', lines: ['', 'one\r\ntwo', '', '', 'three  four ', ''] },
    { label: 'Empty', lines: [] },
    { lines: ['five'] },
  ] }));
  ok('song' in v);
  const s = (v as { song: SongInput }).song;
  eq(s.title, 'A Title');
  eq(s.artist, '');
  eq(s.sections, [{ label: 'Verse 1', lines: ['one', 'two', '', 'three four'] }, { label: '', lines: ['five'] }]);
  eq(flatLines(s).map((l) => [l.p, l.sec, l.text]), [[0, 0, 'one'], [1, 0, 'two'], [2, 0, ''], [3, 0, 'three four'], [4, 1, 'five']]);
  eq([lineCountOf(s), wordCountOf(s)], [4, 5]);
});
t('lyrics: duplicate ids inside one file → the last one wins', () => {
  const p = parseLyricsFile(file([S({ title: 'First' }), S({ id: 'y' }), S({ title: 'Second' })]));
  eq(p.songs.map((s) => [s.id, s.title]), [['y', 'Song'], ['x-1', 'Second']]);
  eq(p.duplicates, 1);
});
t('lyrics: merge: new ids appended, same id overwrites, identical content is unchanged, importedAt kept', () => {
  const a = parseLyricsFile(JSON.stringify(FIX)).songs;
  const m1 = mergeSongs([], a, 100);
  eq([m1.added, m1.updated, m1.unchanged], [5, 0, 0]);
  ok(m1.songs.every((s) => s.importedAt === 100 && s.updatedAt === 100));
  const b = parseLyricsFile(FIX2);
  eq(b.invalid.length, 1);
  const m2 = mergeSongs(m1.songs, b.songs, 200);
  eq([m2.added, m2.updated, m2.unchanged], [1, 1, 1]);
  eq(m2.songs.length, 6);
  const z = m2.songs.find((s) => s.id === 'ph-002')!;
  eq([z.title, z.importedAt, z.updatedAt, z.sections[0].label], ['Zebra Crossing (Remix)', 100, 200, 'Intro']);
  eq(m2.songs.find((s) => s.id === 'ph-004')!.updatedAt, 100);
  eq(m2.songs.map((s) => s.id).indexOf('ph-002'), 1); // position kept
  eq(m2.songs.at(-1)!.id, 'ph-005');
  eq(m1.songs.find((s) => s.id === 'ph-002')!.title, 'Zebra Crossing'); // input not mutated
});
t('lyrics: stored value is normalised; junk and duplicate ids dropped, never throws', () => {
  const songs = mergeSongs([], parseLyricsFile(JSON.stringify(FIX)).songs, 5).songs;
  eq(normalizeStore({ v: 1, songs }), songs);
  eq(normalizeStore({ v: 1, songs: [...songs, songs[0], { title: '' }, 7] }).length, 5);
  eq(normalizeStore(null), []);
  eq(normalizeStore('x'), []);
  eq(normalizeStore({ v: 1, songs: [S()] })[0].importedAt, 0);
});
t('lyrics: history / vocab keys and links', () => {
  eq(songKey('qq-0022AbC'), 'ly:qq-0022AbC');
  ok(isSongKey('ly:qq-1') && !isSongKey('b1-001') && !isSongKey('cl-001'));
  eq(songIdOf('ly:qq-1'), 'qq-1');
  eq(songHref('a b/c?'), '#/lyrics/a%20b%2Fc%3F');
  eq(poolOf('ly:qq-1'), 'lyrics');
  ok(matchesFilter(W({ ctx: [{ a: 'ly:x', v: 1, p: 0, s: 'x', form: 'x', at: 1 }] }), { pool: 'lyrics' }));
  ok(!matchesFilter(W({ ctx: [{ a: 'b1-001', v: 1, p: 0, s: 'x', form: 'x', at: 1 }] }), { pool: 'lyrics' }));
});
t('lyrics: sung spellings → dictionary keys to try', () => {
  const c = (line: string, w: string) => { const i = line.indexOf(w); return lyricCandidates(line, i, i + w.length); };
  eq(c("And nothin' ever stays", 'nothin'), ['nothing', 'nothin']);
  eq(c('And nothin ever stays', 'nothin'), ['nothin', 'nothing']);
  eq(c("'Cause every Monday", 'Cause'), ["'Cause", 'Cause']);
  eq(c("rock 'til dawn", 'til'), ["'til", 'til']);
  eq(c("the cat's bowl", 's'), ['s']); // an apostrophe inside a word is not an elision
  eq(c('a robin sings', 'robin'), ['robin', 'robing']);
  eq(c('I win', 'win'), ['win']);
});
t('lyrics: level estimate uses the article coverage rule (97 % up to B2, 94 % at C1); names / unknown tokens skipped', () => {
  eq(COVERAGE_NEED, { A2: 0.97, B1: 0.97, B2: 0.97, C1: 0.94 });
  const T = (lv: string | undefined, n: number, word = 'w') => Array.from({ length: n }, () => ({ cefr: lv, word }));
  eq(estimateLevel([...T('A1', 97), ...T('B2', 3)]).level, 'A2');
  eq(estimateLevel([...T('A1', 96), ...T('B2', 4)]).level, 'B2');
  eq(estimateLevel([...T('A2', 90), ...T('B1', 7), ...T('C1', 3)]).level, 'B1');
  const c1 = estimateLevel([...T('B1', 90), ...T('C1', 5), ...T(undefined, 5, 'zork')]);
  eq([c1.level, c1.coverage.C1, c1.coverage.B2], ['C1', 0.95, 0.9]);
  eq(c1.hard, ['zork']);
  eq(estimateLevel([...T('B1', 90), ...T('C2', 10, 'quixotic')]).level, 'C2');
  const sk = estimateLevel([...T('A1', 50), { skip: true }, { skip: true }]);
  eq([sk.level, sk.counted, sk.skipped], ['A2', 50, 2]);
  eq(estimateLevel([]).level, 'A2');
  eq(estimateLevel([...T('A1', 99), ...T('B2', 1, 'sail')]).hard, ['sail']);
});
t('lyrics: list search (title / artist, case-insensitive) and sorts', () => {
  const songs: Song[] = mergeSongs([], parseLyricsFile(JSON.stringify(FIX)).songs, 10).songs;
  songs[2].updatedAt = 50;
  const ids = (q: string, sort: Parameters<typeof filterSongs>[2], lv?: (s: Song) => string | undefined) => filterSongs(songs, q, sort, lv).map((s) => s.id);
  eq(ids('zebra', 'recent'), ['ph-002']);
  eq(ids('PLACEHOLDERS', 'recent'), ['ph-001']);
  eq(ids('nothing matches', 'title'), []);
  eq(ids('', 'recent').slice(0, 2), ['ph-003', 'ph-001']);
  eq(filterSongs(songs, '', 'title').map((s) => s.title), ['Algorithm of the Heart', 'Morning Tea', 'Paper Boats on Monday', 'Untitled Hum', 'Zebra Crossing']);
  eq(filterSongs(songs, '', 'artist').map((s) => s.artist), ['', 'Anna Example', 'Mock Orchestra', 'Nobody In Particular', 'The Placeholders']);
  const LV: Record<string, string> = { 'ph-001': 'B1', 'ph-002': 'B1', 'ph-003': 'C2', 'ph-004': 'A2' };
  eq(ids('', 'level', (s) => LV[s.id]), ['ph-004', 'ph-001', 'ph-002', 'ph-003', songs[4].id]); // unknown level last
});

// the built lyrics dictionary (public/data/lyrics/dict.json), when present
const lyBuilt = resolve(import.meta.dirname, '../public/data/lyrics/dict.json');
if (existsSync(lyBuilt)) {
  const D = JSON.parse(readFileSync(lyBuilt, 'utf8'));
  t('built lyrics dictionary: informal forms with a level and a card text; general words; < 3.5 MB', () => {
    for (const k of ['gonna', 'wanna', "'cause", "y'all", 'ooh']) ok(D.informal[k] && D.entries[k]?.d[0]?.zh, k);
    ok(Object.keys(D.entries).length > 5000 && Object.keys(D.forms).length > 5000);
    ok(readFileSync(lyBuilt).length < 3.5 * 1024 * 1024);
    ok(Object.values(D.entries).every((e: any) => e.d.length >= 1 && e.d.length <= 3));
  });
}
}

// ---- combined backup (schema 5): articles + vocab + lyrics + built-in progress
{
const song = (id: string, title: string, line: string, updatedAt: number, importedAt = 1): Song => ({
  id, title, artist: 'Unit', sections: [{ label: 'Verse', lines: [line] }], importedAt, updatedAt,
});
const tiny = song('ph-unit', 'Paper Kite', 'Blue kites over the quiet hill', 20, 5);
t('backup schema 5: articles, words, lyrics and built-in progress round-trip together', () => {
  const builtin = { apple: { mastered: true, updatedAt: 40 }, water: { mastered: false, updatedAt: 8 } };
  const review = { ...rev, apple: R({ due: '2026-12-02', reps: 2, updatedAt: 40 }) };
  const b = makeBackup(hist, vocab, { theme: 'light' }, new Date(0), { ...review, ghost: R() }, [], { v: 1, songs: [tiny] }, builtin, ['apple', 'water']);
  eq(b.schema, 5);
  eq(b.history, hist);
  eq(b.vocab, vocab);
  eq(b.lyrics.songs, [tiny]);
  eq(b.builtin, builtin);
  ok(b.review.apple && !b.review.ghost); // ghost is not a saved word and not a built-in lemma passed in
  const p = parseBackupText(JSON.stringify(b));
  eq(p.fileSchema, 5);
  eq(p.history, hist);
  eq(p.vocab, vocab);
  eq(p.lyrics.songs, [tiny]);
  eq(p.builtin.apple, builtin.apple);
  eq(p.review.apple.reps, 2);
  ok(p.hasLyrics && p.hasBuiltin);
});
t('old backups (schema 1–4 and a bare vocab map) still parse and do not claim lyrics or built-in progress', () => {
  const files = [
    { schema: 1, app: 'english-reader', exportedAt: 'x', vocab, progress: { 'b1-001': { status: 'read', scroll: 1, updatedAt: 3 } } },
    { schema: 2, app: 'english-reader', vocab, history: hist },
    { schema: 3, app: 'english-reader', vocab, history: {}, review: rev },
    { schema: 4, app: 'english-reader', vocab, history: {}, review: {}, levelTest: [] },
    { vocab },
  ];
  for (const f of files) {
    const p = parseBackupText(JSON.stringify(f));
    ok(!p.hasLyrics && !p.hasBuiltin, `schema ${p.fileSchema}`);
    eq(p.lyrics.songs, []);
    eq(p.builtin, {});
    ok('go' in p.vocab);
  }
});
t('built-in progress: newer updatedAt wins, missing keys stay, unknown words are not restored when the list is known', () => {
  const local = { apple: { mastered: false, updatedAt: 10 }, book: { mastered: true, updatedAt: 2 } };
  const incoming = normalizeBuiltinProgress({ apple: { mastered: true, updatedAt: 9 }, book: { mastered: false, updatedAt: 4 }, nope: { mastered: true, updatedAt: 99 }, bad: 'x' });
  eq(Object.keys(incoming).sort(), ['apple', 'book', 'nope']);
  const known = mergeBuiltinProgress(local, incoming, new Set(['apple', 'book']));
  eq(known.map.apple.mastered, false); // file is older
  eq(known.map.book.mastered, false); // file is newer
  ok(!known.map.nope);
  eq([known.added, known.updated], [0, 1]);
  eq(mergeBuiltinProgress(local, incoming, null).map.nope.mastered, true); // list not loaded: keep the key
  eq(mergeBuiltinProgress(known.map, known.map, new Set(['apple', 'book'])).updated, 0);
});
t('lyrics backup merge keeps songs the file does not mention and does not overwrite a newer local copy', () => {
  const local = [tiny, song('keep', 'Stay', 'This line stays on the device', 3)];
  const older = song('ph-unit', 'Paper Kite', 'A different older line here', 10, 5);
  const newer = song('ph-unit', 'Paper Kite', 'A newer line about the kite', 30, 5);
  const m1 = mergeBackupSongs(local, [older, song('add', 'Added', 'One more original line', 7)]);
  eq([m1.added, m1.updated, m1.unchanged], [1, 0, 1]);
  eq(m1.songs.map((s) => s.id), ['ph-unit', 'keep', 'add']);
  eq(m1.songs[0].sections[0].lines[0], tiny.sections[0].lines[0]); // local is newer
  const m2 = mergeBackupSongs(local, [newer]);
  eq(m2.updated, 1);
  eq(m2.songs[0].sections[0].lines[0], 'A newer line about the kite');
  eq(m2.songs[0].importedAt, 5);
  eq(m2.songs[1].id, 'keep');
});
t('matchesFilter: 内置常用词 is its own pool and does not require a saved sentence', () => {
  eq(matchesFilter({ mastered: false, addedAt: 1, snap: { cefr: 'A1' }, ctx: [], builtin: true }, { pool: 'builtin' }), true);
  eq(matchesFilter({ mastered: false, addedAt: 1, snap: {}, ctx: [{ a: 'b1-001' }], builtin: false }, { pool: 'builtin' }), false);
  eq(matchesFilter({ mastered: false, addedAt: 1, snap: { cefr: 'A1' }, ctx: [], builtin: true }, { pool: 'B1' }), false);
});
}

// ---- built-in word list (ECDICT frq), when the dictionary csv is already on disk
{
const csv = process.env.ECDICT_CSV || resolve(import.meta.dirname, '../data-src/ecdict.csv');
if (existsSync(csv)) {
  const { loadDb, loadCefr, loadOverrides } = await import('../scripts/lib/ecdict.ts');
  const { BUILTIN_LIMIT, selectBuiltinWords } = await import('../scripts/lib/builtin-vocab.ts');
  const words = selectBuiltinWords(loadDb(csv), loadCefr(), BUILTIN_LIMIT, loadOverrides());
  const set = new Set(words.map((w) => w.w));
  t('builtin list: 1500 unique lemmas, most frequent first, with a Chinese gloss', () => {
    eq(words.length, 1500);
    eq(set.size, 1500);
    eq(words[0].w, 'the');
    ok(words[0].zh.includes('那'));
    for (let i = 1; i < words.length; i++) ok(words[i].frq > words[i - 1].frq || (words[i].frq === words[i - 1].frq && words[i].w >= words[i - 1].w));
    ok(words.every((w) => /^[a-z]+$/.test(w.w) && w.zh.length > 0));
  });
  t('builtin list: daily lemmas stay, inflections / proper nouns / junk do not', () => {
    for (const w of ['be', 'people', 'go', 'time', 'child', 'ok', 'tv', 'left', 'better', 'number']) ok(set.has(w), w);
    for (const w of ['was', 'were', 'went', 'children', 'said', 'john', 'china', 'pm', 'ms', 'am']) ok(!set.has(w), w);
    const can = words.find((w) => w.w === 'can')!;
    ok(can.zh.startsWith('aux.'), can.zh);
  });
}
const built = resolve(import.meta.dirname, '../public/data/builtin-vocab.json');
if (existsSync(built)) {
  const file = JSON.parse(readFileSync(built, 'utf8'));
  t('built builtin-vocab.json matches the selector (count, source, the)', () => {
    eq(file.schema, 1);
    eq(file.count, file.words.length);
    eq(file.count, 1500);
    ok(/ECDICT frq/.test(file.source));
    eq(file.words[0].w, 'the');
    ok(file.words[0].zh);
  });
}
}

console.log(`unit (reading history / backup / review / level test / lyrics / builtin): ${n - fails}/${n} passed`);
process.exit(fails ? 1 : 0);
