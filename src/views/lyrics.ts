// #/lyrics — 歌词: songs the user imported. Stored on this device.
// Import and export happen with reading records and vocabulary, from 生词本 or 设置 (one 「导入 JSON」 / 「导出 JSON」).
import { clear, h, toast } from '../dom.ts';
import { ensureLyricsDict, lyricTokenLevels } from '../data.ts';
import { LYRICS_TYPE, LYRICS_VERSION, estimateLevel, filterSongs, flatLines, lineCountOf, songHref, songKey, wordCountOf } from '../shared/lyrics.ts';
import type { LevelEstimate, Song, SongSort } from '../shared/lyrics.ts';
import { clearSongs, getSongs, lyricsBytes, onLyricsChange, removeSong, restoreSong } from '../lyrics-store.ts';
import { getStatus, onChange } from '../store.ts';
import { statusBadge } from './list.ts';

/** list state, kept for the session (the song reader's prev / next walks the same order) */
export const lyricsFilters = { q: '', sort: 'recent' as SongSort };

// level estimates, cached per song version (the dictionary is the same for the whole session)
const estCache = new Map<string, LevelEstimate>();
let dictReady = false;
export async function loadLyricsLevels(): Promise<void> {
  await ensureLyricsDict();
  dictReady = true;
}
export function songLevel(s: Song): LevelEstimate | undefined {
  if (!dictReady) return undefined;
  const k = `${s.id}\u0000${s.updatedAt}`;
  let e = estCache.get(k);
  if (!e) {
    e = estimateLevel(lyricTokenLevels(flatLines(s).map((l) => l.text)));
    estCache.set(k, e);
  }
  return e;
}
export const levelTitle = (e: LevelEstimate) =>
  `自动估计（与文章相同的词汇覆盖率规则）：A2 ${pct(e.coverage.A2)} · B1 ${pct(e.coverage.B1)} · B2 ${pct(e.coverage.B2)} · C1 ${pct(e.coverage.C1)}` + (e.hard.length ? `；较难的词：${e.hard.join(', ')}` : '');
const pct = (x: number) => `${Math.round(x * 100)}%`;
export const levelBadge = (e: LevelEstimate | undefined) =>
  e ? h('span', { class: `badge lv lv-${e.level} ly-level`, title: levelTitle(e) }, e.level) : h('span', { class: 'badge ly-level pending', title: '正在估计难度…' }, '…');

export function visibleSongs(): Song[] {
  return filterSongs(getSongs(), lyricsFilters.q, lyricsFilters.sort, (s) => songLevel(s)?.level);
}

const SAMPLE = `{
  "type": "${LYRICS_TYPE}",
  "version": ${LYRICS_VERSION},
  "songs": [
    {
      "id": "my-song-1",
      "title": "歌名",
      "artist": "歌手",
      "sections": [
        { "label": "Verse 1", "lines": ["第一行", "第二行"] },
        { "label": "", "lines": ["空 label 只留空行分隔"] }
      ]
    }
  ]
}`;

