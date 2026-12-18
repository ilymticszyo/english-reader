// Built-in notebook words: the ~1500 most frequent daily lemmas in ECDICT's `frq` field.
// `frq` is the contemporary-corpus frequency rank shipped with ECDICT (MIT): a smaller number is more common.
// Words with frq 0 are not in that list. This module only runs at build time and in unit tests.
import type { BuiltinWord } from '../../src/shared/builtin.ts';
import type { DictEntry } from '../../src/shared/types.ts';
import { hasOwnMeaning, makeEntry, parseExchange } from './ecdict.ts';
import type { Db, Overrides, Row } from './ecdict.ts';

export const BUILTIN_LIMIT = 1500;
/** Shown in the generated JSON and the README. */
export const BUILTIN_SOURCE = 'ECDICT frq（当代语料库词频序，数字越小越常用）';

/** All-caps headwords that are ordinary daily words, not abbreviations of names. "I" is handled separately. */
const ALLOW_CAPS = new Set(['i', 'ok', 'tv']);
const NAME_RE = /人名|地名|姓氏|国名/;
const INFLECTION_NOTE = /过去式|过去分词|现在分词|复数|单数|比较级|最高级|的变形|ing形式|的ing|第三人称/;
const DOMAIN_POS = /^\[[^\]]+\]$/;
/** Closed-class senses ECDICT often lists after a rare noun. Shown first so the daily meaning is visible. */
const PROMOTE_POS = new Set(['aux.', 'art.']);

function splitLines(tr: string): string[] {
  return tr.split(/\\n|\n/).map((s) => s.trim()).filter((l) => l && !l.startsWith('[网络]'));
}

function nameOnly(tr: string): boolean {
  const lines = splitLines(tr);
  return !lines.length || lines.every((l) => NAME_RE.test(l));
}

function cleanZh(zh: string): string {
  return (zh ?? '')
    .replace(/\\r/g, '')
    .replace(/\r/g, '')
    .replace(/\[[计化医经法机]\][^;；]*/g, '')
    .replace(/DOS批处理命令[:：][^;；]*/g, '')
    .replace(/第.个字母[^;；]*/g, '')
    .replace(/第一的/g, '')
    .replace(/^[;；,，\s]+|[;；,，\s]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function clip(s: string, n = 36): string {
  if (s.length <= n) return s;
  const cut = Math.max(s.lastIndexOf(',', n), s.lastIndexOf('，', n));
  const i = cut > 8 ? cut : n;
  return s.slice(0, i).replace(/[,，\s]+$/, '') + '…';
}

/** Two short learner senses. Drops [计]/[医]/… notes. Promotes aux./art. ahead of a buried noun. */
export function learnerGloss(entry: DictEntry): string {
  const defs = entry.d
    .filter((d) => !DOMAIN_POS.test(d.pos))
    .map((d) => ({ pos: d.pos, zh: cleanZh(d.zh) }))
    .filter((d) => d.zh && !(d.zh.length < 40 && INFLECTION_NOTE.test(d.zh)));
  const promoted = defs.filter((d) => PROMOTE_POS.has(d.pos));
  const rest = defs.filter((d) => !PROMOTE_POS.has(d.pos));
  const shown = [...promoted, ...rest].slice(0, 2);
  return shown.map((d) => (d.pos ? `${d.pos} ${clip(d.zh)}` : clip(d.zh))).join('  ');
}

function isProperOrJunk(key: string, row: Row): boolean {
  if (!/^[a-z]+$/.test(key)) return true;
  if (key.length < 2 && key !== 'a' && key !== 'i') return true;
  const w = row.word;
  if (!/[A-Z]/.test(w)) return false;
  if (w === 'I') return false;
  const allCaps = w === w.toUpperCase();
  if (allCaps && ALLOW_CAPS.has(key)) return false;
  return true; // China, Mr, PM, MS, AM, …
}

/**
 * Highest-frequency lemmas suitable for a daily vocabulary notebook.
 * Skips tokens with no frq rank, proper nouns, name-only glosses, and inflected forms
 * that have no meaning of their own (was → be, went → go). A form ECDICT points at another
 * lemma with `0:` is kept when it has its own sense (left 左边, better 较好, building 建筑物).
 */
export function selectBuiltinWords(db: Db, cefr: Record<string, string>, limit = BUILTIN_LIMIT, ov?: Overrides): BuiltinWord[] {
  const kept: BuiltinWord[] = [];
  for (const [key, row] of db.rows) {
    if (!(row.frq > 0)) continue;
    if (isProperOrJunk(key, row)) continue;
    const ex = parseExchange(row.exchange);
    const lemma = ex['0']?.toLowerCase();
    if (lemma && lemma !== key && db.rows.has(lemma) && !hasOwnMeaning(row)) continue;
    if (!hasOwnMeaning(row) || nameOnly(row.translation)) continue;
    const entry = makeEntry(row, cefr, key, ov);
    const zh = learnerGloss(entry);
    if (!zh) continue;
    const word: BuiltinWord = { w: key, zh, frq: row.frq };
    if (entry.p) word.p = entry.p;
    if (entry.cefr) word.cefr = entry.cefr;
    kept.push(word);
  }
  kept.sort((a, b) => a.frq - b.frq || a.w.localeCompare(b.w));
  const seen = new Set<string>();
  const out: BuiltinWord[] = [];
  for (const w of kept) {
    if (seen.has(w.w)) continue;
    seen.add(w.w);
    out.push(w);
    if (out.length >= limit) break;
  }
  return out;
}
