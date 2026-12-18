// Built-in high-frequency vocabulary (内置常用词). The word list itself is generated at build time
// (scripts/lib/builtin-vocab.ts → data/builtin-vocab.json) and is not user data.
// Only learning progress is stored and backed up: { [lemma]: { mastered, updatedAt } }.
// Review schedules for these words live in the normal review map (see review.ts).

export interface BuiltinWord {
  /** lemma, lowercase */
  w: string;
  /** ECDICT phonetic, already normalised */
  p?: string;
  /** short Chinese gloss from ECDICT */
  zh: string;
  cefr?: string;
  /** ECDICT contemporary-corpus frequency rank (smaller = more common) */
  frq: number;
}

export interface BuiltinVocabFile {
  schema: 1;
  /** human-readable source, for the about page and the build */
  source: string;
  /** how many words the selector aims for */
  limit: number;
  count: number;
  words: BuiltinWord[];
}

export interface BuiltinProgress {
  mastered: boolean;
  /** when the learner last changed mastered; the newer stamp wins on import */
  updatedAt: number;
}
export type BuiltinProgressMap = Record<string, BuiltinProgress>;

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const num = (x: unknown, d = 0) => (typeof x === 'number' && Number.isFinite(x) ? x : d);

/** Drop junk. Keys are lemmas (letters only). Unknown fields are ignored. */
export function normalizeBuiltinProgress(raw: unknown): BuiltinProgressMap {
  const out: BuiltinProgressMap = {};
  if (!isObj(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[a-z]+$/.test(k) || !isObj(v)) continue;
    out[k] = { mastered: !!v.mastered, updatedAt: num(v.updatedAt) };
  }
  return out;
}

/**
 * Merge progress onto the built-in list. Local entries the file does not mention stay.
 * A newer updatedAt wins; a tie keeps the local value. When `valid` is set, incoming keys
 * that are not in the current built-in list are ignored (they are not restored onto a word).
 * Pass null when the list is not loaded yet — every well-formed key is kept so progress is not dropped.
 */
export function mergeBuiltinProgress(
  local: BuiltinProgressMap,
  incoming: BuiltinProgressMap,
  valid: ReadonlySet<string> | null,
): { map: BuiltinProgressMap; added: number; updated: number } {
  const map: BuiltinProgressMap = { ...local };
  let added = 0, updated = 0;
  for (const [k, inc] of Object.entries(incoming)) {
    if (valid && !valid.has(k)) continue;
    const cur = map[k];
    if (!cur) { map[k] = inc; added++; continue; }
    if (inc.updatedAt > cur.updatedAt) { map[k] = inc; updated++; }
  }
  return { map, added, updated };
}
