import { clear, h, toast } from '../dom.ts';
import { backupControls } from '../backup-ui.ts';
import { ensureDict, ensureLyricsDict, lookupLyric } from '../data.ts';
import { isSongKey } from '../shared/lyrics.ts';
import { showCard } from '../popup.ts';
import { LEVEL_RANK } from '../shared/types.ts';
import { STORAGE_WARN_BYTES, getBuiltinWords, getNotebook, onChange, removeWord, restoreWord, setMastered, storageUsage } from '../store.ts';
import type { NotebookRow } from '../store.ts';
import { speak, ttsSupported } from '../tts.ts';
import { renderDueBanner } from './due.ts';
import { ctxHref, ctxSource } from './review.ts';

const state = { sort: 'recent', cefr: '', showMastered: false, savedOnly: false, q: '', shown: 50 };
const PAGE = 50;

function storageWarning(): HTMLElement {
  return h('div', { class: 'warn-box', role: 'alert', hidden: storageUsage() <= STORAGE_WARN_BYTES }, '⚠️ 本地存储已超过 4 MB，接近浏览器上限。请先导出备份，再清理一部分「已掌握」的词。');
}

export function mountWords(root: HTMLElement): () => void {
  const summary = h('p', { class: 'muted', id: 'vocab-summary' });
  const due = h('a', { id: 'due-words', href: '#/review' });
  const list = h('div', { class: 'vocab-list' });
  const more = h('div', { class: 'more' });

  const search = h('input', { type: 'search', placeholder: '搜索单词或释义…', 'aria-label': '搜索生词', value: state.q, oninput: (e: Event) => { state.q = (e.target as HTMLInputElement).value; state.shown = PAGE; render(); } });
  const sortSel = h('select', { 'aria-label': '排序', onchange: (e: Event) => { state.sort = (e.target as HTMLSelectElement).value; render(); } },
    h('option', { value: 'recent' }, '最近查询'), h('option', { value: 'count' }, '查询次数'), h('option', { value: 'alpha' }, '字母顺序'));
  sortSel.value = state.sort;
  const cefrSel = h('select', { 'aria-label': '按 CEFR 筛选', onchange: (e: Event) => { state.cefr = (e.target as HTMLSelectElement).value; state.shown = PAGE; render(); } },
    h('option', { value: '' }, '全部等级'), ...['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].map((c) => h('option', { value: c }, c)), h('option', { value: '-' }, '无等级'));
  cefrSel.value = state.cefr;
  const masteredCb = h('input', { type: 'checkbox', id: 'show-mastered', checked: state.showMastered, onchange: (e: Event) => { state.showMastered = (e.target as HTMLInputElement).checked; render(); } });
  const savedOnlyCb = h('input', { type: 'checkbox', id: 'only-saved', onchange: (e: Event) => { state.savedOnly = (e.target as HTMLInputElement).checked; state.shown = PAGE; render(); } });

  root.append(
    h('h1', null, '生词本'),
    summary,
    due,
    h('p', { class: 'muted small', id: 'builtin-note' }, '内置常用词按词频选好放在这里，打开就能看到，不用导入。认识的标成「已掌握」。这些词不能删除；备份只保存你的学习进度（掌握、复习），不重复保存释义。'),
    h('p', { class: 'muted small' }, h('a', { href: '#/review?pool=builtin', id: 'review-builtin' }, '学习内置常用词 →')),
    backupControls(),
    h('div', { class: 'muted small backup-note' }, '导出和导入都用这一份 JSON：阅读记录、我收录的生词、复习进度、自测记录、歌词，以及内置词的学习进度。原来的歌词文件也可以在这里导入。导入时合并，不会删掉本机已有的数据。'),
    storageWarning(),
    h('div', { class: 'filters' }, search, sortSel, cefrSel, h('label', { class: 'check' }, masteredCb, ' 显示已掌握'), h('label', { class: 'check' }, savedOnlyCb, ' 只看我收录的')),
    list,
    more,
  );

  function row(entry: NotebookRow): HTMLElement {
    const lemma = entry.word;
    const it = entry.item;
    const ctxBox = h('div', { class: 'ctx-box', hidden: true });
    for (const c of [...it.ctx].reverse()) {
      ctxBox.append(h('a', { class: 'ctx', href: ctxHref(c), title: '回到原文' },
        h('span', null, c.s), h('span', { class: 'muted small' }, ` — ${ctxSource(c.a)}`)));
    }
    if (!it.ctx.length) ctxBox.append(h('div', { class: 'muted small' }, '暂无语境'));
    const toggle = h('button', { class: 'linkbtn', type: 'button', onclick: () => { ctxBox.hidden = !ctxBox.hidden; toggle.textContent = ctxBox.hidden ? `语境（${it.ctx.length}）` : '收起语境'; } }, `语境（${it.ctx.length}）`);
    return h('div', { class: 'vocab-row' + (it.mastered ? ' mastered' : ''), dataset: { word: lemma, builtin: entry.builtin ? '1' : '0' } },
      h('div', { class: 'vr-main' },
        h('div', { class: 'vr-top' },
          h('strong', { class: 'vr-word' }, lemma),
          it.snap.p ? h('span', { class: 'phon' }, `/${it.snap.p}/`) : null,
          it.snap.cefr ? h('span', { class: 'badge cefr' }, it.snap.cefr) : null,
          entry.builtin ? h('span', { class: 'badge builtin' }, '内置') : null,
          h('span', { class: 'muted small' }, entry.saved ? `查询 ${it.count} 次` : '内置常用词'),
          ttsSupported ? h('button', { class: 'iconbtn speak', type: 'button', 'aria-label': `发音 ${lemma}`, onclick: () => speak(lemma) }, '🔊') : null),
        h('div', { class: 'vr-zh' }, it.snap.zh || '（词典未收录）'),
        h('div', { class: 'vr-links' }, toggle,
          h('button', { class: 'linkbtn card-btn', type: 'button', onclick: async (e: Event) => {
            const btn = e.currentTarget as HTMLElement;
            // a word saved from a song may only be in the lyrics dictionary
            if (it.ctx.some((c) => isSongKey(c.a)) && (await ensureLyricsDict().then(() => true, () => false))) showCard(btn, lemma, null, lookupLyric(lemma, 0, lemma.length), false);
            else { await ensureDict('C1').catch(() => {}); showCard(btn, lemma, null, undefined, false); }
          } }, '词典卡片')),
        ctxBox),
      h('div', { class: 'vr-actions' },
        h('button', { class: 'btn small mastered-btn', type: 'button', onclick: () => setMastered(lemma, !it.mastered) }, it.mastered ? '取消已掌握' : '已掌握'),
        entry.saved ? h('button', { class: 'btn small danger remove-btn', type: 'button', onclick: () => {
          const old = removeWord(lemma);
          if (!old) return;
          const msg = entry.builtin ? `已移除你收录的「${lemma}」，内置词条仍会保留` : `已移除「${lemma}」`;
          toast(msg, { label: '撤销', run: () => restoreWord(lemma, old) });
        } }, '移除') : null));
  }

  function render() {
    const all = getNotebook();
    const q = state.q.trim().toLowerCase();
    let items = all.filter((row) => {
      const it = row.item;
      if (state.savedOnly && !row.saved) return false;
      if (it.mastered && !state.showMastered) return false;
      if (state.cefr === '-' ? it.snap.cefr : state.cefr && it.snap.cefr !== state.cefr) return false;
      if (q && !row.word.includes(q) && !(it.snap.zh ?? '').toLowerCase().includes(q)) return false;
      return true;
    });
    items.sort((a, b) => state.sort === 'alpha' ? a.word.localeCompare(b.word) : state.sort === 'count' ? b.item.count - a.item.count || b.item.lastAt - a.item.lastAt : b.item.lastAt - a.item.lastAt);
    const mastered = all.filter((r) => r.item.mastered).length;
    const saved = all.filter((r) => r.saved).length;
    const builtinN = getBuiltinWords().length;
    summary.textContent = `共 ${all.length} 个词：我收录的 ${saved} 个，内置常用词 ${builtinN} 个；已掌握 ${mastered} 个；当前显示 ${items.length} 个`;
    renderDueBanner(due);
    clear(list);
    clear(more);
    if (!items.length) {
      list.append(h('div', { class: 'empty' }, all.length ? '没有符合条件的生词。' : '生词本还是空的。去读一篇文章，点一下不认识的词，它会自动收进来。', all.length ? null : h('div', null, h('a', { class: 'btn', href: '#/' }, '去读文章'))));
      return;
    }
    // paging keeps the DOM small even with thousands of words
    for (const entry of items.slice(0, state.shown)) list.append(row(entry));
    void LEVEL_RANK;
    if (items.length > state.shown) more.append(h('button', { class: 'btn', type: 'button', onclick: () => { state.shown += PAGE; render(); } }, `显示更多（还有 ${items.length - state.shown} 个）`));
  }
  render();
  return onChange((w) => (w === 'vocab' || w === 'all' ? render() : w === 'review' && renderDueBanner(due)));
}
