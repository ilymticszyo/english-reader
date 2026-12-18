// #/lyrics/<id> — one imported song in the reader: tap a word for the dictionary card, save it to the vocab book
// (example = the lyric line, source = this song), reading history like articles (key ly:<id>).
import { clear, h, toast } from '../dom.ts';
import { lookupLyric } from '../data.ts';
import { closeCard, showCard } from '../popup.ts';
import { flatLines, songHref, songKey, wordCountOf } from '../shared/lyrics.ts';
import { tokenize } from '../shared/text.ts';
import { getSong } from '../lyrics-store.ts';
import { getProgress, getSettings, getStatus, isActiveWord, minutesOf, onChange, setProgress, setSettings } from '../store.ts';
import { levelBadge, loadLyricsLevels, songLevel, visibleSongs } from './lyrics.ts';

export async function mountSong(root: HTMLElement, id: string, query: URLSearchParams): Promise<() => void> {
  const song = getSong(id);
  if (!song) {
    root.append(h('div', { class: 'empty', id: 'song-missing' },
      h('p', null, '找不到这首歌：它可能已经从这台设备删除，或者是在别的设备上导入的。'),
      h('p', { class: 'small' }, '歌词保存在导入它的那台设备上，也会写进备份 JSON。在生词本或设置里重新导入同一个歌词文件或那份备份后，这里的链接就能打开。'),
      h('a', { class: 'btn', href: '#/lyrics' }, '去歌词列表')));
    return () => {};
  }
  root.append(h('p', { class: 'muted' }, '加载中…'));
  try {
    await loadLyricsLevels();
  } catch {
    clear(root);
    root.append(h('div', { class: 'empty' }, h('p', null, '词典加载失败，请检查网络后重试。'), h('a', { class: 'btn', href: '#/lyrics' }, '返回歌词列表')));
    return () => {};
  }
  clear(root);
  const key = songKey(song.id);
  const lines = flatLines(song);
  const est = songLevel(song);

  const order = visibleSongs();
  const pos = order.findIndex((s) => s.id === song.id);
  const prev = pos > 0 ? order[pos - 1] : undefined;
  const next = pos >= 0 ? order[pos + 1] : undefined;

  const statusBtn = h('button', { class: 'btn small', type: 'button', id: 'song-status' });
  const statusBtn2 = h('button', { class: 'btn', type: 'button', onclick: () => statusBtn.click() });
  const syncStatus = () => {
    const st = getStatus(key);
    statusBtn.textContent = st === 'read' ? '✓ 已读（点击改回未读）' : '标记为已读';
    statusBtn.classList.toggle('done', st === 'read');
    statusBtn2.textContent = statusBtn.textContent;
  };
  statusBtn.addEventListener('click', () => {
    if (getStatus(key) === 'read') setProgress(key, { status: 'unread', scroll: 0 });
    else setProgress(key, { status: 'read', scroll: 1 });
  });
  const fsDown = h('button', { class: 'iconbtn', type: 'button', 'aria-label': '减小字号', onclick: () => setSettings({ fontSize: Math.max(0, getSettings().fontSize - 1) }) }, 'A−');
  const fsUp = h('button', { class: 'iconbtn', type: 'button', 'aria-label': '增大字号', onclick: () => setSettings({ fontSize: Math.min(3, getSettings().fontSize + 1) }) }, 'A+');
  const syncTools = () => {
    const s = getSettings();
    fsDown.disabled = s.fontSize <= 0;
    fsUp.disabled = s.fontSize >= 3;
  };

  const words = wordCountOf(song);
  const body = h('div', { class: 'article-body lyrics-body', lang: 'en', id: 'song-body' });
  const head = h('header', { class: 'article-head' },
    h('a', { class: 'backlink', href: '#/lyrics' }, '← 歌词列表'),
    h('h1', { class: 'article-title', lang: 'en' }, song.title),
    h('div', { class: 'article-meta muted' },
      levelBadge(est),
      h('span', { class: 'ly-artist', lang: 'en' }, song.artist || '（未知歌手）'),
      `${words} 词 · 约 ${minutesOf(words)} 分钟`),
    est ? h('div', { class: 'muted small ly-est', id: 'song-est' }, `难度为自动估计：词汇覆盖率 ${est.level === 'C2' ? `C1 只有 ${Math.round(est.coverage.C1 * 100)}%` : `${est.level} 达到 ${Math.round(est.coverage[est.level] * 100)}%`}（与文章相同的规则）。` + (est.hard.length ? `较难的词：${est.hard.slice(0, 5).join(', ')}` : '')) : null,
    h('div', { class: 'article-tools' }, fsDown, fsUp, statusBtn));
  const nav = h('nav', { class: 'article-nav' },
    prev ? h('a', { class: 'btn', href: songHref(prev.id), rel: 'prev' }, `← ${prev.title}`) : h('span', { class: 'btn disabled', 'aria-disabled': 'true' }, '← 上一首'),
    next ? h('a', { class: 'btn', href: songHref(next.id), rel: 'next' }, `${next.title} →`) : h('span', { class: 'btn disabled', 'aria-disabled': 'true' }, '下一首 →'));
  const endMarker = h('div', { class: 'end-marker', 'aria-hidden': 'true' });
  root.append(h('article', { class: 'reader song-reader' }, head, body, endMarker, h('div', { class: 'article-foot' }, statusBtn2), nav,
    h('p', { class: 'article-note muted small' }, '歌词由你自己导入，保存在这台设备上，并会随「导出 JSON」一起备份。')));

  // ---------- body: sections (label or just a gap) with one clickable line per row ----------
  song.sections.forEach((sec, si) => {
    const box = h('section', { class: 'ly-section' + (sec.label ? '' : ' no-label'), dataset: { sec: String(si) } },
      sec.label ? h('h2', { class: 'ly-label', lang: 'en' }, sec.label) : null);
    for (const ln of lines.filter((l) => l.sec === si)) {
      const p = h('p', { class: 'ly-line' + (ln.text ? '' : ' blank'), dataset: { p: String(ln.p) } });
      let cursor = 0;
      for (const t of tokenize(ln.text)) {
        if (t.start > cursor) p.append(ln.text.slice(cursor, t.start));
        const r = lookupLyric(ln.text, t.start, t.end);
        p.append(h('span', { class: 'w', tabindex: '0', dataset: { s: String(t.start), e: String(t.end), l: r.lemma } }, t.text));
        cursor = t.end;
      }
      if (cursor < ln.text.length) p.append(ln.text.slice(cursor));
      box.append(p);
    }
    body.append(box);
  });
  const syncHighlight = () => {
    const on = getSettings().highlightKnown;
    body.classList.toggle('hl-known', on);
    for (const el of body.querySelectorAll<HTMLElement>('.w')) el.classList.toggle('known', on && isActiveWord(el.dataset.l!));
  };

  const lookupAt = (span: HTMLElement) => {
    const p = Number(span.closest<HTMLElement>('.ly-line')!.dataset.p);
    const text = lines[p].text;
    const r = lookupLyric(text, Number(span.dataset.s), Number(span.dataset.e));
    showCard(span, r.token, { a: key, v: song.updatedAt, p, s: text, form: r.token.toLowerCase(), at: Date.now() }, r);
  };
  body.addEventListener('click', (e) => {
    const span = (e.target as HTMLElement).closest('.w') as HTMLElement | null;
    if (!span) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
    lookupAt(span);
  });
  body.addEventListener('keydown', (e) => {
    const span = (e.target as HTMLElement).closest('.w') as HTMLElement | null;
    if (span && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      lookupAt(span);
    }
  });
  syncHighlight();
  syncTools();
  syncStatus();

  // ---------- progress (same rules as articles) ----------
  if (getStatus(key) === 'unread') setProgress(key, { status: 'reading', scroll: 0 }, true);
  const bodyTop = () => body.getBoundingClientRect().top + window.scrollY;
  const fraction = () => Math.max(0, Math.min(1, (window.scrollY + window.innerHeight - bodyTop()) / body.offsetHeight));
  const jump = query.get('s');
  const saved = getProgress()[key];
  requestAnimationFrame(() => {
    if (jump != null) jumpToLine(Number(query.get('p') ?? -1), jump);
    else if (saved && saved.status === 'reading' && saved.scroll > 0.02) window.scrollTo({ top: Math.max(0, bodyTop() + saved.scroll * body.offsetHeight - window.innerHeight) });
    else window.scrollTo({ top: 0 });
  });
  function jumpToLine(p: number, s: string) {
    let i = lines[p]?.text === s ? p : lines.findIndex((l) => l.text === s);
    if (i < 0) i = lines.findIndex((l) => l.text.includes(s));
    if (i < 0) {
      toast('这一行在当前版本的歌词里找不到了，已打开歌曲顶部。');
      window.scrollTo({ top: 0 });
      return;
    }
    const el = body.querySelector<HTMLElement>(`.ly-line[data-p="${i}"]`)!;
    const spans = [...el.querySelectorAll<HTMLElement>('.w')];
    (spans[0] ?? el).scrollIntoView({ block: 'center' });
    spans.forEach((x) => x.classList.add('flash'));
    setTimeout(() => spans.forEach((x) => x.classList.remove('flash')), 2000);
  }
  let lastSave = 0;
  let timer: number | undefined;
  const saveScroll = () => {
    if (!getSong(song.id)) return; // deleted meanwhile
    const f = fraction();
    const st = getStatus(key);
    if (st === 'read' && f < 0.99) return;
    const patch: { scroll: number; status?: 'read' } = { scroll: Math.round(f * 1000) / 1000 };
    if (getSettings().autoMarkRead && f >= 0.99 && st !== 'read') patch.status = 'read';
    setProgress(key, patch, true);
    if (patch.status) syncStatus();
  };
  const onScroll = () => {
    const now = Date.now();
    if (now - lastSave >= 2000) { lastSave = now; saveScroll(); }
    else { clearTimeout(timer); timer = window.setTimeout(() => { lastSave = Date.now(); saveScroll(); }, 2000 - (now - lastSave)); }
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  const off = onChange((w) => {
    if (w === 'vocab' || w === 'settings' || w === 'all') syncHighlight();
    if (w === 'settings' || w === 'all') syncTools();
    if (w === 'progress' || w === 'all') syncStatus();
  });
  return () => {
    window.removeEventListener('scroll', onScroll);
    clearTimeout(timer);
    saveScroll();
    off();
    closeCard();
  };
}
