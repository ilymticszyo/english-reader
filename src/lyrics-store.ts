// 歌词 (lyrics) storage: localStorage `ra:v1:lyrics` = { v: 1, songs }.
// Schema 5 backups include these songs (see history.ts). They are still never uploaded on their own.
// Reading history and vocab entries for songs live in the normal stores (keys `ly:<id>`).
// KEY uses the same `ra:v1:` prefix as store.ts. This file does not import store.ts (store imports this module).
import { mergeBackupSongs, mergeSongs, normalizeStore } from './shared/lyrics.ts';
import type { ParsedLyrics, Song } from './shared/lyrics.ts';

const KEY = 'ra:v1:lyrics';
let songs: Song[] = load();

function load(): Song[] {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? normalizeStore(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

type Listener = () => void;
const listeners = new Set<Listener>();
export const onLyricsChange = (fn: Listener) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const emit = () => listeners.forEach((f) => f());

export class LyricsQuotaError extends Error {}
/** All-or-nothing write: on a quota error nothing changes and the caller gets a LyricsQuotaError. */
function save(next: Song[]) {
  const data = JSON.stringify({ v: 1, songs: next });
  try {
    if (next.length) localStorage.setItem(KEY, data);
    else localStorage.removeItem(KEY);
  } catch (e) {
    console.error('lyrics write failed', e);
    throw new LyricsQuotaError(`本地存储空间不足，这次没有导入任何歌曲（需要约 ${Math.ceil((data.length * 2) / 1024)} KB）。可以先删掉一些歌曲，或分几次导入较小的文件。`);
  }
  songs = next;
  emit();
}

export const getSongs = () => songs;
export const getSong = (id: string) => songs.find((s) => s.id === id);
/** bytes the lyrics take in localStorage (UTF-16) */
export const lyricsBytes = () => ((localStorage.getItem(KEY)?.length ?? 0) + KEY.length) * 2;

export function importSongs(p: ParsedLyrics, now = Date.now()): { added: number; updated: number; unchanged: number; skipped: number } {
  const m = mergeSongs(songs, p.songs, now);
  if (m.added || m.updated) save(m.songs);
  return { added: m.added, updated: m.updated, unchanged: m.unchanged, skipped: p.invalid.length };
}

/** Merge songs from a schema-5 backup. Does not delete songs the file omits. Throws LyricsQuotaError if the write does not fit. */
export function importBackupSongs(incoming: Song[]): { added: number; updated: number; unchanged: number } {
  const m = mergeBackupSongs(songs, incoming);
  if (m.added || m.updated) save(m.songs);
  return { added: m.added, updated: m.updated, unchanged: m.unchanged };
}

/** Removes one song; returns what 撤销 (undo) needs. Reading history / vocab entries for it stay. */
export function removeSong(id: string): { song: Song; index: number } | undefined {
  const index = songs.findIndex((s) => s.id === id);
  if (index < 0) return undefined;
  const song = songs[index];
  save(songs.filter((s) => s.id !== id));
  return { song, index };
}
export function restoreSong(r: { song: Song; index: number }) {
  if (songs.some((s) => s.id === r.song.id)) return;
  const next = [...songs];
  next.splice(Math.min(r.index, next.length), 0, r.song);
  save(next);
}
export function clearSongs(): Song[] {
  const old = songs;
  save([]);
  return old;
}