export function mountLyrics(root: HTMLElement): () => void {
  const summary = h('p', { class: 'muted small', id: 'ly-summary' });
  const list = h('div', { class: 'cards ly-cards', role: 'list', id: 'ly-list' });
  const count = h('div', { class: 'muted small', 'aria-live': 'polite', id: 'ly-count' });
  const search = h('input', { type: 'search', id: 'ly-q', placeholder: '搜索歌名或歌手…', 'aria-label': '搜索歌名或歌手', value: lyricsFilters.q, oninput: (e: Event) => { lyricsFilters.q = (e.target as HTMLInputElement).value; renderList(); } });
  const sortSel = h('select', { id: 'ly-sort', 'aria-label': '排序', onchange: (e: Event) => { lyricsFilters.sort = (e.target as HTMLSelectElement).value as SongSort; renderList(); } },
    h('option', { value: 'recent' }, '最近导入'), h('option', { value: 'title' }, '歌名 A–Z'), h('option', { value: 'artist' }, '歌手 A–Z'), h('option', { value: 'level' }, '难度由低到高'));
  sortSel.value = lyricsFilters.sort;
  const clearBtn = h('button', { class: 'btn danger', type: 'button', id: 'ly-clear-all', onclick: () => confirmClear() }, '清空全部歌词');
  const filters = h('div', { class: 'filters', id: 'ly-filters' }, search, sortSel);
  const body = h('div');
  root.append(
    h('div', { class: 'ly-head' }, h('h1', null, '歌词')),
    h('p', { class: 'muted ly-intro' }, '读你自己导入的英文歌词：点词查释义、加入生词本，阅读记录和文章一样保存。歌词只存在这台设备的浏览器里，不会上传。导入和导出都在「生词本」或「设置」：一个「导入 JSON」、一个「导出 JSON」，阅读记录、生词和歌词在一起。原来的歌词文件也可以用那个「导入 JSON」。'),
    body);

  function confirmClear() {
    const n = getSongs().length;
    const dlg = h('div', { class: 'modal-back', role: 'presentation' });
    const close = () => dlg.remove();
    dlg.append(h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '清空全部歌词', id: 'ly-clear-dialog' },
      h('h2', null, '清空全部歌词？'),
      h('p', null, `将从这台设备删除全部 ${n} 首歌词。阅读记录和生词本里来自歌词的生词会保留。之后可以在「生词本」或「设置」用「导入 JSON」重新导入原来的歌词文件或备份。`),
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn danger', type: 'button', id: 'ly-clear-confirm', onclick: () => {
          const old = clearSongs();
          close();
          toast(`已清空 ${old.length} 首歌词`, { label: '撤销', run: () => old.slice().reverse().forEach((song) => restoreSong({ song, index: 0 })) }, 8000);
        } }, '清空'),
        h('button', { class: 'btn', type: 'button', id: 'ly-clear-cancel', onclick: close }, '取消'))));
    dlg.addEventListener('click', (e) => e.target === dlg && close());
    document.body.append(dlg);
    dlg.querySelector<HTMLElement>('#ly-clear-cancel')?.focus();
  }

  const card = (s: Song) => {
    const st = getStatus(songKey(s.id));
    const del = h('button', { class: 'iconbtn ly-del', type: 'button', 'aria-label': `删除「${s.title}」`, title: '从本机删除这首歌', onclick: () => {
      const r = removeSong(s.id);
      if (r) toast(`已删除「${s.title}」`, { label: '撤销', run: () => restoreSong(r) }, 8000);
    } }, '🗑');
    return h('div', { class: 'card-item ly-card' + (st === 'read' ? ' is-read' : ''), role: 'listitem', dataset: { id: s.id } },
      h('div', { class: 'ci-top' }, levelBadge(songLevel(s)), statusBadge(st), h('span', { class: 'ly-spacer' }), del),
      h('a', { class: 'ly-link', href: songHref(s.id) },
        h('h2', { class: 'ci-title', lang: 'en' }, s.title),
        h('div', { class: 'ci-work muted', lang: 'en' }, s.artist || '（未知歌手）')),
      h('div', { class: 'ci-meta muted small' }, `${lineCountOf(s)} 行 · ${wordCountOf(s)} 词`));
  };

  function renderList() {
    clear(list);
    const items = visibleSongs();
    count.textContent = `共 ${items.length} 首` + (items.length !== getSongs().length ? `（全部 ${getSongs().length} 首）` : '');
    if (!items.length) {
      list.append(h('div', { class: 'empty' }, h('p', null, '没有符合条件的歌曲。'),
        h('button', { class: 'btn', type: 'button', id: 'ly-clear-filter', onclick: () => { lyricsFilters.q = ''; search.value = ''; renderList(); } }, '清除搜索')));
      return;
    }
    for (const s of items) list.append(card(s));
  }

  function renderAll() {
    const n = getSongs().length;
    if (!n) {
      body.replaceChildren(h('div', { class: 'ly-empty', id: 'ly-empty' },
        h('p', null, h('strong', null, '还没有歌词。'), ' 本站不提供任何歌词（歌词受版权保护）。请到', h('a', { href: '#/words' }, '生词本'), '或', h('a', { href: '#/settings' }, '设置'), '，用「导入 JSON」导入你自己整理的文件。阅读记录、生词和歌词用同一次导入、同一次导出。'),
        h('ul', { class: 'small' },
          h('li', null, `原来的歌词文件：最外层写 "type": "${LYRICS_TYPE}" 和 "version": ${LYRICS_VERSION}；songs 是歌曲数组。`),
          h('li', null, '每首歌要有 title（歌名）和 sections（段落）；artist（歌手）、id 可选。没有 id 时按歌名 + 歌手生成。'),
          h('li', null, 'sections 里每段是 { "label": "Verse 1", "lines": [...] }：label 是段落名（Verse / Chorus…），留空就只用空行分隔；lines 每项一行。'),
          h('li', null, '再次导入时，id 相同的歌会被新内容覆盖，其余的保留。阅读记录和生词不会被这首歌的文件改掉。'),
          h('li', null, '也可以导入从本站「导出 JSON」得到的备份，阅读记录、生词和歌词会一起合并进来。')),
        h('pre', { class: 'ly-sample', lang: 'en' }, SAMPLE),
        h('p', null, h('a', { class: 'btn', href: '#/settings' }, '去设置导入 JSON'))));
      summary.textContent = '';
      return;
    }
    summary.textContent = `本机共 ${n} 首，占用约 ${Math.ceil(lyricsBytes() / 1024)} KB 本地存储。`;
    body.replaceChildren(summary, filters, count, list, h('div', { class: 'ly-foot' }, clearBtn));
    renderList();
  }

  renderAll();
  if (!dictReady && getSongs().length) void loadLyricsLevels().then(() => renderList()).catch(() => {});
  const off1 = onLyricsChange(() => {
    renderAll();
    if (!dictReady && getSongs().length) void loadLyricsLevels().then(() => renderList()).catch(() => {});
  });
  const off2 = onChange((w) => (w === 'progress' || w === 'all') && getSongs().length && renderList());
  return () => { off1(); off2(); };
}
