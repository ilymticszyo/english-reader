// 歌词 (lyrics) build step: a general supplementary dictionary for songs the user imports at runtime.
// Lyrics are never part of the build (they are copyrighted and stay on the user's device), so the lyrics reader
// cannot be limited to the words our own texts happen to use. This step ships:
//   public/data/lyrics/dict.json = { forms, entries, informal }
//     forms / entries: every ECDICT headword with a CEFR level or a frequency rank ≤ LYRICS_RANK (plus its inflected
//       forms), minus what the article and classics dictionaries already have;
//     informal: sung / informal forms from content/informal-words.json (gonna, 'cause, y'all …) → level for the estimate.
// Never fails the build except on a malformed informal-words file.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, hasOwnMeaning, makeEntry, parseExchange, resolveForBuild } from './ecdict.ts';
import type { Db, Overrides } from './ecdict.ts';
import { resolveToken, viewOf } from '../../src/shared/text.ts';
import { LEVEL_RANK } from '../../src/shared/types.ts';
import type { DictEntry, EntriesMap, FormsMap } from '../../src/shared/types.ts';
import type { LyricsDict } from '../../src/shared/lyrics.ts';

/** frequency cut-off (ECDICT frq, else BNC rank) for words without a CEFR level */
export const LYRICS_RANK = 20000;
/** rarer words (no CEFR level, rank > this) ship without their word-form list to keep the file small (the card then says 词形变化) */
const FORMS_RANK = 10000;
/** definitions kept per entry (the lyrics dictionary is big; the card shows the first few anyway) */
const MAX_DEFS = 3;

export interface InformalFile { words: Record<string, { zh: string; full?: string; cefr: string }> }

export function buildLyricsDict(ctx: { db: Db; ov: Overrides; cefr: Record<string, string>; mainForms: FormsMap; mainEntries: EntriesMap; err: (m: string) => void }): { dict: LyricsDict; stats: { candidates: number; entries: number; forms: number; informal: number; mismatches: string[] } } {
  const { db, ov, cefr, mainForms, mainEntries, err } = ctx;
  const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
  const file: InformalFile = JSON.parse(readFileSync(resolve(ROOT, 'content/informal-words.json'), 'utf8'));
  const informal: Record<string, string> = {};
  const infEntries: EntriesMap = {};
  for (const [k, v] of Object.entries(file.words ?? {})) {
    if (k !== k.toLowerCase().replace(/’/g, "'")) err(`informal-words.json: key "${k}" must be lower case with a straight apostrophe`);
    if (!v.zh) err(`informal-words.json: "${k}" has no zh`);
    if (!(v.cefr in LEVEL_RANK)) err(`informal-words.json: "${k}" has a bad cefr "${v.cefr}"`);
    informal[k] = v.cefr;
    infEntries[k] = { d: [{ pos: '', zh: v.zh }] };
  }

  const candidates = new Set<string>();
  for (const [k, r] of db.rows) {
    if (!/^[a-z]+(?:['-][a-z]+)*$/.test(k) || !r.translation) continue;
    const rk = r.frq > 0 ? r.frq : r.bnc > 0 ? r.bnc : 1e9;
    if (!cefr[k] && rk > LYRICS_RANK) continue;
    candidates.add(k);
    const ex = parseExchange(r.exchange);
    for (const t of ['p', 'd', 'i', '3', 's', 'r', 't']) if (ex[t] && /^[a-z]+$/.test(ex[t])) candidates.add(ex[t]);
  }
  const forms: FormsMap = {};
  const need = new Set<string>();
  const noteKey = (k: string) => { if (!has(mainEntries, k) && !has(infEntries, k)) need.add(k); };
  const resolved = new Map<string, string>();
  for (const t of candidates) {
    if (has(informal, t)) continue;
    const r = resolveForBuild(t, db, ov);
    if (!r || r.kind === 'proper' || r.parts) continue;
    noteKey(r.lemma);
    if (r.key !== r.lemma) {
      if (!has(mainForms, r.key)) forms[r.key] = r.lemma;
      const row = db.rows.get(r.key);
      if (row && hasOwnMeaning(row)) noteKey(r.key);
    }
    resolved.set(t, r.lemma);
  }
  const entries: EntriesMap = {};
  for (const k of [...need].sort()) {
    const row = db.rows.get(k);
    if (!row) continue;
    const e: DictEntry = makeEntry(row, cefr, k, ov);
    if (!e.d.length) continue;
    e.d = e.d.slice(0, MAX_DEFS);
    delete e.tags;
    const rk = row.frq > 0 ? row.frq : row.bnc > 0 ? row.bnc : 1e9;
    if (!cefr[k] && rk > FORMS_RANK) delete e.ex;
    entries[k] = e;
  }
  Object.assign(entries, infEntries);
  const sortObj = <T>(o: Record<string, T>) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  const dict: LyricsDict = { forms: sortObj(forms), entries: sortObj(entries), informal: sortObj(informal) };

  // the runtime view (main + lyrics) must resolve every candidate to the same lemma as the build (reported, not fatal)
  const view = viewOf({ ...mainForms, ...dict.forms }, { ...mainEntries, ...dict.entries });
  const mismatches: string[] = [];
  for (const [t, lemma] of resolved) {
    const r = resolveToken(t, view);
    if (!r || r.lemma !== lemma) mismatches.push(`${t}: build=${lemma} runtime=${r?.lemma ?? '∅'}`);
  }
  return { dict, stats: { candidates: candidates.size, entries: Object.keys(entries).length, forms: Object.keys(forms).length, informal: Object.keys(informal).length, mismatches } };
}
