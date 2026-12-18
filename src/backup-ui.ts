// Export / import UI shared by the vocabulary page and the settings page.
import { h, toast } from './dom.ts';
import { exportBackup, importBackup, markBackup, parseBackup } from './store.ts';
import type { ParsedBackup } from './store.ts';

export function exportDownload() {
  const b = exportBackup();
  const data = JSON.stringify(b, null, 2);
  const blob = new Blob([data], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `english-reader-backup-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  markBackup();
  const nBuiltin = Object.keys(b.builtin).length;
  toast(`已导出 ${Object.keys(b.vocab).length} 个生词、${Object.keys(b.history).length} 条阅读记录、${Object.keys(b.review).length} 条复习记录和 ${b.levelTest.length} 条自测记录` + (b.lyrics.songs.length ? `、${b.lyrics.songs.length} 首歌词` : '') + (nBuiltin ? `、${nBuiltin} 条内置词进度` : ''));
}

export async function handleImportFile(input: HTMLInputElement) {
  const f = input.files?.[0];
  input.value = '';
  if (!f) return;
  try {
    askImport(parseBackup(await f.text()));
  } catch (e) {
    toast('导入失败：' + (e as Error).message, undefined, 7000);
  }
}

function askImport(b: ParsedBackup) {
  const nWords = Object.keys(b.vocab).length;
  const nHist = Object.keys(b.history).length;
  const nRead = Object.values(b.history).filter((p) => p.status === 'read').length;
  const dlg = h('div', { class: 'modal-back', role: 'presentation' });
  const close = () => dlg.remove();
  const run = () => {
    try {
      const r = importBackup(b);
      close();
      const lyricNote = (b.hasLyrics || b.lyricsFile) ? `，歌词新增 ${r.lyricsAdded} 首、更新 ${r.lyricsUpdated} 首` + (r.lyricsUnchanged ? `、内容未变 ${r.lyricsUnchanged} 首` : '') + (r.lyricsSkipped ? `，跳过无效 ${r.lyricsSkipped} 首` : '') : '';
      toast(b.lyricsFile
        ? `已合并导入歌词：新增 ${r.lyricsAdded} 首，更新 ${r.lyricsUpdated} 首` + (r.lyricsUnchanged ? `，内容未变 ${r.lyricsUnchanged} 首` : '') + (r.lyricsSkipped ? `，跳过无效 ${r.lyricsSkipped} 首` : '')
        : `已合并导入：新增 ${r.wordsAdded} 个生词，新增 ${r.historyAdded} 条、更新 ${r.historyUpdated} 条阅读记录` + (b.hasReview ? `，新增 ${r.reviewAdded} 条、更新 ${r.reviewUpdated} 条复习记录` : '') + (b.hasLevelTest ? `，新增 ${r.levelTestAdded} 条自测记录` : '') + lyricNote + (b.hasBuiltin ? `，内置词进度新增 ${r.builtinAdded} 条、更新 ${r.builtinUpdated} 条` : ''));
    } catch (e) {
      close();
      toast('导入失败：' + (e as Error).message, undefined, 8000);
    }
  };
  const nRev = Object.keys(b.review).length;
  const nBuiltin = Object.keys(b.builtin).length;
  const nSongs = b.lyrics.songs.length;
  const skipped = b.lyricsInvalid ?? [];
  const kind = b.lyricsFile ? '歌词文件（english-reader-lyrics）' : b.fileSchema === 0 ? '旧版生词本文件（无版本号）' : `备份格式 v${b.fileSchema}`;
  const summary = b.lyricsFile
    ? `这是歌词文件，包含 ${nSongs} 首有效歌曲` + (skipped.length ? `，跳过无效 ${skipped.length} 首` : '') + '。导入只把歌曲合并进本机，不会改动阅读记录、生词或内置词进度。id 相同的歌用文件里的内容更新，本机有而文件里没有的歌会保留。'
    : `文件包含 ${nWords} 个生词` + (b.hasHistory ? `、${nHist} 条阅读记录（其中已读 ${nRead} 篇）` : '，没有阅读记录（只含生词本的旧版导出）') + (b.hasReview ? `、${nRev} 条复习记录` : b.hasHistory ? '，没有复习记录（0.7.0 之前的导出）' : '') + (b.hasLevelTest ? `、${b.levelTest.length} 条自测记录` : b.hasReview ? '，没有自测记录（0.8.0 之前的导出）' : '') + (b.hasLyrics ? `、${nSongs} 首歌词` : '') + (b.hasBuiltin ? `、${nBuiltin} 条内置词学习进度` : '') + (b.exportedAt ? `，导出于 ${b.exportedAt.slice(0, 10)}` : '') + '。';
  dlg.append(
    h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '导入备份', id: 'import-dialog' },
      h('h2', null, b.lyricsFile ? '导入歌词' : '导入备份'),
      h('p', { id: 'import-summary' }, summary),
      skipped.length ? h('ul', { class: 'small ly-invalid', id: 'import-lyrics-skipped' }, ...skipped.slice(0, 8).map((x) => h('li', null, `第 ${x.index + 1} 首${x.title ? `「${x.title}」` : ''}：${x.reason}`)), skipped.length > 8 ? h('li', null, `……另有 ${skipped.length - 8} 首`) : null) : null,
      h('p', { class: 'muted small' }, b.lyricsFile
        ? `${kind}。阅读记录、生词本和内置词进度都保持不动。`
        : `${kind}。导入会与现有数据合并，不会删除本机已有的生词、阅读记录、复习进度、自测记录或歌词。同一个词合并查询次数和例句；同一篇文章、同一条复习进度和内置词的掌握状态以较新的改动为准；自测记录按测试时间合并（不重复）；歌词按歌曲合并，文件里没有的歌会保留。设置不会被导入。旧版备份没有歌词和内置词进度，这两部分保持不动。也可以导入原来的歌词文件（english-reader-lyrics），只会合并歌曲。`),
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn primary', type: 'button', id: 'import-merge', onclick: run }, '合并导入'),
        h('button', { class: 'btn', type: 'button', id: 'import-cancel', onclick: close }, '取消'))),
  );
  dlg.addEventListener('click', (e) => e.target === dlg && close());
  document.body.append(dlg);
}

/** Builds export/import buttons + hidden file input. */
export function backupControls(): HTMLElement {
  const fileInput = h('input', { type: 'file', accept: 'application/json,.json', class: 'sr-only', id: 'import-file', onchange: () => handleImportFile(fileInput) });
  return h('div', { class: 'backup' },
    h('button', { class: 'btn', type: 'button', id: 'export-btn', onclick: exportDownload }, '⬇ 导出 JSON'),
    h('button', { class: 'btn', type: 'button', id: 'import-btn', onclick: () => fileInput.click() }, '⬆ 导入 JSON'),
    fileInput);
}
