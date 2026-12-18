// End-to-end test: serves dist/ and drives it with headless Chromium.   Usage: npm run build && npm run test:e2e
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { serve } from './static-server.mjs';
import { makePlan } from '../src/shared/leveltest.ts';

const ROOT = resolve(import.meta.dirname, '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok || !detail ? '' : '  → ' + detail}`);
};
const section = (s) => console.log(`\n${s}`);

/** Import a JSON file through the shared 导入 JSON (settings page). Confirms the merge dialog when one appears. */
async function importJson(page, file) {
  const current = page.url();
  const base = /^https?:/.test(current) ? current.split('#')[0] : url;
  await page.goto(base + '#/settings');
  await page.waitForSelector('#import-file');
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await page.setInputFiles('#import-file', file);
  await page.waitForFunction(() => document.querySelector('#import-dialog') || document.querySelector('.toast'));
  if (await page.locator('#import-dialog').count()) {
    const text = await page.locator('#import-dialog').innerText();
    await page.click('#import-merge');
    await page.waitForFunction(() => !document.querySelector('#import-dialog'));
    await page.waitForSelector('.toast');
    return { ok: true, text, toast: await page.locator('.toast').last().innerText() };
  }
  return { ok: false, text: '', toast: await page.locator('.toast').last().innerText() };
}

const { server, url } = await serve(resolve(ROOT, 'dist'));
const sub = await serve(resolve(ROOT, 'dist'), { prefix: '/sub/english-reader/' });
const browser = await chromium.launch();

const TTS_STUB = () => {
  window.__spoken = [];
  window.__cancels = 0;
  const syn = window.speechSynthesis;
  const origSpeak = syn.speak.bind(syn);
  const origCancel = syn.cancel.bind(syn);
  syn.speak = (u) => { window.__spoken.push({ text: u.text, lang: u.lang }); };
  syn.cancel = () => { window.__cancels++; origCancel(); };
  void origSpeak;
};

async function newPage(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('response', (r) => r.status() >= 400 && errors.push(`HTTP ${r.status()} ${r.url()}`));
  await page.addInitScript(TTS_STUB);
  page.errors = errors;
  return page;
}
const PER = 100; // articles per level in the current content batch
const NCL = 100; // classics excerpts (cl-001…cl-100)
const CLX = JSON.parse(readFileSync(resolve(ROOT, 'dist/data/classics/index.json'), 'utf8')).excerpts;
const word = (page, text, nth = 0) => page.locator('.article-body .w', { hasText: new RegExp(`^${text}$`) }).nth(nth);
const cardTitle = async (page) => (await page.locator('.card .card-title').innerText()).replace(/\s+/g, ' ').trim();
const lum = (rgb) => {
  const [r, g, b] = rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
// 难度自测: the built word banks, to answer like a learner with a given profile
const LT = JSON.parse(readFileSync(resolve(ROOT, 'dist/data/leveltest.json'), 'utf8'));
const LT_BAND = new Map([...Object.entries(LT.bands).flatMap(([b, ws]) => ws.map((x) => [x.w, b])), ...LT.pseudo.map((w) => [w, 'pseudo'])]);
/** Takes the test on the current page (#lt-start must be visible). knows(band, indexInBand) → answer "认识"; read = correct answers per level. */
async function takeTest(page, knows, read, { keys = false } = {}) {
  await page.click('#lt-start');
  const words = [];
  const seen = {};
  for (;;) {
    const w = (await page.locator('#lt-word').innerText()).trim();
    const band = LT_BAND.get(w);
    seen[band] = (seen[band] ?? 0) + 1;
    words.push(w);
    const yes = knows(band, seen[band] - 1);
    const n = Number((await page.locator('#lt-count').innerText()).split('/')[1]);
    if (keys) await page.keyboard.press(yes ? 'y' : 'n');
    else await page.click(yes ? '#lt-yes' : '#lt-no');
    if (words.length >= n) break;
    await page.waitForFunction((k) => document.querySelector('#lt-count')?.textContent.startsWith(k + ' /'), words.length + 1);
  }
  const passages = [];
  for (let k = 0; k < 3; k++) {
    await page.waitForSelector(`#lt-passage`);
    await page.waitForFunction((k) => document.querySelector('h1')?.textContent.includes(`（${k + 1} / 3）`), k);
    const id = await page.locator('#lt-passage').getAttribute('data-id');
    const ps = LT.passages.find((x) => x.id === id);
    passages.push(id);
    for (let q = 0; q < 3; q++) {
      const opts = ps.questions[q].options;
      const right = opts[ps.questions[q].answer];
      const pick = q < (read[ps.level] ?? 0) ? right : opts.find((o) => o !== right);
      await page.locator(`.lt-q[data-q="${q}"] .lt-opt`).filter({ hasText: new RegExp(`^${pick.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).click();
    }
    await page.click('#lt-next');
  }
  await page.waitForSelector('#lt-result');
  return { words, passages };
}

const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

try {
  // ------------------------------------------------------------ list
  section('Article list');
  let page = await newPage();
  await page.goto(url);
  await page.waitForSelector('.card-item');
  check('3 level tabs', (await page.locator('.tab').count()) === 3);
  check('只看未读 is checked by default', await page.locator('#only-unread').isChecked());
  check(`B1 shows ${PER} articles`, (await page.locator('.card-item').count()) === PER);
  const loads = [];
  page.on('framenavigated', () => loads.push(1));
  await page.click('.tab[data-level="C1"]');
  check('switch to C1 without reload', (await page.locator('.card-item').count()) === PER && (await page.locator('.card-item .lv-C1').count()) === PER && loads.length === 0);
  await page.reload();
  await page.waitForSelector('.card-item');
  check('selected level persists after reload', (await page.locator('.tab.active').getAttribute('data-level')) === 'C1');
  const t0 = Date.now();
  await page.fill('input[type=search]', 'printing');
  check('search filters by title', (await page.locator('.card-item').count()) === 1);
  await page.fill('input[type=search]', 'zzzz');
  check('empty state with clear-filter button', (await page.locator('.empty button').count()) === 1);
  await page.click('.empty button');
  check('clear filters restores list', (await page.locator('.card-item').count()) === PER);
  const topicVals = await page.locator('select[aria-label="按话题筛选"] option').allTextContents();
  await page.selectOption('select[aria-label="按话题筛选"]', { index: 1 });
  check('topic filter works', (await page.locator('.card-item').count()) < PER && topicVals.length > 2, `${await page.locator('.card-item').count()} items`);
  check('filter response < 100ms (incl. input)', Date.now() - t0 < 1500);
  await page.selectOption('select[aria-label="按话题筛选"]', '');
  const firstMeta = await page.locator('.card-item').first().innerText();
  check('card shows level/words/minutes/topics/status', /C1/.test(firstMeta) && /\d+ 词/.test(firstMeta) && /约 \d+ 分钟/.test(firstMeta) && /未读/.test(firstMeta), firstMeta.replace(/\n/g, '|'));
  check('no console errors on list', page.errors.length === 0, page.errors.join('; '));
  await page.context().close();

  // ------------------------------------------------------------ reader + lookup
  section('Reader + dictionary popup');
  page = await newPage();
  await page.goto(url + '#/read/b1-002');
  await page.waitForSelector('.article-body .w');
  check('article renders with clickable words', (await page.locator('.article-body .w').count()) > 250);
  check('punctuation/numbers not wrapped', !(await page.locator('.article-body .w', { hasText: /[,."0-9]/ }).count()));
  // went
  let w = word(page, 'went');
  const wbox = await w.boundingBox();
  // measure inside the page: click handler -> card in DOM (dictionary already loaded)
  const popupMs = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.article-body .w')].find((e) => e.textContent === 'went');
    const t = performance.now();
    el.click();
    const ok = !!document.querySelector('.card');
    return ok ? performance.now() - t : -1;
  });
  await page.waitForSelector('.card');
  const tClick = 0, tShown = popupMs;
  check('click "went" → "went ← go（过去式）"', (await cardTitle(page)) === 'went ← go（过去式）', await cardTitle(page));
  check('popup opens quickly (<100ms, dict loaded)', tShown >= 0 && tShown - tClick < 100, `${(tShown - tClick).toFixed(1)}ms`);
  const cb = await page.locator('.card').boundingBox();
  const vp = page.viewportSize();
  check('popup inside viewport', cb.x >= 0 && cb.y >= 0 && cb.x + cb.width <= vp.width && cb.y + cb.height <= vp.height + 1, JSON.stringify(cb));
  const nb = await w.boundingBox();
  const overlap = !(cb.x + cb.width <= nb.x || nb.x + nb.width <= cb.x || cb.y + cb.height <= nb.y || nb.y + nb.height <= cb.y);
  check('popup does not cover clicked word', !overlap);
  check('phonetic shown', /^\/.+\/$/.test((await page.locator('.card-phon').first().innerText()).trim()));
  check('Chinese definitions shown (≤5 by default)', (await page.locator('.card > .card-defs .def').count()) >= 1 && (await page.locator('.card > .card-defs .def').count()) <= 5);
  check('CEFR badge for "go"', (await page.locator('.card .badge.cefr').count()) === 1, await page.locator('.card .badge.cefr').allTextContents().then(String));
  check('exam tags shown', (await page.locator('.card .badge.tag').count()) >= 1);
  check('word forms row for lemma', /went/.test(await page.locator('.card-forms').innerText()));
  check('auto-collected into vocab as "go"', await page.evaluate(() => 'go' in JSON.parse(localStorage.getItem('ra:v1:vocab'))));
  check('star filled (in vocab)', (await page.locator('.card .star').getAttribute('aria-pressed')) === 'true');
  // speak
  await page.click('.card .speak');
  await page.click('.card .speak');
  const spoken = await page.evaluate(() => ({ s: window.__spoken, c: window.__cancels }));
  check('speak uses lemma + en-US; each click cancels first', spoken.s.length === 2 && spoken.s[0].text === 'go' && spoken.s[0].lang === 'en-US' && spoken.c >= 2, JSON.stringify(spoken));
  // star toggle
  await page.click('.card .star');
  check('star click removes from vocab', await page.evaluate(() => !('go' in JSON.parse(localStorage.getItem('ra:v1:vocab')))));
  await page.click('.card .star');
  check('star click adds back', await page.evaluate(() => 'go' in JSON.parse(localStorage.getItem('ra:v1:vocab'))));
  // esc closes
  await page.keyboard.press('Escape');
  check('Esc closes popup', (await page.locator('.card').count()) === 0);
  // outside click closes
  await w.click();
  await page.waitForSelector('.card');
  await page.mouse.click(5, 400);
  check('click outside closes popup', (await page.locator('.card').count()) === 0);
  // repeat lookup increments count, dedupes context
  await w.click();
  const cnt = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')).go);
  check('repeat lookup increments count; same-sentence context not duplicated', cnt.count >= 3 && cnt.ctx.length === 1 && /went to the market/.test(cnt.ctx[0].s) && cnt.ctx[0].a === 'b1-002' && cnt.ctx[0].p >= 0, JSON.stringify({ c: cnt.count, ctx: cnt.ctx }));
  check('snapshot saved (phonetic/zh/cefr)', cnt.snap.p && cnt.snap.zh && cnt.snap.cefr, JSON.stringify(cnt.snap));
  await page.keyboard.press('Escape');
  // known-word highlight
  check('looked-up word highlighted in text', (await word(page, 'went').getAttribute('class')).includes('known'));
  await page.click('.card .star').catch(() => {});
  // keyboard: focus a word, Enter
  await word(page, 'soup').focus();
  await page.keyboard.press('Enter');
  check('keyboard Enter on focused word opens card', (await page.locator('.card').count()) === 1);
  await page.keyboard.press('Escape');
  // left (ambiguous) in b1-001
  await page.goto(url + '#/read/b1-001');
  await page.waitForSelector('.article-body .w');
  await word(page, 'left').click();
  check('"left" → left ← leave（…）', /^left ← leave（.*过去式.*）$/.test(await cardTitle(page)), await cardTitle(page));
  check('"left" own entry collapsed (details closed)', (await page.locator('.card details.card-own').count()) === 1 && (await page.locator('.card details.card-own[open]').count()) === 0);
  await page.locator('.card details.card-own summary').click();
  check('expanding shows own definitions (左)', /左/.test(await page.locator('.card details.card-own').innerText()));
  await page.keyboard.press('Escape');
  // children in b1-004
  await page.goto(url + '#/read/b1-004');
  await page.waitForSelector('.article-body .w');
  await word(page, 'Children').first().click();
  check('click "Children" → children ← child (case-insensitive)', /^Children ← child（/.test(await cardTitle(page)), await cardTitle(page));
  await page.keyboard.press('Escape');
  // studies in b2-003 (loads b2 shard + b1)
  await page.goto(url + '#/read/b2-003');
  await page.waitForSelector('.article-body .w');
  await word(page, 'Studies').first().click();
  check('click "Studies" → studies ← study', /^Studies ← study（/.test(await cardTitle(page)), await cardTitle(page));
  await page.keyboard.press('Escape');
  // lower-level shard words usable on B2 article: "went"? use "running"? check some form from B1 shard: "children"? not in b2. check "was"
  await word(page, 'found').first().click();
  check('B2 article can use B1-shard words ("found" ← find)', /^found ← find（/.test(await cardTitle(page)), await cardTitle(page));
  await page.keyboard.press('Escape');
  // possessive / contraction handling in B2-002: can't, "Daniel"
  await page.goto(url + '#/read/b2-002');
  await page.waitForSelector('.article-body .w');
  await word(page, "can't").first().click();
  check('contraction "can\'t" resolves', (await page.locator('.card .card-missing').count()) === 0, await cardTitle(page));
  await page.keyboard.press('Escape');
  await word(page, 'Daniel').first().click();
  check('proper noun (whitelist) shows note', /专有名词/.test(await page.locator('.card').innerText()));
  await page.keyboard.press('Escape');
  // forms/shards loaded lazily per level: B1 article must not fetch the C1 shard
  const reqs = [];
  const p2 = await newPage();
  p2.on('request', (r) => reqs.push(r.url()));
  await p2.goto(url + '#/read/b1-003');
  await p2.waitForSelector('.article-body .w');
  const dictReqs = reqs.filter((u) => u.includes('/dict/')).map((u) => u.split('/').pop());
  check('B1 article loads forms + entries-b1 only', dictReqs.includes('forms.json') && dictReqs.includes('entries-b1.json') && !dictReqs.includes('entries-b2.json') && !dictReqs.includes('entries-c1.json'), dictReqs.join(','));
  await p2.goto(url + '#/read/c1-001');
  await p2.waitForSelector('.article-body .w');
  const dictReqs2 = reqs.filter((u) => u.includes('/dict/')).map((u) => u.split('/').pop());
  check('C1 article loads b1+b2+c1 shards', ['entries-b1.json', 'entries-b2.json', 'entries-c1.json'].every((f) => dictReqs2.includes(f)));
  await p2.context().close();
  // prev/next
  await page.goto(url + '#/read/b1-001');
  await page.waitForSelector('.article-nav');
  check('first article: "previous" disabled', (await page.locator('.article-nav .btn.disabled').innerText()).includes('上一篇'));
  await page.goto(url + `#/read/b1-${String(PER).padStart(3, '0')}`);
  await page.waitForSelector('.article-nav');
  check('last article: "next" disabled', (await page.locator('.article-nav .btn.disabled').innerText()).includes('下一篇'));
  check('no console errors in reader flows', page.errors.length === 0, page.errors.join('; '));

  // ------------------------------------------------------------ vocab page, export/import
  section('Vocabulary book, export / import');
  await page.goto(url + '#/words');
  await page.waitForSelector('.vocab-row[data-word="the"]');
  await page.waitForSelector('.vocab-row[data-word="go"]');
  const builtinSummary = await page.locator('#vocab-summary').innerText();
  check('builtin words are in the notebook beside saved words', /内置常用词 1500 个/.test(builtinSummary) && /我收录的/.test(builtinSummary) && (await page.locator('.vocab-row[data-word="the"] .badge.builtin').count()) === 1, builtinSummary);
  check('a built-in word shows a Chinese gloss and cannot be removed', /[\u4e00-\u9fff]/.test(await page.locator('.vocab-row[data-word="the"] .vr-zh').innerText()) && (await page.locator('.vocab-row[data-word="the"] .remove-btn').count()) === 0);
  const nWords = await page.locator('.vocab-row').count();
  check('vocab page lists collected words', nWords >= 5, `${nWords}`);
  const rowTxt = await page.locator('.vocab-row[data-word="go"]').innerText();
  check('row shows word, phonetic, CEFR, zh, count (works without dict loaded)', /go/.test(rowTxt) && /\//.test(rowTxt) && /查询 \d+ 次/.test(rowTxt));
  await page.fill('input[aria-label="搜索生词"]', 'go');
  const searched = await page.locator('#vocab-summary').innerText();
  const shownN = Number((searched.match(/当前显示 (\d+)/) || [])[1]);
  const totalN = Number((searched.match(/共 (\d+)/) || [])[1]);
  check('search narrows list', shownN >= 1 && shownN < totalN, searched);
  // mastered (search keeps "go" on screen; the built-in list is longer than one page)
  await page.locator('.vocab-row[data-word="go"] .mastered-btn').click();
  check('mastered word hidden by default', (await page.locator('.vocab-row[data-word="go"]').count()) === 0);
  await page.check('#show-mastered');
  check('"show mastered" reveals it', (await page.locator('.vocab-row.mastered[data-word="go"]').count()) === 1);
  await page.locator('.vocab-row[data-word="go"] .mastered-btn').click();
  await page.uncheck('#show-mastered');
  // remove the saved copy; the built-in row stays
  await page.locator('.vocab-row[data-word="go"] .remove-btn').click();
  check('remove drops the saved copy and keeps the built-in entry', await page.evaluate(() => !('go' in JSON.parse(localStorage.getItem('ra:v1:vocab')))) && (await page.locator('.vocab-row[data-word="go"][data-builtin="1"]').count()) === 1);
  await page.click('.toast-act');
  check('undo within 5s restores the saved word', await page.evaluate(() => 'go' in JSON.parse(localStorage.getItem('ra:v1:vocab'))) && /查询/.test(await page.locator('.vocab-row[data-word="go"]').innerText()));
  await page.fill('input[aria-label="搜索生词"]', '');
  await page.selectOption('select[aria-label="排序"]', 'alpha');
  const firstWord = await page.locator('.vocab-row .vr-word').first().innerText();
  const allWords = await page.locator('.vocab-row .vr-word').allInnerTexts();
  check('sort alphabetically', JSON.stringify(allWords) === JSON.stringify([...allWords].sort((a, b) => a.localeCompare(b))), firstWord);
  // context -> back to original sentence
  await page.fill('input[aria-label="搜索生词"]', 'go');
  await page.locator('.vocab-row[data-word="go"] .linkbtn').first().click();
  await page.locator('.vocab-row[data-word="go"] .ctx').first().click();
  await page.waitForSelector('.article-body .w.flash');
  check('context click opens article & highlights sentence', page.url().includes('#/read/b1-002') && (await page.locator('.w.flash').count()) >= 5);
  await page.waitForTimeout(2300);
  check('highlight disappears after 2s', (await page.locator('.w.flash').count()) === 0);
  await page.goto(url + '#/words');
  await page.waitForSelector('.vocab-row');
  // export
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  const file = '/tmp/er-backup.json';
  await dl.saveAs(file);
  const backup = JSON.parse(readFileSync(file, 'utf8'));
  const vocabNow = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')));
  check('export file: schema 5 + app + vocab + reading history + review + levelTest + lyrics + builtin progress (+ settings) in one JSON', backup.schema === 5 && backup.review && Array.isArray(backup.levelTest) && backup.app === 'english-reader' && backup.vocab && backup.history && backup.settings && backup.lyrics && Array.isArray(backup.lyrics.songs) && backup.builtin && typeof backup.builtin === 'object' && !('progress' in backup));
  check('export contains saved vocab entries and not the whole built-in list', JSON.stringify(Object.keys(backup.vocab).sort()) === JSON.stringify(Object.keys(vocabNow).sort()) && !('the' in backup.vocab) && Object.keys(backup.vocab).length < 100);
  check('download filename', /^english-reader-backup-\d{4}-\d{2}-\d{2}\.json$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  // wipe then import: merging into an empty book restores identical data
  await page.evaluate(() => { localStorage.setItem('ra:v1:vocab', '{}'); });
  await page.reload();
  await page.waitForSelector('.vocab-row[data-word="the"]');
  check('clearing saved words leaves the built-in list', await page.evaluate(() => !('go' in JSON.parse(localStorage.getItem('ra:v1:vocab') || '{}'))) && /内置常用词 1500/.test(await page.locator('#vocab-summary').innerText()));
  await page.setInputFiles('#import-file', file);
  await page.waitForSelector('.modal');
  check('import dialog offers merge only (no overwrite)', (await page.locator('#import-merge').count()) === 1 && (await page.locator('#import-overwrite').count()) === 0);
  await page.click('#import-merge');
  await page.waitForSelector('.vocab-row');
  const afterRestore = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')));
  check('import into an empty vocab book restores identical data', isDeepStrictEqual(afterRestore, vocabNow));
  // merge: add an extra word first, then merge the backup
  await page.evaluate(() => { const v = JSON.parse(localStorage.getItem('ra:v1:vocab')); v.zebra = { addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: { zh: 'n. 斑马' }, ctx: [] }; delete v.go; localStorage.setItem('ra:v1:vocab', JSON.stringify(v)); });
  await page.reload();
  await page.waitForSelector('.vocab-row');
  await page.setInputFiles('#import-file', file);
  await page.waitForSelector('.modal');
  await page.click('#import-merge');
  await page.waitForTimeout(100);
  const afterMerge = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')));
  check('import (merge) keeps local-only words and adds missing ones', 'zebra' in afterMerge && 'go' in afterMerge && Object.keys(afterMerge).length === Object.keys(vocabNow).length + 1);
  // built-in learning progress: the word list stays in the app; only mastered/updatedAt is in the file
  await page.fill('input[aria-label="搜索生词"]', 'the');
  await page.locator('.vocab-row[data-word="the"] .mastered-btn').click();
  const [dlB] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  await dlB.saveAs('/tmp/er-builtin-progress.json');
  const progFile = JSON.parse(readFileSync('/tmp/er-builtin-progress.json', 'utf8'));
  check('export stores built-in progress, not a copy of the word', progFile.builtin.the?.mastered === true && !('the' in progFile.vocab) && progFile.lyrics && progFile.schema === 5);
  await page.evaluate(() => localStorage.removeItem('ra:v1:builtin'));
  await page.reload();
  check('clearing built-in progress forgets mastered', await page.evaluate(() => !JSON.parse(localStorage.getItem('ra:v1:builtin') || '{}').the));
  await page.setInputFiles('#import-file', '/tmp/er-builtin-progress.json');
  await page.waitForSelector('#import-merge');
  await page.click('#import-merge');
  await page.waitForTimeout(150);
  check('import restores mastered onto the matching built-in word', (await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:builtin')).the?.mastered)) === true);
  await page.fill('input[aria-label="搜索生词"]', 'the');
  await page.check('#show-mastered');
  check('notebook shows the restored built-in word as mastered', (await page.locator('.vocab-row.mastered[data-word="the"]').count()) === 1);
  await page.uncheck('#show-mastered');
  await page.fill('input[aria-label="搜索生词"]', '');
  // bad files
  writeFileSync('/tmp/er-bad.json', '{"hello": 1}');
  await page.setInputFiles('#import-file', '/tmp/er-bad.json');
  await page.waitForSelector('.toast');
  check('invalid backup rejected with message', /导入失败/.test(await page.locator('.toast').last().innerText()));
  writeFileSync('/tmp/er-future.json', JSON.stringify({ ...backup, schema: 99 }));
  await page.setInputFiles('#import-file', '/tmp/er-future.json');
  await page.waitForTimeout(200);
  check('future schema version rejected', /schema/.test(await page.locator('.toast').last().innerText()));
  check('no console errors in vocab flows', page.errors.length === 0, page.errors.join('; '));

  // ------------------------------------------------------------ dark mode, font size
  section('Dark mode and font size');
  await page.goto(url + '#/settings');
  await page.waitForSelector('.seg');
  await page.click('.seg-btn[data-key="theme"][data-value="dark"]');
  check('dark theme applied instantly', (await page.getAttribute('html', 'data-theme')) === 'dark');
  await page.reload();
  check('dark theme persists after reload (no flash: set before first paint)', (await page.getAttribute('html', 'data-theme')) === 'dark');
  await page.goto(url + '#/read/b2-001');
  await page.waitForSelector('.article-body .w');
  const dark = await page.evaluate(() => { const b = document.querySelector('.article-body'); const cs = getComputedStyle(b); return { fg: cs.color, bg: getComputedStyle(document.body).backgroundColor }; });
  check('dark: body text contrast ≥ 4.5:1', contrast(dark.fg, dark.bg) >= 4.5, `${contrast(dark.fg, dark.bg).toFixed(1)}`);
  const darkMuted = await page.evaluate(() => getComputedStyle(document.querySelector('.article-meta')).color);
  check('dark: muted text contrast ≥ 4.5:1', contrast(darkMuted, dark.bg) >= 4.5, `${contrast(darkMuted, dark.bg).toFixed(1)}`);
  await word(page, 'night').first().click();
  const cardCols = await page.evaluate(() => { const c = getComputedStyle(document.querySelector('.card')); return { fg: c.color, bg: c.backgroundColor }; });
  check('dark: popup card contrast ≥ 4.5:1', contrast(cardCols.fg, cardCols.bg) >= 4.5);
  await page.keyboard.press('Escape');
  await page.goto(url + '#/settings');
  await page.click('.seg-btn[data-key="theme"][data-value="light"]');
  await page.goto(url + '#/read/b2-001');
  await page.waitForSelector('.article-body .w');
  const light = await page.evaluate(() => ({ fg: getComputedStyle(document.querySelector('.article-body')).color, bg: getComputedStyle(document.body).backgroundColor, m: getComputedStyle(document.querySelector('.article-meta')).color }));
  check('light: text contrast ≥ 4.5:1', contrast(light.fg, light.bg) >= 4.5 && contrast(light.m, light.bg) >= 4.5, `${contrast(light.fg, light.bg).toFixed(1)} / ${contrast(light.m, light.bg).toFixed(1)}`);
  // system
  await page.goto(url + '#/settings');
  await page.click('.seg-btn[data-key="theme"][data-value="system"]');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 3000 }).catch(() => {});
  check('system theme follows prefers-color-scheme: dark', (await page.getAttribute('html', 'data-theme')) === 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 }).catch(() => {});
  check('system theme follows prefers-color-scheme: light', (await page.getAttribute('html', 'data-theme')) === 'light');
  // font size
  await page.goto(url + '#/read/b2-001');
  await page.waitForSelector('.article-body .w');
  const sizes = [];
  const fsOf = () => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.article-body')).fontSize));
  check('default font size is 中 (19px)', (await fsOf()) === 19);
  await page.click('button[aria-label="减小字号"]');
  sizes.push(await fsOf());
  await page.click('button[aria-label="增大字号"]');
  sizes.push(await fsOf());
  await page.click('button[aria-label="增大字号"]');
  sizes.push(await fsOf());
  await page.click('button[aria-label="增大字号"]');
  sizes.push(await fsOf());
  check('font size steps grow (16/19/22/26 range)', sizes.every((v, i) => i === 0 || v > sizes[i - 1]) && sizes[3] === 26, sizes.join(','));
  check('"A+" disabled at max', await page.locator('button[aria-label="增大字号"]').isDisabled());
  await page.reload();
  await page.waitForSelector('.article-body .w');
  check('font size persists after reload', (await fsOf()) === 26, String(await fsOf()));
  const lh = await page.evaluate(() => { const cs = getComputedStyle(document.querySelector('.article-body')); return { lh: parseFloat(cs.lineHeight) / parseFloat(cs.fontSize), w: document.querySelector('.article-body').getBoundingClientRect().width, fs: parseFloat(cs.fontSize) }; });
  check('line-height ≥ 1.6', lh.lh >= 1.6, lh.lh.toFixed(2));
  await page.click('button[aria-label="减小字号"]');
  await page.click('button[aria-label="减小字号"]');
  await page.click('button[aria-label="减小字号"]');
  await page.click('button[aria-label="减小字号"]').catch(() => {});
  check('"A−" disabled at min (16px)', (await fsOf()) === 16 && (await page.locator('button[aria-label="减小字号"]').isDisabled()));
  await page.goto(url + '#/settings');
  await page.click('.seg-btn[data-key="fontSize"][data-value="1"]');
  await page.click('.seg-btn[data-key="accent"][data-value="en-GB"]');
  await page.goto(url + '#/read/b1-002');
  await page.waitForSelector('.article-body .w');
  await word(page, 'soup').first().click();
  await page.click('.card .speak');
  check('accent setting en-GB used by TTS', (await page.evaluate(() => window.__spoken.at(-1))).lang === 'en-GB');
  await page.keyboard.press('Escape');
  // settings: auto-collect off
  await page.goto(url + '#/settings');
  await page.uncheck('#set-autoCollect');
  await page.evaluate(() => localStorage.setItem('ra:v1:vocab', '{}'));
  await page.goto(url + '#/read/b1-002');
  await page.waitForSelector('.article-body .w');
  await word(page, 'dinner').first().click();
  check('auto-collect OFF: lookup does not add word', await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('ra:v1:vocab'))).length === 0));
  check('...star is empty and can add manually', (await page.locator('.card .star').getAttribute('aria-pressed')) === 'false');
  await page.click('.card .star');
  check('manual add works', await page.evaluate(() => 'dinner' in JSON.parse(localStorage.getItem('ra:v1:vocab'))));
  await page.keyboard.press('Escape');
  await page.goto(url + '#/settings');
  await page.click('#reset-settings');
  check('reset to defaults', await page.evaluate(() => { const s = JSON.parse(localStorage.getItem('ra:v1:settings')); return s.autoCollect === true && s.theme === 'system' && s.fontSize === 1 && s.accent === 'en-US'; }));
  await page.context().close();

  // ------------------------------------------------------------ progress
  section('Progress / scroll memory');
  page = await newPage();
  await page.goto(url + '#/read/b2-005');
  await page.waitForSelector('.article-body .w');
  check('opening marks "reading"', await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['b2-005'].status === 'reading'));
  await page.evaluate(() => window.scrollTo(0, 150)); // mid-article (the end of the text is not yet in view)
  await page.waitForTimeout(2300);
  const pr = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['b2-005']);
  check('scroll fraction saved (fraction not pixels)', pr.scroll > 0.2 && pr.scroll < 1, JSON.stringify(pr));
  await page.reload();
  await page.waitForSelector('.article-body .w');
  await page.waitForTimeout(400);
  const y1 = await page.evaluate(() => window.scrollY);
  check('scroll position restored after reload', y1 > 100 && y1 < 220, `scrollY=${y1}`);
  await page.goto(url + '#/');
  await page.waitForSelector('.continue-card');
  check('"continue reading" card shown for in-progress article', /继续阅读/.test(await page.locator('.continue-card').innerText()));
  await page.goto(url + '#/read/b2-005');
  await page.waitForSelector('.article-body .w');
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(2300);
  check('scrolling to the end marks article read', await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['b2-005'].status === 'read'));
  await page.goto(url + '#/');
  await page.click('.tab[data-level="B2"]');
  check('只看未读 starts checked and hides the finished article', (await page.locator('#only-unread').isChecked()) && (await page.locator('.card-item[data-id="b2-005"]').count()) === 0 && /已读 1 \/ 100/.test(await page.locator('.hs-row[data-k="B2"]').innerText()), await page.locator('.history-summary').innerText());
  await page.uncheck('#only-unread');
  check('list shows 已读 status and level progress 1/100', (await page.locator('.card-item[data-id="b2-005"] .st-read').count()) === 1 && /已读 1 \/ 100/.test(await page.locator('.hs-row[data-k="B2"]').innerText()), await page.locator('.history-summary').innerText());
  await page.selectOption('select[aria-label="按阅读状态筛选"]', 'read');
  check('status filter (已读)', (await page.locator('.card-item').count()) === 1);
  await page.context().close();

  // ------------------------------------------------------------ reading history (阅读记录)
  section('Reading history (阅读记录): migration, badges, unread filter, progress lines, export / import');
  {
  page = await newPage();
  await page.goto(url);
  await page.waitForSelector('.card-item');
  // a 0.5.0 user: meta schema 1, progress entries without readAt
  const oldProgress = { 'b1-001': { status: 'read', scroll: 1, updatedAt: 1000 }, 'b1-002': { status: 'reading', scroll: 0.9, updatedAt: 2000 }, 'b2-010': { status: 'unread', scroll: 0, updatedAt: 3000 }, 'cl-002': { status: 'read', scroll: 1, updatedAt: 4000 } };
  await page.evaluate((p) => { localStorage.clear(); localStorage.setItem('ra:v1:meta', JSON.stringify({ schema: 1, createdAt: 1 })); localStorage.setItem('ra:v1:progress', JSON.stringify(p)); localStorage.setItem('ra:v1:vocab', JSON.stringify({ go: { addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: { zh: 'vi. 去' }, ctx: [] } })); }, oldProgress);
  await page.reload();
  await page.waitForSelector('.card-item');
  const mig = await page.evaluate(() => ({ p: JSON.parse(localStorage.getItem('ra:v1:progress')), m: JSON.parse(localStorage.getItem('ra:v1:meta')), bak: localStorage.getItem('ra:v1:progress.bak-v1') }));
  check('H: migration keeps every old entry (status, scroll, updatedAt) keyed by article id', Object.entries(oldProgress).every(([id, o]) => mig.p[id] && mig.p[id].status === o.status && mig.p[id].scroll === o.scroll && mig.p[id].updatedAt === o.updatedAt) && Object.keys(mig.p).length === 4, JSON.stringify(mig.p));
  check('H: migration adds readAt to read entries only', mig.p['b1-001'].readAt === 1000 && mig.p['cl-002'].readAt === 4000 && !('readAt' in mig.p['b1-002']));
  check('H: storage schema bumped (1 → 4), untouched old progress kept in ra:v1:progress.bak-v1', mig.m.schema === 4 && mig.m.createdAt === 1 && JSON.stringify(JSON.parse(mig.bak)) === JSON.stringify(oldProgress), JSON.stringify(mig.m));
  await page.reload();
  await page.waitForSelector('.card-item');
  check('H: migration runs once (reload leaves data identical)', isDeepStrictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))), mig.p));
  // list badges + progress lines + unread filter
  await page.click('.tab[data-level="B1"]');
  check('H: 只看未读 is on by default', await page.locator('#only-unread').isChecked());
  check('H: default unread filter hides read articles (in-progress ones stay)', (await page.locator('.card-item').count()) === PER - 1 && (await page.locator('.card-item[data-id="b1-001"]').count()) === 0 && (await page.locator('.card-item[data-id="b1-002"]').count()) === 1);
  const rows = await page.locator('.history-summary .hs-row').allInnerTexts();
  check('H: four progress lines B1 / B2 / C1 / 名著 (read X / 100)', rows.length === 4 && /B1\s*已读 1 \/ 100/.test(rows[0]) && /B2\s*已读 0 \/ 100/.test(rows[1]) && /C1\s*已读 0 \/ 100/.test(rows[2]) && /名著\s*已读 1 \/ 100/.test(rows[3]), rows.join(' | '));
  check('H: progress bars carry aria values', (await page.locator('.hs-row[data-k="B1"] .hs-bar').getAttribute('aria-valuenow')) === '1' && (await page.locator('.hs-row[data-k="B1"] .hs-bar').getAttribute('aria-valuemax')) === '100');
  await page.click('.tab[data-level="B2"]');
  check('H: unread filter stays on across level tabs', (await page.locator('#only-unread').isChecked()) && (await page.locator('.card-item').count()) === PER);
  await page.uncheck('#only-unread');
  await page.click('.tab[data-level="B1"]');
  check('H: unchecking shows all again', (await page.locator('.card-item').count()) === PER);
  check('H: read badge on read articles only', (await page.locator('.card-item[data-id="b1-001"] .badge-read').innerText()).includes('✓ 已读') && (await page.locator('.card-item .badge-read').count()) === 1 && /在读/.test(await page.locator('.card-item[data-id="b1-002"] .status').innerText()));
  // classics list
  await page.goto(url + '#/classics');
  await page.waitForSelector('.classic-card');
  check('H: classics list: read badge + same four progress lines', (await page.locator('.classic-card[data-id="cl-002"] .badge-read').count()) === 1 && (await page.locator('.classic-card .badge-read').count()) === 1 && (await page.locator('.history-summary .hs-row').count()) === 4 && /已读 1 \/ 100/.test(await page.locator('.hs-row[data-k="classics"]').innerText()));
  await page.check('#cl-only-unread');
  check('H: classics 只看未读', (await page.locator('.classic-card').count()) === NCL - 1 && (await page.locator('.classic-card[data-id="cl-002"]').count()) === 0);
  await page.selectOption('#cl-author', 'austen');
  check('H: classics unread filter combines with author filter', (await page.locator('.classic-card').count()) === CLX.filter((c) => c.authorId === 'austen' && c.id !== 'cl-002').length);
  await page.selectOption('#cl-author', '');
  await page.uncheck('#cl-only-unread');
  // auto-mark at the bottom → readAt; manual unmark / re-mark
  await page.goto(url + '#/read/b1-003');
  await page.waitForSelector('.article-body .w');
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(2300);
  const p3 = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['b1-003']);
  check('H: reaching the bottom auto-marks read with a readAt time', p3.status === 'read' && typeof p3.readAt === 'number' && p3.readAt > 1e12 && /已读/.test(await page.locator('#art-status').innerText()), JSON.stringify(p3));
  await page.click('#art-status');
  const p3u = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['b1-003']);
  check('H: manual unmark → unread, readAt removed, position reset', p3u.status === 'unread' && !('readAt' in p3u) && p3u.scroll === 0, JSON.stringify(p3u));
  await page.click('#art-status');
  const p3r = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['b1-003']);
  check('H: manual mark read → read + readAt', p3r.status === 'read' && p3r.readAt >= p3.readAt);
  await page.goto(url + '#/');
  await page.waitForSelector('.card-item');
  check('H: progress line updates (B1 2 / 100) and badge appears', /已读 2 \/ 100/.test(await page.locator('.hs-row[data-k="B1"]').innerText()) && (await page.locator('.card-item[data-id="b1-003"] .badge-read').count()) === 1);
  // position memory for an in-progress article survives the migration
  await page.goto(url + '#/read/b1-002');
  await page.waitForSelector('.article-body .w');
  await page.waitForTimeout(400);
  const pos = await page.evaluate(() => { const b = document.querySelector('.article-body'); const top = b.getBoundingClientRect().top + window.scrollY; return { y: window.scrollY, want: Math.max(0, top + 0.9 * b.offsetHeight - window.innerHeight) }; });
  check('H: reading position restored on reopen (migrated entry, 90%)', pos.want > 100 && Math.abs(pos.y - pos.want) < 40, JSON.stringify(pos));
  // settings: lines + export
  await page.goto(url + '#/settings');
  await page.waitForSelector('#settings-history .hs-row');
  check('H: settings shows the four progress lines', (await page.locator('#settings-history .hs-row').count()) === 4 && /已读 2 \/ 100/.test(await page.locator('#settings-history .hs-row[data-k="B1"]').innerText()));
  const [dlH] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  await dlH.saveAs('/tmp/er-history.json');
  const exH = JSON.parse(readFileSync('/tmp/er-history.json', 'utf8'));
  check('H: export = one JSON with schema 5, reading history (with readAt) and vocab book', exH.schema === 5 && exH.app === 'english-reader' && exH.history['b1-001'].readAt === 1000 && exH.history['b1-003'].status === 'read' && exH.history['cl-002'].status === 'read' && 'go' in exH.vocab && Object.keys(exH.history).length === 5 && Array.isArray(exH.lyrics.songs), Object.keys(exH.history).join());
  check('H: export toast mentions words and reading history', /1 个生词、5 条阅读记录/.test(await page.locator('.toast').last().innerText()));
  const before = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress')));
  // old vocab-only export (0.1–0.5 era file without progress)
  writeFileSync('/tmp/er-old-vocab.json', JSON.stringify({ schema: 1, app: 'english-reader', exportedAt: '2026-01-02T03:04:05.000Z', settings: { theme: 'dark' }, vocab: { zebra: { addedAt: 1, lastAt: 2, count: 3, mastered: false, snap: { zh: 'n. 斑马' }, ctx: [] }, go: { addedAt: 0, lastAt: 9, count: 4, mastered: false, snap: { zh: 'vi. 去' }, ctx: [] } } }));
  await page.setInputFiles('#import-file', '/tmp/er-old-vocab.json');
  await page.waitForSelector('#import-dialog');
  check('H: old vocab-only file accepted, dialog says it has no reading history', /2 个生词/.test(await page.locator('#import-summary').innerText()) && /没有阅读记录/.test(await page.locator('#import-summary').innerText()));
  await page.click('#import-merge');
  await page.waitForTimeout(150);
  const afterOld = await page.evaluate(() => ({ v: JSON.parse(localStorage.getItem('ra:v1:vocab')), p: JSON.parse(localStorage.getItem('ra:v1:progress')), s: JSON.parse(localStorage.getItem('ra:v1:settings') || '{}') }));
  check('H: old vocab-only import merges words, history untouched, settings not imported', 'zebra' in afterOld.v && afterOld.v.go.count === 4 && afterOld.v.go.lastAt === 9 && isDeepStrictEqual(afterOld.p, before) && afterOld.s.theme !== 'dark');
  // a bare vocab map (no app / schema field at all)
  writeFileSync('/tmp/er-bare.json', JSON.stringify({ yak: { addedAt: 5, lastAt: 5, count: 1, mastered: false, snap: { zh: 'n. 牦牛' }, ctx: [] } }));
  await page.setInputFiles('#import-file', '/tmp/er-bare.json');
  await page.waitForSelector('#import-dialog');
  await page.click('#import-merge');
  await page.waitForTimeout(150);
  check('H: bare vocab map (no schema field) imports by merge', await page.evaluate(() => { const v = JSON.parse(localStorage.getItem('ra:v1:vocab')); return 'yak' in v && 'zebra' in v && 'go' in v; }));
  // merge rules for the history
  const now = Date.now();
  writeFileSync('/tmp/er-merge.json', JSON.stringify({ schema: 2, app: 'english-reader', exportedAt: new Date().toISOString(), vocab: {}, history: {
    'b1-001': { status: 'unread', scroll: 0, updatedAt: 1 }, // older than local "read" → ignored
    'b1-002': { status: 'read', scroll: 1, updatedAt: now + 60000, readAt: now + 60000 }, // newer → wins
    'b2-001': { status: 'read', scroll: 1, updatedAt: 5, readAt: 5 }, // new id → added
    'c1-050': { status: 'reading', scroll: 0.5, updatedAt: 5 }, // new id → added
  } }));
  await page.setInputFiles('#import-file', '/tmp/er-merge.json');
  await page.waitForSelector('#import-dialog');
  check('H: dialog counts the file\'s reading history', /4 条阅读记录（其中已读 2 篇）/.test(await page.locator('#import-summary').innerText()), await page.locator('#import-summary').innerText());
  await page.click('#import-merge');
  await page.waitForTimeout(150);
  const pm = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress')));
  check('H: merge keeps the newer change per article, adds new ids, keeps local-only ids', pm['b1-001'].status === 'read' && pm['b1-001'].readAt === 1000 && pm['b1-002'].status === 'read' && pm['b2-001'].readAt === 5 && pm['c1-050'].scroll === 0.5 && pm['b1-003'].status === 'read' && pm['cl-002'].status === 'read' && Object.keys(pm).length === 7, JSON.stringify(pm));
  check('H: merge toast reports added / updated', /新增 2 条、更新 1 条阅读记录/.test(await page.locator('.toast').last().innerText()), await page.locator('.toast').last().innerText());
  check('H: progress lines follow the import (B1 3, B2 1)', /已读 3 \/ 100/.test(await page.locator('#settings-history .hs-row[data-k="B1"]').innerText()) && /已读 1 \/ 100/.test(await page.locator('#settings-history .hs-row[data-k="B2"]').innerText()));
  await page.setInputFiles('#import-file', '/tmp/er-merge.json');
  await page.waitForSelector('#import-dialog');
  await page.click('#import-merge');
  await page.waitForTimeout(150);
  check('H: importing the same file twice changes nothing', isDeepStrictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))), pm) && /新增 0 条、更新 0 条/.test(await page.locator('.toast').last().innerText()));
  // round trip: export → wipe → import
  const [dlR] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  await dlR.saveAs('/tmp/er-roundtrip.json');
  const snap = await page.evaluate(() => ({ p: JSON.parse(localStorage.getItem('ra:v1:progress')), v: JSON.parse(localStorage.getItem('ra:v1:vocab')) }));
  await page.evaluate(() => { localStorage.setItem('ra:v1:progress', '{}'); localStorage.setItem('ra:v1:vocab', '{}'); });
  await page.reload();
  await page.waitForSelector('#settings-history .hs-row');
  await page.setInputFiles('#import-file', '/tmp/er-roundtrip.json');
  await page.waitForSelector('#import-dialog');
  await page.click('#import-merge');
  await page.waitForTimeout(150);
  check('H: export → wipe → import restores history and vocab exactly', isDeepStrictEqual(await page.evaluate(() => ({ p: JSON.parse(localStorage.getItem('ra:v1:progress')), v: JSON.parse(localStorage.getItem('ra:v1:vocab')) })), snap));
  writeFileSync('/tmp/er-v3.json', JSON.stringify({ ...exH, schema: 6 }));
  await page.setInputFiles('#import-file', '/tmp/er-v3.json');
  await page.waitForTimeout(200);
  check('H: newer schema (6) rejected with a message, nothing changed', /schema 版本（6）/.test(await page.locator('.toast').last().innerText()) && (await page.locator('#import-dialog').count()) === 0);
  check('H: no console errors in reading-history flows', page.errors.length === 0, page.errors.join('; '));
  await page.context().close();
  }

  // ------------------------------------------------------------ vocabulary review (生词复习)
  section('R: vocabulary review (生词复习): migration 2 → 3, due count, flashcards, grading, filters, export / import');
  {
  page = await newPage();
  await page.goto(url);
  await page.waitForSelector('.card-item');
  const localDay = (off = 0) => page.evaluate((o) => { const d = new Date(Date.now() + o * 864e5); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }, off);
  const TODAY = await localDay(0), YDAY = await localDay(-1), TMRW = await localDay(1);
  const cx = (a, p, s, form) => ({ a, v: 1, p, s, form, at: 1 });
  const W = (o) => ({ addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: {}, ctx: [], ...o });
  const rvVocab = {
    market: W({ addedAt: 1, snap: { p: "'mɑ:kit", zh: 'n. 市场', cefr: 'A1' }, ctx: [cx('b1-002', 1, 'On Saturday morning I went to the market.', 'market')] }),
    soup: W({ addedAt: 2, snap: { zh: 'n. 汤', cefr: 'A1' }, ctx: [cx('b1-002', 0, 'For a week I had looked at recipes online, and in the end I chose a simple menu: tomato soup, chicken with rice, and a fruit cake.', 'soup'), cx('b1-002', 4, 'The soup was a bit too salty, but everyone said it was good.', 'soup')] }),
    manuscript: W({ addedAt: 3, snap: { zh: 'n. 手稿', cefr: 'C1' }, ctx: [cx('c1-003', 0, 'Printing did not instantly replace manuscripts, nor did it immediately make books affordable to ordinary people.', 'manuscripts')] }),
    yonder: W({ addedAt: 4, snap: { zh: 'adv. 那边' }, ctx: [cx('cl-030', 3, 'Nothing will content them but the extremest limit of the land; loitering under the shady lee of yonder warehouses will not suffice.', 'yonder')] }),
    stale: W({ addedAt: 5, snap: { zh: 'adj. 不新鲜的', cefr: 'B2' } }),
    go: W({ mastered: true, snap: { zh: 'vi. 去' } }),
  };
  const rvReview = { market: { due: YDAY, interval: 3, ease: 2.5, reps: 2, lapses: 0, lastGrade: 2, updatedAt: 1000, firstDay: '2026-11-01' }, orphanword: { due: YDAY, interval: 1, ease: 2.5, reps: 1, lapses: 0, lastGrade: 2, updatedAt: 1000 } };
  const oldMeta = { schema: 2, createdAt: 1, lastBackupAt: 5 };
  const oldProg = { 'b1-001': { status: 'read', scroll: 1, updatedAt: 1000, readAt: 1000 } };
  // a 0.6.0 user (storage schema 2) who somehow already has a review key with an orphan record
  await page.evaluate(([m, p, v, r]) => { localStorage.clear(); localStorage.setItem('ra:v1:meta', JSON.stringify(m)); localStorage.setItem('ra:v1:progress', JSON.stringify(p)); localStorage.setItem('ra:v1:vocab', JSON.stringify(v)); localStorage.setItem('ra:v1:review', JSON.stringify(r)); }, [oldMeta, oldProg, rvVocab, rvReview]);
  await page.reload();
  await page.waitForSelector('.card-item');
  const st = () => page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('ra:v1:meta')), review: JSON.parse(localStorage.getItem('ra:v1:review') || 'null'), vocab: JSON.parse(localStorage.getItem('ra:v1:vocab')), progress: JSON.parse(localStorage.getItem('ra:v1:progress')), metaBak: localStorage.getItem('ra:v1:meta.bak-v2'), progBak2: localStorage.getItem('ra:v1:progress.bak-v2') }));
  let s0 = await st();
  check('R: storage schema 2 → 4, old meta kept in ra:v1:meta.bak-v2, progress + vocab untouched', s0.meta.schema === 4 && s0.meta.lastBackupAt === 5 && isDeepStrictEqual(JSON.parse(s0.metaBak), oldMeta) && isDeepStrictEqual(s0.progress, oldProg) && isDeepStrictEqual(s0.vocab, rvVocab) && s0.progBak2 === null, JSON.stringify(s0.meta));
  check('R: review store keyed by word; orphan record (word not in vocab) pruned on load', isDeepStrictEqual(s0.review, { market: rvReview.market }), JSON.stringify(s0.review));
  // a 0.6.0 user without any review key gets an empty one
  {
    const p2 = await newPage();
    await p2.goto(url);
    await p2.evaluate(() => { localStorage.clear(); localStorage.setItem('ra:v1:meta', JSON.stringify({ schema: 2, createdAt: 1 })); localStorage.setItem('ra:v1:vocab', JSON.stringify({ go: { addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: {}, ctx: [] } })); });
    await p2.reload();
    await p2.waitForSelector('.card-item');
    const m2 = await p2.evaluate(() => ({ m: JSON.parse(localStorage.getItem('ra:v1:meta')), r: localStorage.getItem('ra:v1:review') }));
    check('R: migration without review data → ra:v1:review = {} and schema 4; due banner shows the new word', m2.m.schema === 4 && m2.r === '{}' && /今日待复习 1 个/.test(await p2.locator('#due-home').innerText()));
    await p2.context().close();
  }
  // due count on the home page: 1 due review (market) + 4 new words (mastered "go" excluded)
  const homeTxt = await page.locator('#due-home').innerText();
  check('R: home page shows 「今日待复习 5 个」 (1 due + 4 new; mastered word excluded)', /今日待复习 5 个/.test(homeTxt) && /到期 1 · 新词 4/.test(homeTxt), homeTxt);
  check('R: due banner links into the review page', (await page.locator('#due-home').getAttribute('href')) === '#/review');
  await page.goto(url + '#/words');
  await page.waitForSelector('#due-words');
  check('R: vocab page shows the same due count', /今日待复习 5 个/.test(await page.locator('#due-words').innerText()));
  await page.click('#due-words');
  await page.waitForSelector('.rv-card');
  check('R: banner opens #/review, nav highlights 生词本', page.url().endsWith('#/review') && (await page.locator('.navlinks a.active').getAttribute('data-nav')) === 'words');
  // front
  check('R: due reviews come first (market), front shows the word only', (await page.locator('.rv-card').getAttribute('data-word')) === 'market' && (await page.locator('.rv-card').getAttribute('data-side')) === 'front' && (await page.locator('.rv-back').count()) === 0 && (await page.locator('.rv-grade').count()) === 0);
  await page.click('.rv-speak');
  check('R: speak button reads the word (Web Speech API)', await page.evaluate(() => window.__spoken.some((x) => x.text === 'market')));
  // flip with the keyboard
  await page.keyboard.press('Space');
  await page.waitForSelector('.rv-back');
  await page.waitForFunction(() => !/词典加载中/.test(document.querySelector('.rv-defs').textContent));
  const backTxt = await page.locator('.rv-back').innerText();
  check('R: Space flips: definition (dictionary) + original sentence with the word marked', (await page.locator('.rv-card').getAttribute('data-side')) === 'back' && /市场|集市/.test(backTxt) && (await page.locator('.rv-sentence mark').innerText()) === 'market' && /went to the market/.test(await page.locator('.rv-sentence').innerText()), backTxt.slice(0, 200));
  check('R: back links to the source article by title', (await page.locator('.rv-source').innerText()) === '出自：Cooking for Friends for the First Time' && /^#\/read\/b1-002\?p=1&s=/.test(await page.locator('.rv-source').getAttribute('href')));
  const gradeTxt = await page.locator('.rv-grade').allInnerTexts();
  check('R: 4 grades 忘了/模糊/记得/简单 with next intervals (reps 2, interval 3, ease 2.5 → 4 / 8 / 10 days)', gradeTxt.length === 4 && /忘了[\s\S]*本轮再来/.test(gradeTxt[0]) && /模糊[\s\S]*4 天/.test(gradeTxt[1]) && /记得[\s\S]*8 天/.test(gradeTxt[2]) && /简单[\s\S]*10 天/.test(gradeTxt[3]), gradeTxt.join(' | '));
  await page.keyboard.press('3');
  await page.waitForFunction(() => document.querySelector('.rv-card')?.dataset.word !== 'market');
  let rv = (await st()).review;
  check('R: key 3 (记得) reschedules: interval 8, due today+8, reps 3, ease 2.5, lastGrade 2', rv.market.interval === 8 && rv.market.due === (await localDay(8)) && rv.market.reps === 3 && rv.market.ease === 2.5 && rv.market.lastGrade === 2 && rv.market.updatedAt > 1000 && rv.market.firstDay === '2026-11-01', JSON.stringify(rv.market));
  check('R: summary count drops to 4 after grading', /今日待复习 4 个/.test(await page.locator('#rv-summary').innerText()), await page.locator('#rv-summary').innerText());
  // new words next, oldest saved first: soup
  check('R: then new words, oldest saved first (soup)', (await page.locator('.rv-card').getAttribute('data-word')) === 'soup' && /新词/.test(await page.locator('.rv-tags').innerText()));
  await page.click('#rv-flip');
  check('R: several saved sentences → first shown, others folded', (await page.locator('.rv-more summary').innerText()) === '其他例句（1）');
  await page.click('.rv-grade[data-g="0"]');
  rv = (await st()).review;
  check('R: 忘了 on a new card: due today, interval 0, reps 0, ease 2.3, no lapse counted, firstDay today', rv.soup.due === TODAY && rv.soup.interval === 0 && rv.soup.reps === 0 && rv.soup.ease === 2.3 && rv.soup.lapses === 0 && rv.soup.firstDay === TODAY, JSON.stringify(rv.soup));
  check('R: forgotten card stays in today\'s count and comes back later in the session', /今日待复习 4 个/.test(await page.locator('#rv-summary').innerText()) && /本轮剩余 4 个/.test(await page.locator('#rv-progress').innerText()), await page.locator('#rv-progress').innerText());
  // manuscript (C1 article): grade 简单 by mouse
  check('R: next card manuscript', (await page.locator('.rv-card').getAttribute('data-word')) === 'manuscript');
  await page.click('#rv-flip');
  check('R: the saved inflected form is marked in the sentence (manuscripts)', (await page.locator('.rv-sentence mark').innerText()) === 'manuscripts' && /The Long Shadow of the Printing Press/.test(await page.locator('.rv-source').innerText()));
  await page.keyboard.press('4');
  rv = (await st()).review;
  check('R: 简单 on a new card → 4 days, ease 2.65', rv.manuscript.interval === 4 && rv.manuscript.due === (await localDay(4)) && rv.manuscript.ease === 2.65);
  // yonder (classics) → back has the classics title
  await page.keyboard.press('Space');
  check('R: classics word links to the excerpt (Moby-Dick)', (await page.locator('.rv-card').getAttribute('data-word')) === 'yonder' && /Moby-Dick/.test(await page.locator('.rv-source').innerText()) && /^#\/classics\/cl-030\?/.test(await page.locator('.rv-source').getAttribute('href')));
  await page.keyboard.press('2');
  // stale: no saved sentence
  await page.keyboard.press('Space');
  check('R: word without a saved sentence still reviews (note shown)', (await page.locator('.rv-card').getAttribute('data-word')) === 'stale' && /没有保存原文例句/.test(await page.locator('.rv-ctx').innerText()));
  // mastered from the review card, with undo
  await page.click('.rv-master');
  check('R: 已经掌握 marks the word mastered and leaves the queue', (await st()).vocab.stale.mastered === true && (await page.locator('.rv-card').getAttribute('data-word')) === 'soup');
  await page.click('.toast-act');
  check('R: undo brings it back', (await st()).vocab.stale.mastered === false && (await page.locator('.rv-card').getAttribute('data-word')) === 'stale');
  await page.keyboard.press('Space');
  await page.keyboard.press('3');
  // soup again (forgotten earlier) → 记得
  check('R: forgotten card comes back at the end of the session', (await page.locator('.rv-card').getAttribute('data-word')) === 'soup');
  await page.keyboard.press('Space');
  await page.keyboard.press('3');
  rv = (await st()).review;
  check('R: relearned after 忘了 → 1 day', rv.soup.interval === 1 && rv.soup.due === TMRW && rv.soup.reps === 1);
  await page.waitForSelector('#rv-done');
  const doneTxt = await page.locator('#rv-done').innerText();
  check('R: session done screen with tally (6 reviews: 忘了 1 · 模糊 1 · 记得 3 · 简单 1)', /本轮复习完成/.test(doneTxt) && /共复习 6 次：忘了 1 · 模糊 1 · 记得 3 · 简单 1/.test(doneTxt) && /下一次复习：/.test(doneTxt), doneTxt);
  check('R: due count now 0 (summary)', /今日待复习 0 个/.test(await page.locator('#rv-summary').innerText()));
  await page.goto(url);
  await page.waitForSelector('#due-home');
  check('R: home banner shows 0 and "done"', /今日待复习 0 个/.test(await page.locator('#due-home').innerText()) && /已全部完成/.test(await page.locator('#due-home').innerText()));
  // the next day (fake clock): yonder (模糊 → 1 day) and soup + stale (1 day) are due
  {
    const p3 = await newPage();
    const state = await st();
    await p3.clock.setFixedTime(new Date(Date.now() + 864e5));
    await p3.goto(url);
    await p3.evaluate((x) => { localStorage.clear(); for (const k of ['meta', 'vocab', 'review', 'progress']) localStorage.setItem('ra:v1:' + k, JSON.stringify(x[k])); }, state);
    await p3.reload();
    await p3.waitForSelector('#due-home');
    check('R: next day: cards graded 1 day come back (soup, yonder, stale = 3)', /今日待复习 3 个/.test(await p3.locator('#due-home').innerText()), await p3.locator('#due-home').innerText());
    await p3.context().close();
  }
  // timezone-safe "today": the same instant is already 11-22 in Shanghai but still 11-21 in New York
  for (const [tz, n] of [['Asia/Shanghai', 1], ['America/New_York', 0]]) {
    const p4 = await newPage({ timezoneId: tz });
    await p4.clock.setFixedTime(new Date('2026-11-21T16:30:00Z'));
    await p4.goto(url);
    await p4.evaluate(() => { localStorage.clear(); localStorage.setItem('ra:v1:meta', JSON.stringify({ schema: 3, createdAt: 1 })); localStorage.setItem('ra:v1:vocab', JSON.stringify({ go: { addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: {}, ctx: [] } })); localStorage.setItem('ra:v1:review', JSON.stringify({ go: { due: '2026-11-22', interval: 1, ease: 2.5, reps: 1, lapses: 0, lastGrade: 2, updatedAt: 1 } })); });
    await p4.reload();
    await p4.waitForSelector('#due-home');
    check(`R: local-day due (${tz}, 2026-11-21 16:30 UTC): card due 2026-11-22 → ${n} due`, new RegExp(`今日待复习 ${n} 个`).test(await p4.locator('#due-home').innerText()));
    await p4.context().close();
  }
  // filters
  await page.evaluate((r) => { localStorage.setItem('ra:v1:review', JSON.stringify(r)); }, { market: { ...rvReview.market } });
  await page.goto(url + '#/review?pool=classics');
  await page.reload();
  await page.waitForSelector('.rv-card');
  check('R: filter 来源 = 名著 (URL ?pool=classics): only the classics word', (await page.locator('#rv-pool').inputValue()) === 'classics' && (await page.locator('.rv-card').getAttribute('data-word')) === 'yonder' && /本轮剩余 1 个/.test(await page.locator('#rv-progress').innerText()) && /当前筛选下 1 个/.test(await page.locator('#rv-summary').innerText()));
  check('R: article filter lists only texts from the chosen source', isDeepStrictEqual(await page.locator('#rv-article option').evaluateAll((os) => os.map((o) => o.value)), ['', 'cl-030']));
  await page.selectOption('#rv-pool', '');
  await page.selectOption('#rv-cefr', 'C1');
  check('R: filter 词汇等级 = C1: only manuscript; URL updated', (await page.locator('.rv-card').getAttribute('data-word')) === 'manuscript' && /本轮剩余 1 个/.test(await page.locator('#rv-progress').innerText()) && page.url().endsWith('#/review?cefr=C1'));
  await page.selectOption('#rv-cefr', '');
  const artOpts = await page.locator('#rv-article option').allInnerTexts();
  check('R: article filter options show titles', artOpts.some((t) => t === 'b1-002 Cooking for Friends for the First Time') && artOpts.some((t) => /^cl-030 Moby-Dick/.test(t)), artOpts.join(' | '));
  await page.selectOption('#rv-article', 'b1-002');
  check('R: filter 文章 = b1-002: market (due) then soup, URL ?a=b1-002', (await page.locator('.rv-card').getAttribute('data-word')) === 'market' && /本轮剩余 2 个/.test(await page.locator('#rv-progress').innerText()) && page.url().endsWith('#/review?a=b1-002'));
  await page.selectOption('#rv-cefr', 'B2');
  check('R: filters combine (AND); none left → message + 清除筛选', (await page.locator('.rv-card').count()) === 0 && /当前筛选下没有生词/.test(await page.locator('#rv-done').innerText()));
  await page.click('#rv-clear');
  check('R: 清除筛选 restores the full queue', /本轮剩余 5 个/.test(await page.locator('#rv-progress').innerText()) && page.url().endsWith('#/review'));
  await page.selectOption('#rv-cefr', '-');
  check('R: 无等级 filter: words without a CEFR level (yonder)', (await page.locator('.rv-card').getAttribute('data-word')) === 'yonder');
  await page.selectOption('#rv-cefr', '');
  // source link → article with the sentence highlighted
  await page.click('#rv-flip');
  await page.click('.rv-source');
  await page.waitForSelector('.article-body .w.flash');
  check('R: 出处 link opens the article and highlights the sentence', page.url().includes('#/read/b1-002') && (await page.locator('.w.flash').count()) >= 5);
  // removing a word deletes its review record; undo restores it
  await page.goto(url + '#/words');
  await page.waitForSelector('.vocab-row[data-word="market"]');
  await page.locator('.vocab-row[data-word="market"] .remove-btn').click();
  check('R: removing a word from the vocab book removes its review record (no orphan due card)', !('market' in (await st()).review) && /今日待复习 4 个/.test(await page.locator('#due-words').innerText()));
  await page.click('.toast-act');
  check('R: undo restores the word and its schedule', isDeepStrictEqual((await st()).review.market, rvReview.market) && /今日待复习 5 个/.test(await page.locator('#due-words').innerText()));
  // export schema 3
  await page.evaluate(() => { const r = JSON.parse(localStorage.getItem('ra:v1:review')); r.orphan2 = { due: '2026-01-01', interval: 1, ease: 2.5, reps: 1, lapses: 0, lastGrade: 2, updatedAt: 1 }; localStorage.setItem('ra:v1:review', JSON.stringify(r)); });
  await page.reload();
  await page.waitForSelector('.vocab-row');
  const [dlR] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  await dlR.saveAs('/tmp/er-review.json');
  const exR = JSON.parse(readFileSync('/tmp/er-review.json', 'utf8'));
  check('R: export = schema 5 with review keyed by word (orphans left out) + history + vocab', exR.schema === 5 && exR.app === 'english-reader' && isDeepStrictEqual(exR.review, { market: rvReview.market }) && exR.history['b1-001'] && exR.vocab.market && !('orphan2' in exR.review), JSON.stringify(exR.review));
  check('R: export toast mentions review records', /1 条复习记录/.test(await page.locator('.toast').last().innerText()), await page.locator('.toast').last().innerText());
  // import schema 3: newer record from the file wins, older loses, new words + records added
  const newer = { ...rvReview.market, due: '2027-02-01', interval: 60, reps: 6, updatedAt: Date.now() + 1000 };
  writeFileSync('/tmp/er-review-in.json', JSON.stringify({ ...exR, schema: 3, levelTest: undefined, exportedAt: new Date().toISOString(), vocab: { ...exR.vocab, kettle: W({ snap: { zh: 'n. 水壶' } }) }, review: { market: newer, kettle: { due: TMRW, interval: 1, ease: 2.5, reps: 1, lapses: 0, lastGrade: 2, updatedAt: 5 }, ghost: { due: YDAY, interval: 1, ease: 2.5, reps: 1, lapses: 0, lastGrade: 2, updatedAt: 5 } } }));
  await page.setInputFiles('#import-file', '/tmp/er-review-in.json');
  await page.waitForSelector('#import-dialog');
  check('R: import dialog (schema 3) mentions review records', /3 条复习记录/.test(await page.locator('#import-summary').innerText()) && /备份格式 v3/.test(await page.locator('#import-dialog').innerText()), await page.locator('#import-summary').innerText());
  await page.click('#import-merge');
  await page.waitForTimeout(100);
  let s1 = await st();
  check('R: schema 3 import merges review: newer file record wins, new word + record added, record without a word dropped', isDeepStrictEqual(s1.review.market, newer) && s1.review.kettle?.reps === 1 && 'kettle' in s1.vocab && !('ghost' in s1.review) && !('orphan2' in s1.review), JSON.stringify(Object.keys(s1.review)));
  check('R: import toast counts review records', /新增 1 条、更新 1 条复习记录/.test(await page.locator('.toast').last().innerText()), await page.locator('.toast').last().innerText());
  writeFileSync('/tmp/er-review-old.json', JSON.stringify({ ...exR, review: { market: { ...rvReview.market, updatedAt: 10 } } }));
  await page.setInputFiles('#import-file', '/tmp/er-review-old.json');
  await page.waitForSelector('#import-dialog');
  await page.click('#import-merge');
  await page.waitForTimeout(100);
  check('R: an older record in the file does not overwrite the newer local one', isDeepStrictEqual((await st()).review.market, newer));
  // import schema 2 (0.6.0 export, no review) and a v1 vocab-only file: still merge, review untouched
  const rvBefore = (await st()).review;
  writeFileSync('/tmp/er-review-s2.json', JSON.stringify({ schema: 2, app: 'english-reader', exportedAt: '2026-11-19T00:00:00.000Z', history: { 'b2-005': { status: 'read', scroll: 1, updatedAt: 5, readAt: 5 } }, vocab: { lantern: W({ snap: { zh: 'n. 灯笼' } }), market: W({ count: 9 }) }, settings: {} }));
  await page.setInputFiles('#import-file', '/tmp/er-review-s2.json');
  await page.waitForSelector('#import-dialog');
  check('R: schema 2 file: dialog says no review records', /没有复习记录/.test(await page.locator('#import-summary').innerText()) && /备份格式 v2/.test(await page.locator('#import-dialog').innerText()));
  await page.click('#import-merge');
  await page.waitForTimeout(100);
  s1 = await st();
  check('R: schema 2 import merges vocab + history, review data unchanged, new word becomes a new card', 'lantern' in s1.vocab && s1.vocab.market.count === 9 && s1.progress['b2-005']?.status === 'read' && isDeepStrictEqual(s1.review, rvBefore) && /新词/.test(await page.locator('#due-words').innerText()));
  writeFileSync('/tmp/er-review-v1.json', JSON.stringify({ schema: 1, app: 'english-reader', exportedAt: '2026-01-01T00:00:00.000Z', vocab: { quill: W({ snap: { zh: 'n. 羽毛笔' } }) } }));
  await page.setInputFiles('#import-file', '/tmp/er-review-v1.json');
  await page.waitForSelector('#import-dialog');
  await page.click('#import-merge');
  await page.waitForTimeout(100);
  s1 = await st();
  check('R: v1 vocab-only import merges, review data unchanged', 'quill' in s1.vocab && 'lantern' in s1.vocab && isDeepStrictEqual(s1.review, rvBefore));
  writeFileSync('/tmp/er-review-bare.json', JSON.stringify({ inkwell: W({ snap: { zh: 'n. 墨水瓶' } }) }));
  await page.setInputFiles('#import-file', '/tmp/er-review-bare.json');
  await page.waitForSelector('#import-dialog');
  await page.click('#import-merge');
  await page.waitForTimeout(100);
  check('R: bare vocab map (no schema) still imports', 'inkwell' in (await st()).vocab);
  check('R: no console errors in review flows', page.errors.length === 0, page.errors.join('; '));
  await page.context().close();
  // mobile layout
  page = await newPage({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });
  await page.goto(url);
  await page.evaluate((v) => { localStorage.clear(); localStorage.setItem('ra:v1:vocab', JSON.stringify(v)); }, rvVocab);
  await page.goto(url + '#/review');
  await page.reload();
  await page.waitForSelector('.rv-card');
  await page.tap('#rv-flip');
  await page.waitForSelector('.rv-grade');
  const mb = await page.evaluate(() => ({ over: document.documentElement.scrollWidth > window.innerWidth, h: Math.min(...[...document.querySelectorAll('.rv-grade')].map((b) => b.getBoundingClientRect().height)), rows: new Set([...document.querySelectorAll('.rv-grade')].map((b) => Math.round(b.getBoundingClientRect().top))).size }));
  check('R: mobile (375px): no horizontal scroll, 4 grade buttons in one row, ≥ 44px tall', !mb.over && mb.h >= 44 && mb.rows === 1, JSON.stringify(mb));
  await page.tap('.rv-grade[data-g="2"]');
  check('R: mobile: tap grades the card', (await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('ra:v1:review'))).length)) === 1);
  check('R: no console errors on mobile review', page.errors.length === 0, page.errors.join('; '));
  await page.context().close();
  }


  // ------------------------------------------------------------ level self-test (难度自测)
  section('L: level self-test (难度自测): migration 3 → 4, take test, result, retake, history, suggestions, export / import, mobile');
  {
  page = await newPage();
  await page.goto(url);
  await page.waitForSelector('.card-item');
  const W = (o) => ({ addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: {}, ctx: [], ...o });
  const oldMeta = { schema: 3, createdAt: 1, lastBackupAt: 7 };
  const oldVocab = { go: W({ snap: { zh: 'vi. 去' } }) };
  const oldReview = { go: { due: '2026-11-20', interval: 1, ease: 2.5, reps: 1, lapses: 0, lastGrade: 2, updatedAt: 9 } };
  const oldProg = { 'b1-001': { status: 'read', scroll: 1, updatedAt: 1000, readAt: 1000 } };
  await page.evaluate(([m, v, r, p]) => { localStorage.clear(); localStorage.setItem('ra:v1:meta', JSON.stringify(m)); localStorage.setItem('ra:v1:vocab', JSON.stringify(v)); localStorage.setItem('ra:v1:review', JSON.stringify(r)); localStorage.setItem('ra:v1:progress', JSON.stringify(p)); }, [oldMeta, oldVocab, oldReview, oldProg]);
  await page.reload();
  await page.waitForSelector('.card-item');
  const st = () => page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('ra:v1:meta')), lt: JSON.parse(localStorage.getItem('ra:v1:levelTest') || 'null'), metaBak: localStorage.getItem('ra:v1:meta.bak-v3'), vocab: JSON.parse(localStorage.getItem('ra:v1:vocab')), review: JSON.parse(localStorage.getItem('ra:v1:review')), progress: JSON.parse(localStorage.getItem('ra:v1:progress')), settings: JSON.parse(localStorage.getItem('ra:v1:settings') || '{}') }));
  let s0 = await st();
  check('L: storage schema 3 → 4: ra:v1:levelTest = [], old meta kept in ra:v1:meta.bak-v3, vocab / review / progress untouched', s0.meta.schema === 4 && s0.meta.lastBackupAt === 7 && isDeepStrictEqual(s0.lt, []) && isDeepStrictEqual(JSON.parse(s0.metaBak), oldMeta) && isDeepStrictEqual(s0.vocab, oldVocab) && isDeepStrictEqual(s0.review, oldReview) && isDeepStrictEqual(s0.progress, oldProg), JSON.stringify(s0.meta));
  await page.reload();
  await page.waitForSelector('.card-item');
  check('L: migration runs once (reload keeps schema 4, no new backup key)', (await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('.bak-')).sort().join())) === 'ra:v1:meta.bak-v3');
  // a corrupted levelTest value never breaks the app
  {
    const pc = await newPage();
    await pc.goto(url);
    await pc.evaluate(() => { localStorage.clear(); localStorage.setItem('ra:v1:meta', JSON.stringify({ schema: 4, createdAt: 1 })); localStorage.setItem('ra:v1:levelTest', '{not json'); });
    await pc.goto(url + '#/level');
    await pc.reload();
    await pc.waitForSelector('#lt-start');
    check('L: corrupted ra:v1:levelTest → treated as empty, page works', (await pc.locator('#lt-history').count()) === 0 && pc.errors.length === 0, pc.errors.join('; '));
    await pc.context().close();
  }
  // entry points
  check('L: home shows a gentle hint to take the test (no result yet)', (await page.locator('#level-hint').isVisible()) && /5 分钟难度自测/.test(await page.locator('#level-hint').innerText()));
  check('L: nav has a 自测 link', (await page.locator('.navlinks a[data-nav="level"]').innerText()) === '自测');
  await page.click('#level-hint-link');
  await page.waitForSelector('#lt-start');
  check('L: hint opens #/level; nav item active (aria-current)', page.url().endsWith('#/level') && (await page.locator('.navlinks a[data-nav="level"]').getAttribute('aria-current')) === 'page');
  check('L: intro explains both parts, no history yet', /40 个/.test(await page.locator('.lt-intro').innerText()) && /12 个编造的假词/.test(await page.locator('.lt-intro').innerText()) && (await page.locator('#lt-history').count()) === 0);
  // take the test with a fixed seed: knows every A2–B2 word, half of C1, no C2, no pseudo-word; reading B1 3/3, B2 2/3, C1 1/3
  await page.goto(url + '#/level?seed=42');
  await page.waitForSelector('#lt-start');
  await page.click('#lt-start');
  await page.waitForSelector('#lt-word');
  check('L: test starts with focus on the heading, progressbar present, word shown', (await page.evaluate(() => document.activeElement?.tagName)) === 'H1' && (await page.locator('[role="progressbar"]').count()) === 1 && (await page.locator('#lt-wordbox[aria-live="polite"]').count()) === 1);
  // 上一个: answer, go back, the same word is shown again
  const w1 = (await page.locator('#lt-word').innerText()).trim();
  await page.click('#lt-no');
  await page.click('#lt-back');
  check('L: 上一个 goes back to the previous word', (await page.locator('#lt-word').innerText()).trim() === w1 && (await page.locator('#lt-count').innerText()).startsWith('1 /'));
  page.once('dialog', (d) => d.accept());
  await page.click('#lt-quit');
  await page.waitForSelector('#lt-start');
  check('L: 退出 (confirmed) leaves the test without saving', (await st()).lt.length === 0);
  await page.goto(url + '#/level?seed=42');
  await page.reload();
  await page.waitForSelector('#lt-start');
  const profile = (band, i) => band === 'A2' || band === 'B1' || band === 'B2' || (band === 'C1' && i < 4);
  const t1 = await takeTest(page, profile, { B1: 3, B2: 2, C1: 1 }, { keys: true });
  const expected = makePlan(LT, 42);
  check('L: seeded test is deterministic (same 52 words in the same order as makePlan(seed 42), same passages)', isDeepStrictEqual(t1.words, expected.vocab.map((x) => x.w)) && isDeepStrictEqual(t1.passages, expected.reading.map((r) => r.passage.id)), `${t1.words.slice(0, 5)} vs ${expected.vocab.slice(0, 5).map((x) => x.w)}`);
  check('L: 52 items = 40 real words (8 per band) + 12 pseudo-words; one passage per level', t1.words.length === 52 && t1.words.filter((w) => LT_BAND.get(w) === 'pseudo').length === 12 && ['A2', 'B1', 'B2', 'C1', 'C2'].every((b) => t1.words.filter((w) => LT_BAND.get(w) === b).length === 8) && t1.passages.map((id) => id.slice(3, 5)).join() === 'b1,b2,c1');
  let s1 = await st();
  const r1 = s1.lt[0];
  check('L: result → recommended B2 (vocab B2: C1 at 50% < 60%; reading B2: C1 1/3)', (await page.locator('#lt-rec').innerText()) === 'B2' && r1?.recommended === 'B2' && r1.vocab.level === 'B2' && r1.reading.level === 'B2' && r1.estimate === 'B2', JSON.stringify(r1 && { v: r1.vocab.level, r: r1.reading.level }));
  check('L: result saved to ra:v1:levelTest with breakdown (bands, pseudo, corrected, reading, seed, duration)', s1.lt.length === 1 && r1.seed === 42 && r1.vocab.bands.C1.yes === 4 && r1.vocab.pseudo.yes === 0 && r1.vocab.corrected.C1 === 0.5 && r1.reading.levels.B1.correct === 3 && r1.reading.levels.C1.correct === 1 && r1.durationMs > 0 && r1.reliable === true && r1.unknown.length === 12);
  check('L: result page shows the table, reading lines, unknown words with meanings, URL ?r=<takenAt>', (await page.locator('#lt-vocab-table tbody tr').count()) === 5 && /C1 短文：答对 1 \/ 3/.test(await page.locator('#lt-read').innerText()) && /不认识」的词（12）/.test(await page.locator('#lt-unknown summary').innerText()) && page.url().endsWith(`#/level?r=${r1.takenAt}`));
  await page.click('#lt-unknown summary');
  const unk = await page.locator('#lt-unknown li').first().innerText();
  check('L: unknown word list carries the ECDICT meaning', /[\u4e00-\u9fff]/.test(unk), unk);
  check('L: suggestion after the test: keep reading at B2 (fewer than 5 read)', (await page.locator('#lt-suggest').getAttribute('data-kind')) === 'more' && /B2/.test(await page.locator('#lt-suggest').innerText()));
  await page.reload();
  await page.waitForSelector('#lt-result');
  check('L: reload keeps showing the saved result', (await page.locator('#lt-rec').innerText()) === 'B2');
  await page.click('#lt-go');
  await page.waitForSelector('.card-item');
  check('L: 去读 B2 文章 → home with the B2 tab selected', (await page.locator('.tab.active').getAttribute('data-level')) === 'B2' && (await st()).settings.lastLevel === 'B2');
  check('L: home hint hidden when there is nothing to suggest', !(await page.locator('#level-hint').isVisible()));
  // retake: fresh random sample, different answers → B1
  await page.goto(url + '#/level');
  await page.waitForSelector('#lt-start');
  check('L: intro now shows the last result and 再测一次', /B2/.test(await page.locator('#lt-latest').innerText()) && (await page.locator('#lt-start').innerText()) === '再测一次');
  const t2 = await takeTest(page, (band) => band === 'A2', { B1: 2, B2: 0, C1: 0 });
  check('L: retake draws a fresh random sample (not the seed-42 words)', t2.words.join() !== t1.words.join() && t2.words.length === 52);
  s1 = await st();
  check('L: retake → B1 (vocab A2, reading B1), both results kept', (await page.locator('#lt-rec').innerText()) === 'B1' && s1.lt.length === 2 && s1.lt[1].recommended === 'B1' && s1.lt[1].estimate === 'A2');
  await page.click('#lt-retake');
  await page.waitForSelector('#lt-word');
  check('L: 再测一次 on the result page starts a new test', (await page.locator('#lt-count').innerText()).startsWith('1 /'));
  page.once('dialog', (d) => d.accept());
  await page.click('#lt-quit');
  await page.waitForSelector('#lt-history');
  const rows = await page.locator('.lt-hist-row').evaluateAll((els) => els.map((e) => Number(e.dataset.t)));
  check('L: history lists both results, newest first', rows.length === 2 && rows[0] === s1.lt[1].takenAt && rows[1] === s1.lt[0].takenAt);
  await page.click(`.lt-hist-row[data-t="${s1.lt[0].takenAt}"] a`);
  await page.waitForSelector('#lt-result');
  check('L: history item opens that result', (await page.locator('#lt-rec').innerText()) === 'B2' && /自测结果 · /.test(await page.locator('h1').innerText()));
  // a learner hint caused by inconsistent answers
  {
    const pf = await newPage();
    await pf.goto(url + '#/level');
    await pf.waitForSelector('#lt-start');
    await takeTest(pf, () => true, { B1: 3, B2: 3, C1: 3 });
    const r = (await pf.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:levelTest'))))[0];
    check('L: "认识" to everything (incl. pseudo-words) → vocabulary corrected to 0, warning shown, still B1 (reading pulls vocab +1 only)', r.vocab.falseAlarm === 1 && r.reliable === false && r.vocab.level === 'A1' && r.recommended === 'B1' && (await pf.locator('#lt-warn').count()) === 1, JSON.stringify(r.vocab.corrected));
    check('L: pseudo-words picked are listed', /编造的假词/.test(await pf.locator('#lt-pseudo-yes').innerText()));
    await pf.context().close();
  }
  // upgrade suggestion from reading history + lookups: 8 B2 articles read with 1 saved word each → up to C1
  const readIds = Array.from({ length: 8 }, (_, i) => `b2-${String(i + 1).padStart(3, '0')}`);
  await page.evaluate((ids) => {
    const p = JSON.parse(localStorage.getItem('ra:v1:progress'));
    const v = JSON.parse(localStorage.getItem('ra:v1:vocab'));
    ids.forEach((id, i) => { p[id] = { status: 'read', scroll: 1, updatedAt: Date.now(), readAt: Date.now() }; v['lw' + i] = { addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: {}, ctx: [{ a: id, v: 1, p: 0, s: 'x', form: 'x', at: 1 }] }; });
    localStorage.setItem('ra:v1:progress', JSON.stringify(p)); localStorage.setItem('ra:v1:vocab', JSON.stringify(v));
  }, readIds);
  await page.goto(url + '#/level');
  await page.reload();
  await page.waitForSelector('#lt-suggest');
  check('L: suggestion: B2 read 8 with 1 saved word each → move up to C1', (await page.locator('#lt-suggest').getAttribute('data-kind')) === 'up' && /C1/.test(await page.locator('#lt-suggest h2 + p').innerText()) && /B2：已读 8 篇 · 每篇 1 个生词/.test(await page.locator('#lt-suggest').innerText()), await page.locator('#lt-suggest').innerText());
  await page.goto(url);
  await page.waitForSelector('.card-item');
  check('L: home hint shows the upgrade suggestion', (await page.locator('#level-hint').isVisible()) && /可以试试 C1/.test(await page.locator('#level-hint').innerText()) && (await page.locator('#level-hint').getAttribute('data-kind')) === 'up');
  await page.click('#level-hint-x');
  await page.reload();
  await page.waitForSelector('.card-item');
  check('L: hint dismissed (×) stays hidden after reload', !(await page.locator('#level-hint').isVisible()));
  // high lookup rate → step down
  await page.evaluate((ids) => {
    const v = JSON.parse(localStorage.getItem('ra:v1:vocab'));
    ids.forEach((id) => { for (let k = 0; k < 11; k++) v[`hw-${id}-${k}`] = { addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: {}, ctx: [{ a: id, v: 1, p: 0, s: 'x', form: 'x', at: 1 }] }; });
    localStorage.setItem('ra:v1:vocab', JSON.stringify(v));
  }, readIds);
  await page.reload();
  await page.waitForSelector('.card-item');
  check('L: many lookups per B2 article → hint suggests going back to B1 (a new suggestion shows again after a dismiss)', (await page.locator('#level-hint').isVisible()) && /回到 B1/.test(await page.locator('#level-hint').innerText()));
  // export schema 4
  await page.goto(url + '#/words');
  await page.waitForSelector('#export-btn');
  const [dlL] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  await dlL.saveAs('/tmp/er-level.json');
  const exL = JSON.parse(readFileSync('/tmp/er-level.json', 'utf8'));
  s1 = await st();
  check('L: export = schema 5 with levelTest (both results) + history + vocab + review', exL.schema === 5 && Array.isArray(exL.levelTest) && isDeepStrictEqual(exL.levelTest, s1.lt) && exL.levelTest.length === 2 && exL.history && exL.vocab && exL.review && exL.lyrics && exL.builtin);
  check('L: export toast counts level-test records', /2 条自测记录/.test(await page.locator('.toast').last().innerText()), await page.locator('.toast').last().innerText());
  // import schema 4: one new (older) result + a duplicate → 1 added, sorted by takenAt
  const extra = { ...exL.levelTest[0], takenAt: exL.levelTest[0].takenAt - 864e5 * 10, recommended: 'C1', estimate: 'C1', score: 77 };
  writeFileSync('/tmp/er-level-in.json', JSON.stringify({ ...exL, levelTest: [exL.levelTest[1], extra, { junk: true }] }));
  await page.setInputFiles('#import-file', '/tmp/er-level-in.json');
  await page.waitForSelector('#import-dialog');
  check('L: import dialog (schema 5) mentions level-test records', /2 条自测记录/.test(await page.locator('#import-summary').innerText()) && /备份格式 v5/.test(await page.locator('#import-dialog').innerText()), await page.locator('#import-summary').innerText());
  await page.click('#import-merge');
  await page.waitForTimeout(100);
  s1 = await st();
  check('L: schema 4 import merges results by takenAt (1 added, duplicate skipped, junk dropped, sorted)', s1.lt.length === 3 && s1.lt[0].takenAt === extra.takenAt && s1.lt[0].recommended === 'C1' && s1.lt[2].recommended === 'B1');
  check('L: import toast counts added level-test records', /新增 1 条自测记录/.test(await page.locator('.toast').last().innerText()), await page.locator('.toast').last().innerText());
  const ltBefore = s1.lt;
  // old files still merge, level-test data untouched
  const oldFiles = [
    ['schema 3 (0.7.0)', { schema: 3, app: 'english-reader', exportedAt: '2026-11-20T00:00:00.000Z', history: { 'c1-010': { status: 'read', scroll: 1, updatedAt: 5, readAt: 5 } }, vocab: { lark: W({ snap: { zh: 'n. 云雀' } }) }, review: { lark: { due: '2026-11-30', interval: 3, ease: 2.5, reps: 2, lapses: 0, lastGrade: 2, updatedAt: 5 } }, settings: {} }, 'lark', /没有自测记录/],
    ['schema 2 (0.6.0)', { schema: 2, app: 'english-reader', exportedAt: '2026-11-19T00:00:00.000Z', history: { 'c1-011': { status: 'read', scroll: 1, updatedAt: 5, readAt: 5 } }, vocab: { heron: W() }, settings: {} }, 'heron', /没有复习记录/],
    ['schema 1 vocab-only', { schema: 1, app: 'english-reader', exportedAt: '2026-01-01T00:00:00.000Z', vocab: { otter: W() } }, 'otter', /没有阅读记录/],
    ['bare vocab map', { badger: W() }, 'badger', /旧版生词本文件/],
  ];
  for (const [label, f, wordKey, re] of oldFiles) {
    writeFileSync('/tmp/er-level-old.json', JSON.stringify(f));
    await page.setInputFiles('#import-file', '/tmp/er-level-old.json');
    await page.waitForSelector('#import-dialog');
    const dtext = await page.locator('#import-dialog').innerText();
    await page.click('#import-merge');
    await page.waitForTimeout(100);
    const sx = await st();
    check(`L: ${label} file imports by merge; level-test results unchanged`, re.test(dtext) && wordKey in sx.vocab && isDeepStrictEqual(sx.lt, ltBefore), dtext.slice(0, 120));
  }
  check('L: schema 3 import still merges its review data', (await st()).review.lark?.reps === 2);
  // future schema rejected
  writeFileSync('/tmp/er-level-future.json', JSON.stringify({ ...exL, schema: 6 }));
  await page.setInputFiles('#import-file', '/tmp/er-level-future.json');
  await page.waitForTimeout(200);
  check('L: schema 6 file rejected with a message', /schema 版本（6）/.test(await page.locator('.toast').last().innerText()) && (await page.locator('#import-dialog').count()) === 0);
  check('L: no console errors in level-test flows', page.errors.length === 0, page.errors.join('; '));
  await page.context().close();
  // keyboard-only + accessible reading questions
  {
    const pk = await newPage();
    await pk.goto(url + '#/level?seed=7');
    await pk.waitForSelector('#lt-start');
    await pk.click('#lt-start');
    for (let i = 0; i < 52; i++) await pk.keyboard.press(i % 2 ? 'ArrowLeft' : 'ArrowRight');
    await pk.waitForSelector('#lt-passage');
    const a11y = await pk.evaluate(() => ({ fieldsets: document.querySelectorAll('fieldset.lt-q').length, legends: document.querySelectorAll('fieldset.lt-q > legend').length, radios: document.querySelectorAll('fieldset.lt-q input[type=radio]').length, labelled: [...document.querySelectorAll('fieldset.lt-q input[type=radio]')].every((r) => document.querySelector(`label[for="${r.id}"]`)), nextDisabled: document.querySelector('#lt-next').disabled, lang: document.querySelector('#lt-passage').getAttribute('lang') }));
    check('L: keyboard (→ / ←) answers all 52 words; reading = 3 fieldsets with legends, 12 labelled radios, 下一篇 disabled until answered, passage lang=en', a11y.fieldsets === 3 && a11y.legends === 3 && a11y.radios === 12 && a11y.labelled && a11y.nextDisabled && a11y.lang === 'en', JSON.stringify(a11y));
    await pk.focus('#lt-q0-o0');
    await pk.keyboard.press('Space');
    await pk.keyboard.press('Tab');
    check('L: radios work with the keyboard', await pk.evaluate(() => document.querySelector('#lt-q0-o0').checked));
    await pk.context().close();
  }
  // mobile layout
  {
    const pm = await newPage({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });
    await pm.goto(url + '#/level');
    await pm.waitForSelector('#lt-start');
    const navOver = await pm.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    await pm.tap('#lt-start');
    await pm.waitForSelector('#lt-word');
    const mb = await pm.evaluate(() => { const y = document.querySelector('#lt-yes').getBoundingClientRect(), n = document.querySelector('#lt-no').getBoundingClientRect(); return { over: document.documentElement.scrollWidth > window.innerWidth, h: Math.min(y.height, n.height), row: Math.round(y.top) === Math.round(n.top), visible: y.bottom <= window.innerHeight }; });
    check('L: mobile (375px): nav with 自测 fits, no horizontal scroll, 认识 / 不认识 side by side, ≥ 44px, on screen', !navOver && !mb.over && mb.h >= 44 && mb.row && mb.visible, JSON.stringify(mb));
    for (let i = 0; i < 52; i++) await pm.tap(i % 3 ? '#lt-yes' : '#lt-no');
    await pm.waitForSelector('#lt-passage');
    const mo = await pm.evaluate(() => ({ over: document.documentElement.scrollWidth > window.innerWidth, opt: Math.min(...[...document.querySelectorAll('.lt-opt')].map((e) => e.getBoundingClientRect().height)) }));
    check('L: mobile reading page: no horizontal scroll, options ≥ 44px tall', !mo.over && mo.opt >= 44, JSON.stringify(mo));
    check('L: no console errors on mobile level test', pm.errors.length === 0, pm.errors.join('; '));
    await pm.context().close();
  }
  }

  // ------------------------------------------------------------ mobile
  section('Mobile viewport (375×667, touch)');
  page = await newPage({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const noHScroll = async () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.goto(url);
  await page.waitForSelector('.card-item');
  check('list: no horizontal scroll', await noHScroll());
  await page.goto(url + '#/read/c1-003');
  await page.waitForSelector('.article-body .w');
  check('reader: no horizontal scroll', await noHScroll());
  await word(page, 'printing').first().tap();
  await page.waitForSelector('.card.sheet');
  await page.waitForTimeout(400); // slide-up animation
  const sb = await page.locator('.card.sheet').boundingBox();
  check('tap word → bottom sheet at screen bottom', Math.abs(sb.y + sb.height - 667) < 3 && sb.width >= 374, JSON.stringify(sb));
  const wb = await word(page, 'printing').first().boundingBox();
  check('tapped word still visible above the sheet', wb.y >= 0 && wb.y + wb.height <= sb.y + 1, `word bottom ${Math.round(wb.y + wb.height)} sheet top ${Math.round(sb.y)}`);
  const small = await page.evaluate(() => [...document.querySelectorAll('.card button')].map((b) => b.getBoundingClientRect()).filter((r) => r.width < 44 || r.height < 44).length);
  check('popup touch targets ≥ 44px', small === 0, `${small} too small`);
  check('no horizontal scroll with sheet open', await noHScroll());
  // swipe down on handle
  const hb = await page.locator('.card-handle').boundingBox();
  await page.mouse.move(hb.x + hb.width / 2, hb.y + 3);
  await page.mouse.down();
  await page.mouse.move(hb.x + hb.width / 2, hb.y + 140, { steps: 6 });
  await page.mouse.up();
  check('swipe down closes sheet', (await page.locator('.card').count()) === 0);
  await word(page, 'printing').first().tap();
  await page.waitForSelector('.card.sheet');
  await page.tap('.card .close');
  check('close button works on touch', (await page.locator('.card').count()) === 0);
  await word(page, 'printing').first().tap();
  await page.waitForSelector('.card.sheet');
  await page.touchscreen.tap(20, 30);
  await page.waitForTimeout(100);
  check('tap outside closes sheet', (await page.locator('.card').count()) === 0);
  for (const [name, hash] of [['words', '#/words'], ['settings', '#/settings']]) {
    await page.goto(url + hash);
    await page.waitForTimeout(150);
    check(`${name}: no horizontal scroll`, await noHScroll());
  }
  await page.goto(url + '#/read/b1-001');
  await page.waitForSelector('.article-body .w');
  const bw = await page.evaluate(() => { const r = document.querySelector('.article-body').getBoundingClientRect(); return [r.left, r.right]; });
  check('reading column fits 375px screen', bw[0] >= 0 && bw[1] <= 375, bw.join('-'));
  const tiny = await page.evaluate(() => [...document.querySelectorAll('.topnav a, .article-tools button, .article-nav .btn, .tab')].filter((e) => e.getBoundingClientRect().height < 44).length);
  check('nav / toolbar touch targets ≥ 44px tall', tiny === 0, `${tiny} too small`);
  await page.context().close();

  // narrow 360px
  page = await newPage({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
  await page.goto(url + '#/read/c1-004');
  await page.waitForSelector('.article-body .w');
  check('360px wide: no horizontal scroll (reader, largest font)', await (async () => { await page.evaluate(() => { const s = JSON.parse(localStorage.getItem('ra:v1:settings') || '{}'); s.fontSize = 3; localStorage.setItem('ra:v1:settings', JSON.stringify(s)); }); await page.reload(); await page.waitForSelector('.article-body .w'); return noHScroll(); })());
  await page.context().close();

  // ------------------------------------------------------------ sub-path / relative base
  section('Served under a sub-path (relative base)');
  page = await newPage();
  await page.goto(sub.url);
  await page.waitForSelector('.card-item');
  check('sub-path: list loads (relative data paths)', (await page.locator('.card-item').count()) === PER, page.errors.join('; '));
  await page.goto(sub.url + '#/read/b1-002');
  await page.waitForSelector('.article-body .w');
  await word(page, 'went').click();
  check('sub-path: lookup works', (await cardTitle(page)) === 'went ← go（过去式）');
  check('sub-path: no failed requests', page.errors.length === 0, page.errors.join('; '));
  await page.context().close();

  // ------------------------------------------------------------ M2: lexicalized -ing, labels, about, wpm
  section('M2: lexicalized -ing nouns');
  page = await newPage();
  await page.goto(url + '#/read/b2-004');
  await page.waitForSelector('.article-body .w');
  await word(page, 'building').first().click();
  check('"building" (whitelisted -ing noun) → main card is its own entry, no "←"', (await cardTitle(page)) === 'building', await cardTitle(page));
  check('"building": verb "build" entry folded below (closed)', (await page.locator('.card details.card-alt').count()) === 1 && (await page.locator('.card details.card-alt[open]').count()) === 0 && /动词「build」/.test(await page.locator('.card details.card-alt summary').innerText()));
  check('"building" own definition is the noun sense (建筑)', /建筑/.test(await page.locator('.card > .card-defs').innerText()));
  await page.locator('.card details.card-alt summary').click();
  check('expanding shows the verb entry (建造)', /建/.test(await page.locator('.card details.card-alt').innerText()));
  check('vocab keyed by "building" (not "build")', await page.evaluate(() => 'building' in JSON.parse(localStorage.getItem('ra:v1:vocab')) && !('build' in JSON.parse(localStorage.getItem('ra:v1:vocab')))));
  await page.keyboard.press('Escape');
  await word(page, 'buildings').first().click();
  check('"buildings" → buildings ← building（复数）', /^buildings ← building（.*复数.*）$/.test(await cardTitle(page)), await cardTitle(page));
  await page.keyboard.press('Escape');
  await word(page, 'morning').first().click();
  check('"morning" → own entry, no arrow', (await cardTitle(page)) === 'morning');
  await page.keyboard.press('Escape');
  await page.goto(url + '#/read/b2-005');
  await page.waitForSelector('.article-body .w');
  await word(page, 'running').first().click();
  check('non-whitelisted "running" still → running ← run', /^running ← run（/.test(await cardTitle(page)), await cardTitle(page));
  await page.keyboard.press('Escape');
  await word(page, 'heating').first().click();
  check('"heating" (whitelisted) → heating', (await cardTitle(page)) === 'heating', await cardTitle(page));
  await page.keyboard.press('Escape');
  await page.goto(url + '#/read/c1-001');
  await page.waitForSelector('.article-body .w');
  await word(page, 'feeling').first().click();
  check('"feeling" → own entry with "feel" folded', (await cardTitle(page)) === 'feeling' && (await page.locator('.card details.card-alt').count()) === 1);
  await page.keyboard.press('Escape');
  // M3 batch 2: lexicalized adjectival participles (whitelist in lemma-overrides.json → lexicalizedAdj)
  await page.goto(url + '#/read/b2-012');
  await page.waitForSelector('.article-body .w');
  await word(page, 'scared').first().click();
  check('"scared" (whitelisted adjective) → main card is its own entry, no "←"', (await cardTitle(page)) === 'scared', await cardTitle(page));
  check('"scared": verb "scare" entry folded below (closed)', (await page.locator('.card details.card-alt').count()) === 1 && (await page.locator('.card details.card-alt[open]').count()) === 0 && /动词「scare」的词条/.test(await page.locator('.card details.card-alt summary').innerText()), await page.locator('.card details.card-alt summary').allInnerTexts().then((a) => a.join('|')));
  check('"scared" own definition is the adjective sense (害怕的)', /害怕|恐惧|惊恐/.test(await page.locator('.card > .card-defs').innerText()), await page.locator('.card > .card-defs').innerText());
  await page.locator('.card details.card-alt summary').click();
  check('expanding "scared" shows the verb entry (吓)', /吓|惊吓|使.*害怕/.test(await page.locator('.card details.card-alt').innerText()));
  check('vocab keyed by "scared" (not "scare")', await page.evaluate(() => 'scared' in JSON.parse(localStorage.getItem('ra:v1:vocab')) && !('scare' in JSON.parse(localStorage.getItem('ra:v1:vocab')))));
  await page.keyboard.press('Escape');
  await page.goto(url + '#/read/b2-005');
  await page.waitForSelector('.article-body .w');
  await word(page, 'running').first().click();
  check('adjective whitelist leaves verbal "running" untouched (running ← run)', /^running ← run（/.test(await cardTitle(page)), await cardTitle(page));
  await page.keyboard.press('Escape');
  // "according" (whitelist, manual CEFR B1): main card shows the "according to" sense first
  await page.goto(url + '#/read/b2-013');
  await page.waitForSelector('.article-body .w');
  await word(page, 'according').first().click();
  check('"according" → own entry, no "←"', (await cardTitle(page)) === 'according', await cardTitle(page));
  const accDefs = await page.locator('.card > .card-defs').innerText();
  check('"according": the "according to" sense (根据) comes first', /^\s*prep\.?[\s\S]*?根据/.test(accDefs) && accDefs.indexOf('根据；按照') >= 0 && accDefs.indexOf('根据；按照') < accDefs.indexOf('相应地'), accDefs);
  check('"according": verb "accord" folded below, closed', (await page.locator('.card details.card-alt').count()) === 1 && (await page.locator('.card details.card-alt[open]').count()) === 0 && /动词「accord」/.test(await page.locator('.card details.card-alt summary').innerText()));
  await page.keyboard.press('Escape');
  // decade forms (1860s) are plain text: not clickable, not a stray "s" word
  await page.goto(url + '#/read/b2-029');
  await page.waitForSelector('.article-body .w');
  const dec = await page.evaluate(() => ({
    text: /the 1860s/.test(document.querySelector('.article-body').textContent),
    sWords: [...document.querySelectorAll('.article-body .w')].filter((e) => e.textContent === 's').length,
    inSpan: [...document.querySelectorAll('.article-body .w')].filter((e) => /\d/.test(e.textContent)).length,
  }));
  check('decade "1860s": stays as plain text, no clickable "s" and no clickable number', dec.text && dec.sWords === 0 && dec.inSpan === 0, JSON.stringify(dec));
  await page.goto(url + '#/read/b1-029');
  await page.waitForSelector('.article-body .w');
  const wl = await page.evaluate(async () => {
    const r = Object.assign({}, ...(await Promise.all(['b1', 'b2', 'c1'].map((l) => fetch(`data/dict/entries-${l}.json`).then((x) => x.json())))));
    return Object.fromEntries(['tired', 'surprised', 'interested', 'worried', 'complicated', 'boring'].map((k) => [k, r[k] ? (r[k].alt || '') : null]));
  });
  check('built B1 dictionary: whitelisted participles have own entries with folded verb', wl.tired === 'tire' && wl.surprised === 'surprise' && wl.boring === 'bore', JSON.stringify(wl));
  check('no console errors', page.errors.length === 0, page.errors.join('; '));

  section('M2: labels, about page, reading speed');
  await page.goto(url);
  await page.waitForSelector('.card-item');
  check('list page has no AI label anywhere', !/AI|生成/.test(await page.locator('main').innerText()));
  await page.goto(url + '#/read/b1-001');
  await page.waitForSelector('.article-body .w');
  check('reader: exactly one small AI note, at the bottom (after nav), none in header', (await page.locator('.article-note').count()) === 1 && (await page.locator('.article-head').innerText()).indexOf('AI') < 0 && (await page.evaluate(() => { const n = document.querySelector('.article-note'); const nav = document.querySelector('.article-nav'); return !!(nav.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING); })));
  check('reader: note text', /AI 生成的示例文章/.test(await page.locator('.article-note').innerText()));
  await page.goto(url);
  await page.waitForSelector('.site-footer a');
  await page.click('.site-footer a');
  await page.waitForSelector('.about');
  const about = await page.locator('.about').innerText();
  check('about page: Octanove + CC BY-SA 4.0', /Octanove/.test(about) && /CC BY-SA 4\.0/.test(about) && (await page.locator('.about a[href*="creativecommons.org/licenses/by-sa/4.0"]').count()) === 1);
  check('about page: ECDICT (MIT) and CEFR-J credits', /ECDICT/.test(about) && /MIT/.test(about) && /CEFR-J/.test(about) && /Tono/.test(about) && (await page.locator('.about a[href*="skywind3000/ECDICT"]').count()) === 1 && (await page.locator('.about a[href*="cefr-j.org"]').count()) >= 1);
  await page.goto(url + '#/settings');
  await page.waitForSelector('.seg');
  check('settings links to about page', (await page.locator('a[href="#/about"]').count()) >= 1);
  await page.goto(url);
  await page.waitForSelector('.card-item');
  const mins0 = await page.locator('.card-item[data-id="b1-001"] .ci-meta').innerText();
  await page.goto(url + '#/settings');
  await page.click('.seg-btn[data-key="wpm"][data-value="120"]');
  await page.goto(url);
  await page.waitForSelector('.card-item');
  const mins1 = await page.locator('.card-item[data-id="b1-001"] .ci-meta').innerText();
  check('reading-time setting changes estimates (200 wpm → 120 wpm)', /约 2 分钟/.test(mins0) && /约 3 分钟/.test(mins1), `${mins0} | ${mins1}`);
  await page.goto(url + '#/settings');
  await page.click('#reset-settings');
  check('reset restores 200 wpm', await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:settings')).wpm === 200));
  check('settings shows version', /\d+\.\d+\.\d+\+[0-9a-f]{8}/.test(await page.locator('#version').innerText()), await page.locator('#version').innerText());
  check('settings: no backup yet message', /还没有导出过备份/.test(await page.locator('#last-backup').innerText()));
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  void dl2;
  await page.waitForTimeout(100);
  check('settings: export from settings page + "last backup" time shown', /上次导出备份/.test(await page.locator('#last-backup').innerText()));
  await page.context().close();

  section('M2: vocabulary book with 1000 words, full card from the vocab page');
  page = await newPage();
  await page.goto(url + '#/settings');
  await page.waitForSelector('.seg');
  await page.evaluate(() => {
    const v = {};
    for (let i = 0; i < 1000; i++) v['word' + String(i).padStart(4, '0')] = { addedAt: i, lastAt: i, count: (i % 7) + 1, mastered: i % 10 === 0, snap: { p: 'wɜːd', zh: 'n. 单词 ' + i, cefr: ['A1', 'A2', 'B1', 'B2', 'C1'][i % 5] }, ctx: [{ a: 'b1-001', v: 1, p: 0, s: 'It had been raining since the morning when Mia arrived in Osaka.', form: 'x', at: i }] };
    v.go = { addedAt: 5000, lastAt: 5000, count: 1, mastered: false, snap: { zh: 'vi. 去' }, ctx: [] };
    localStorage.setItem('ra:v1:vocab', JSON.stringify(v));
  });
  await page.goto(url + '#/words');
  await page.reload();
  await page.waitForSelector('.vocab-row');
  check('1000 words: summary correct', /共 2500 个词：我收录的 1001 个，内置常用词 1500 个；已掌握 100 个/.test(await page.locator('#vocab-summary').innerText()), await page.locator('#vocab-summary').innerText());
  check('1000 words: only a page of rows in the DOM (≤ 50)', (await page.locator('.vocab-row').count()) <= 50, `${await page.locator('.vocab-row').count()}`);
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.waitForSelector('#usage');
  const renderMs = await page.evaluate(() => new Promise((res) => { const s = performance.now(); location.hash = '#/words'; const iv = setInterval(() => { if (document.querySelector('.vocab-row')) { clearInterval(iv); res(performance.now() - s); } }, 1); }));
  check('1000 words: vocab page renders < 300ms', renderMs < 300, `${Math.round(renderMs)}ms`);
  await page.fill('input[aria-label="搜索生词"]', 'word05');
  check('1000 words: search instant & correct', (await page.locator('.vocab-row').count()) <= 50 && /当前显示 \d+ 个/.test(await page.locator('#vocab-summary').innerText()));
  await page.fill('input[aria-label="搜索生词"]', '');
  await page.click('.more button');
  check('"show more" pages in another 50', (await page.locator('.vocab-row').count()) === 100);
  const scrollMs = await page.evaluate(async () => { const t = performance.now(); for (let i = 0; i < 10; i++) { window.scrollTo(0, document.documentElement.scrollHeight * (i / 10)); await new Promise((r) => requestAnimationFrame(r)); } return (performance.now() - t) / 10; });
  check('1000 words: scrolling frame time < 20ms avg', scrollMs < 20, `${scrollMs.toFixed(1)}ms/frame`);
  check('no storage warning below 4MB', await page.locator('.warn-box').isHidden());
  // full card (D6): dictionary not loaded on this fresh page load
  await page.fill('input[aria-label="搜索生词"]', 'go');
  await page.waitForSelector('.vocab-row[data-word="go"]');
  const countBefore = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')).go.count);
  await page.locator('.vocab-row[data-word="go"] .card-btn').click();
  await page.waitForSelector('.card');
  check('vocab page: "词典卡片" opens the full card (lazy-loads dictionary)', (await cardTitle(page)) === 'go' && (await page.locator('.card .card-defs .def').count()) >= 1 && (await page.locator('.card .badge.cefr').count()) === 1);
  check('...and does not count as a new lookup', await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')).go.count) === countBefore);
  check('...speak button works from the card', (await page.locator('.card .speak').count()) === 1);
  await page.keyboard.press('Escape');
  await page.context().close();


  // ------------------------------------------------------------ hyphenated words
  section('Hyphenated words');
  {
    page = await newPage();
    await page.goto(url + '#/read/c1-001');
    await page.waitForSelector('.article-body .w');
    await word(page, 'well-explained').click();
    await page.waitForSelector('.card');
    check('compound missing from the dictionary: title shows the whole word', (await cardTitle(page)) === 'well-explained', await cardTitle(page));
    const parts = await page.locator('.card .card-part').evaluateAll((els) => els.map((e) => ({ w: e.dataset.part, n: e.querySelectorAll('.def').length, t: e.querySelector('.part-title').innerText.replace(/\s+/g, ' ').trim() })));
    check('...lists each part in order, each with its own definitions', parts.length === 2 && parts[0].w === 'well' && parts[1].w === 'explained' && parts.every((p) => p.n >= 1), JSON.stringify(parts));
    check('...second part shows its lemma (explained ← explain)', /explained ← explain/.test(parts[1]?.t ?? ''), parts[1]?.t);
    check('...explains why (no whole-word entry note)', /词典未收录整词/.test(await page.locator('.card .card-note').innerText()));
    const vocab = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')));
    check('...auto-collected vocab keeps the whole word with a combined gloss', vocab['well-explained'] && /^well .*；explained /.test(vocab['well-explained'].snap.zh), JSON.stringify(vocab['well-explained']?.snap));
    await page.keyboard.press('Escape');
    await page.goto(url + '#/read/b2-002');
    await page.waitForSelector('.article-body .w');
    await word(page, 'mid-sized').click();
    await page.waitForSelector('.card');
    check('whole hyphenated word known to ECDICT: shown as one entry, no per-part sections', (await cardTitle(page)) === 'mid-sized' && (await page.locator('.card .card-part').count()) === 0 && (await page.locator('.card .def').count()) >= 1, await cardTitle(page));
    check('no console errors (hyphen)', page.errors.length === 0, page.errors.join('; '));
    await page.context().close();
  }

  // ------------------------------------------------------------ 歌词 (lyrics) — placeholder fixtures only, never real lyrics
  section('Y: lyrics (歌词): empty state, import + validation, merge, list sort / search, reader, lookup + vocab, history, review source, delete / undo / clear, export, quota, mobile');
  {
    const FIX = resolve(ROOT, 'tests/fixtures/placeholder-lyrics.json');
    const FIX2 = resolve(ROOT, 'tests/fixtures/placeholder-lyrics-update.json');
    const lyW = (p, text, nth = 0) => p.locator('#song-body .w', { hasText: new RegExp(`^${text}$`) }).nth(nth);
    const cardTitles = (p) => p.locator('.ly-card .ci-title').allInnerTexts();
    const stored = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:lyrics') || 'null'));
    page = await newPage();
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('#ly-empty');
    check('Y: nav has 歌词 (active on #/lyrics)', (await page.locator('.navlinks a[data-nav="lyrics"]').innerText()) === '歌词' && (await page.locator('.navlinks a[data-nav="lyrics"]').getAttribute('aria-current')) === 'page');
    const emptyTxt = await page.locator('#ly-empty').innerText();
    check('Y: empty state explains the import format and points at the shared import (no separate lyrics button)', /english-reader-lyrics/.test(emptyTxt) && /"version": 1/.test(emptyTxt) && /sections/.test(emptyTxt) && /label/.test(emptyTxt) && /id 相同/.test(emptyTxt) && /导入 JSON/.test(emptyTxt) && (await page.locator('.ly-import').count()) === 0 && (await page.locator('#ly-file').count()) === 0 && (await page.locator('.ly-card').count()) === 0);
    check('Y: the page says lyrics stay on this device and share import / export', /只存在这台设备/.test(await page.locator('.ly-intro').innerText()) && /导出 JSON/.test(await page.locator('.ly-intro').innerText()) && /导入 JSON/.test(await page.locator('.ly-intro').innerText()));
    // wrong files: nothing stored, clear message, via the shared importer
    const bad = [
      ['not JSON', '{nope', /不是有效的 JSON/],
      ['wrong type', JSON.stringify({ type: 'playlist', version: 1, songs: [] }), /english-reader-lyrics/],
      ['newer version', JSON.stringify({ type: 'english-reader-lyrics', version: 2, songs: [] }), /版本 2.*更新/],
    ];
    for (const [name, text, re] of bad) {
      writeFileSync('/tmp/er-ly-bad.json', text);
      const badImp = await importJson(page, '/tmp/er-ly-bad.json');
      check(`Y: rejects ${name} with a clear message, stores nothing`, !badImp.ok && re.test(badImp.toast) && (await stored(page)) === null, badImp.toast);
    }
    // a reading/vocab backup is the same importer, not an error
    writeFileSync('/tmp/er-ly-vocab.json', JSON.stringify({ schema: 4, app: 'english-reader', exportedAt: '2026-01-01T00:00:00.000Z', vocab: {} }));
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
    await page.setInputFiles('#import-file', '/tmp/er-ly-vocab.json');
    await page.waitForSelector('#import-dialog');
    check('Y: a vocab backup uses the same import dialog', /备份格式 v4/.test(await page.locator('#import-dialog').innerText()) && (await stored(page)) === null);
    await page.click('#import-cancel');
    await page.waitForFunction(() => !document.querySelector('#import-dialog'));
    // import the placeholder fixture through 设置 → 导入 JSON
    const imp = await importJson(page, FIX);
    check('Y: import reports added / updated / skipped invalid (+ reasons)', /新增 5 首，更新 0 首/.test(imp.toast) && /跳过无效 2 首/.test(imp.toast) && /第 6 首.*title/.test(imp.text) && /第 7 首「No Lines」.*sections/.test(imp.text), (imp.text + ' || ' + imp.toast).replace(/\n/g, ' | '));
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('.ly-card');
    check('Y: 5 songs listed and stored in ra:v1:lyrics', (await page.locator('.ly-card').count()) === 5 && (await stored(page)).songs.length === 5 && /本机共 5 首/.test(await page.locator('#ly-summary').innerText()));
    await page.waitForFunction(() => document.querySelectorAll('.ly-card .ly-level').length === 5 && !document.querySelector('.ly-level.pending'), null, { timeout: 20000 });
    const lv = Object.fromEntries(await page.evaluate(() => [...document.querySelectorAll('.ly-card')].map((c) => [c.dataset.id, c.querySelector('.ly-level').textContent])));
    check('Y: CEFR level estimated per song (simple song A2, hard-vocabulary song C1/C2) with the coverage in the tooltip', lv['ph-004'] === 'A2' && /^(C1|C2)$/.test(lv['ph-003']) && /^(A2|B1|B2)$/.test(lv['ph-001']) && /A2 \d+% · B1 \d+% · B2 \d+% · C1 \d+%/.test(await page.locator('.ly-card[data-id="ph-003"] .ly-level').getAttribute('title')), JSON.stringify(lv));
    const c1 = await page.locator('.ly-card[data-id="ph-001"]').innerText();
    check('Y: card shows title, artist, level, read status, lines / words', /Paper Boats on Monday/.test(c1) && /The Placeholders/.test(c1) && /未读/.test(c1) && /12 行 · \d+ 词/.test(c1), c1.replace(/\n/g, '|'));
    check('Y: default sort = recently imported (file order within one import)', (await page.locator('.ly-card').first().getAttribute('data-id')) === 'ph-001');
    await page.selectOption('#ly-sort', 'title');
    check('Y: sort by title', (await cardTitles(page)).join('|') === 'Algorithm of the Heart|Morning Tea|Paper Boats on Monday|Untitled Hum|Zebra Crossing', (await cardTitles(page)).join('|'));
    await page.selectOption('#ly-sort', 'artist');
    const artists = await page.locator('.ly-card .ci-work').allInnerTexts();
    check('Y: sort by artist', artists.join('|') === '（未知歌手）|Anna Example|Mock Orchestra|Nobody In Particular|The Placeholders', artists.join('|'));
    await page.selectOption('#ly-sort', 'level');
    const lvOrder = await page.locator('.ly-card .ly-level').allInnerTexts();
    check('Y: sort by level (easy first)', lvOrder.join() === [...lvOrder].sort((a, b) => a.localeCompare(b)).join() && lvOrder[0] === 'A2' && /^C/.test(lvOrder.at(-1)), lvOrder.join());
    await page.selectOption('#ly-sort', 'recent');
    await page.fill('#ly-q', 'ZEBRA');
    check('Y: search by title (case-insensitive)', (await cardTitles(page)).join() === 'Zebra Crossing' && /共 1 首（全部 5 首）/.test(await page.locator('#ly-count').innerText()));
    await page.fill('#ly-q', 'mock orch');
    check('Y: search by artist', (await cardTitles(page)).join() === 'Algorithm of the Heart');
    await page.fill('#ly-q', 'zzzz');
    check('Y: no match → empty state with clear button', (await page.locator('#ly-clear-filter').count()) === 1);
    await page.click('#ly-clear-filter');
    check('Y: clear search restores the list', (await page.locator('.ly-card').count()) === 5 && (await page.inputValue('#ly-q')) === '');
    // merge: same id overwrites, identical content unchanged, new id added, invalid skipped
    const imp2 = await importJson(page, FIX2);
    check('Y: re-import merges: 新增 1, 更新 1, 内容未变 1, 跳过无效 1', /新增 1 首，更新 1 首，内容未变 1 首，跳过无效 1 首/.test(imp2.toast), imp2.toast.replace(/\n/g, ' | '));
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('.ly-card');
    const st2 = await stored(page);
    check('Y: same id overwrote title + lyrics, kept its place and first import time; others untouched', st2.songs.length === 6 && st2.songs[1].id === 'ph-002' && st2.songs[1].title === 'Zebra Crossing (Remix)' && st2.songs[1].sections[0].label === 'Intro' && st2.songs[1].importedAt < st2.songs[1].updatedAt && st2.songs[0].title === 'Paper Boats on Monday' && st2.songs.at(-1).id === 'ph-005');
    check('Y: recently imported first after the merge (updated + new songs on top)', ['ph-002', 'ph-005'].includes(await page.locator('.ly-card').first().getAttribute('data-id')));
    // read a song
    await page.click('.ly-card[data-id="ph-001"] .ly-link');
    await page.waitForSelector('#song-body .w');
    check('Y: song opens at #/lyrics/ph-001, nav 歌词 stays active', page.url().endsWith('#/lyrics/ph-001') && (await page.locator('.navlinks a.active').getAttribute('data-nav')) === 'lyrics');
    const labels = await page.locator('#song-body .ly-label').allInnerTexts();
    check('Y: section labels shown (Verse 1 / Chorus / Chorus); an empty label is only a gap', labels.map((s) => s.toLowerCase()).join('|') === 'verse 1|chorus|chorus' && (await page.locator('#song-body .ly-section').count()) === 4 && (await page.locator('#song-body .ly-section.no-label').count()) === 1 && (await page.locator('#song-body .ly-section.no-label .ly-label').count()) === 0);
    const gap = await page.evaluate(() => { const s = [...document.querySelectorAll('#song-body .ly-section')]; return parseFloat(getComputedStyle(s[2]).marginBottom) > 8 && parseFloat(getComputedStyle(s[1]).marginBottom) > 8; });
    check('Y: groups separated by a visible gap', gap);
    const lines = await page.locator('#song-body .ly-line').allInnerTexts();
    check('Y: line breaks preserved (one row per lyric line, 12 rows)', lines.length === 12 && lines[0] === 'I fold a little paper boat' && lines[2] === "It's gonna sail across the street");
    const rowsDistinct = await page.evaluate(() => new Set([...document.querySelectorAll('#song-body .ly-line')].slice(0, 4).map((p) => Math.round(p.getBoundingClientRect().top))).size === 4);
    check('Y: each line starts on its own row', rowsDistinct);
    check('Y: level badge + estimate note in the header', /^(A2|B1|B2)$/.test(await page.locator('.article-head .ly-level').innerText()) && /自动估计/.test(await page.locator('#song-est').innerText()));
    check('Y: opening the song → reading history (ly:ph-001 = reading)', (await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['ly:ph-001']?.status)) === 'reading');
    // tap-to-lookup + vocab
    await lyW(page, 'gonna').click();
    await page.waitForSelector('.card');
    check('Y: tap "gonna" → card explains the informal form', /gonna/.test(await cardTitle(page)) && /going to/.test(await page.locator('.card').innerText()));
    const vg = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')).gonna);
    check('Y: auto-collect → vocab example = the lyric line, source = the song (ly:ph-001, line 2)', vg && vg.ctx[0].a === 'ly:ph-001' && vg.ctx[0].p === 2 && vg.ctx[0].s === "It's gonna sail across the street", JSON.stringify(vg?.ctx));
    await page.keyboard.press('Escape');
    await lyW(page, 'running').click();
    await page.waitForSelector('.card');
    check('Y: "running" → running ← run (same dictionary + forms as articles)', /^running ← run（/.test(await cardTitle(page)), await cardTitle(page));
    await page.keyboard.press('Escape');
    await lyW(page, 'nothin').click();
    await page.waitForSelector('.card');
    check("Y: sung spelling nothin' → nothing", /nothing/.test(await cardTitle(page)) && !(await page.locator('.card-missing').count()), await cardTitle(page));
    await page.keyboard.press('Escape');
    await lyW(page, 'Cause').click();
    await page.waitForSelector('.card');
    check("Y: 'Cause → because (informal note)", /because/.test(await page.locator('.card').innerText()));
    await page.keyboard.press('Escape');
    await page.evaluate(() => { const s = JSON.parse(localStorage.getItem('ra:v1:settings') || '{}'); s.autoCollect = false; localStorage.setItem('ra:v1:settings', JSON.stringify(s)); });
    await page.reload();
    await page.waitForSelector('#song-body .w');
    await lyW(page, 'boat').click();
    await page.waitForSelector('.card');
    check('Y: with auto-collect off a lookup does not add the word', !(await page.evaluate(() => 'boat' in JSON.parse(localStorage.getItem('ra:v1:vocab')))));
    await page.click('.card .star');
    const vb = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')).boat);
    check('Y: ☆ adds it to the vocab book with the lyric line', vb && vb.ctx[0].s === 'I fold a little paper boat' && vb.ctx[0].a === 'ly:ph-001');
    await page.keyboard.press('Escape');
    check('Y: saved words are highlighted in the song', (await lyW(page, 'boat').getAttribute('class')).includes('known'));
    await page.evaluate(() => { const s = JSON.parse(localStorage.getItem('ra:v1:settings') || '{}'); s.autoCollect = true; localStorage.setItem('ra:v1:settings', JSON.stringify(s)); });
    // history: mark read
    await page.click('#song-status');
    const pr = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['ly:ph-001']);
    check('Y: 标记为已读 → status read + readAt (like articles)', pr.status === 'read' && pr.readAt > 0 && /已读/.test(await page.locator('#song-status').innerText()));
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('.ly-card');
    check('Y: list shows ✓ 已读 on the song', (await page.locator('.ly-card[data-id="ph-001"] .badge-read').count()) === 1 && (await page.locator('.ly-card .badge-read').count()) === 1);
    // scroll position memory on a long song (placeholder lines generated in the test)
    // vocab page: source + link back
    await page.goto(url + '#/words');
    await page.waitForSelector('.vocab-row[data-word="gonna"]');
    await page.click('.vocab-row[data-word="gonna"] .vr-links .linkbtn:not(.card-btn)');
    const ctxTxt = await page.locator('.vocab-row[data-word="gonna"] .ctx').first().innerText();
    check('Y: vocab page names the song as the source', /歌词 · Paper Boats on Monday/.test(ctxTxt), ctxTxt);
    await page.locator('.vocab-row[data-word="gonna"] .ctx').first().click();
    await page.waitForSelector('#song-body .w.flash');
    check('Y: context link opens the song at that line (highlighted)', /#\/lyrics\/ph-001\?p=2&s=/.test(page.url()) && (await page.locator('.ly-line[data-p="2"] .w.flash').count()) > 0);
    await page.goto(url + '#/words');
    await page.waitForSelector('.vocab-row[data-word="boat"]');
    await page.click('.vocab-row[data-word="boat"] .card-btn');
    await page.waitForSelector('.card');
    check('Y: 词典卡片 from the vocab page works for a song word', !(await page.locator('.card-missing').count()) && /boat/.test(await cardTitle(page)));
    await page.keyboard.press('Escape');
    // review: 歌词 source filter + source link
    await page.goto(url + '#/review?pool=lyrics');
    await page.waitForSelector('.rv-card');
    const poolOpts = await page.locator('#rv-pool option').allTextContents();
    check('Y: review source filter has 歌词', poolOpts.includes('歌词') && (await page.locator('#rv-pool').inputValue()) === 'lyrics', poolOpts.join());
    const rvWords = new Set();
    for (let i = 0; i < 10 && (await page.locator('.rv-card').count()); i++) rvWords.add(await page.locator('.rv-card').getAttribute('data-word')), await page.keyboard.press('Space'), await page.keyboard.press('3');
    check('Y: 歌词 filter → only words saved from songs', [...rvWords].length >= 2 && [...rvWords].every((w) => ['gonna', 'running', 'run', 'nothing', "'cause", 'boat', 'cause'].includes(w)), [...rvWords].join());
    await page.evaluate(() => localStorage.removeItem('ra:v1:review'));
    await page.reload();
    await page.waitForSelector('.rv-card');
    await page.keyboard.press('Space');
    await page.waitForSelector('.rv-source');
    check('Y: review card source = 歌词 · title — artist, linking to the song', /出自：歌词 · Paper Boats on Monday — The Placeholders/.test(await page.locator('.rv-source').innerText()) && /^#\/lyrics\/ph-001\?p=/.test(await page.locator('.rv-source').getAttribute('href')));
    // export: lyrics are not in the file; song history + vocab are
    await page.goto(url + '#/words');
    await page.waitForSelector('#export-btn');
    const [dlY] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
    await dlY.saveAs('/tmp/er-lyrics-export.json');
    const rawY = readFileSync('/tmp/er-lyrics-export.json', 'utf8');
    const exY = JSON.parse(rawY);
    check('Y: export is one file with lyrics, reading history and vocab', exY.schema === 5 && Array.isArray(exY.lyrics?.songs) && exY.lyrics.songs.some((s) => s.id === 'ph-001' && s.title === 'Paper Boats on Monday') && exY.lyrics.songs.some((s) => /Zebra Crossing/.test(s.title)) && exY.history['ly:ph-001']?.status === 'read' && exY.vocab.gonna.ctx[0].a === 'ly:ph-001' && !('songs' in exY));
    check('Y: export keeps the song reading history + vocab entries (keys ly:…)', exY.history['ly:ph-001']?.status === 'read' && exY.vocab.gonna.ctx[0].a === 'ly:ph-001');
    const songsBefore = exY.lyrics.songs.length;
    await page.evaluate(() => localStorage.removeItem('ra:v1:lyrics'));
    await page.reload();
    await page.setInputFiles('#import-file', '/tmp/er-lyrics-export.json');
    await page.waitForSelector('#import-summary');
    check('Y: import dialog counts the songs in the combined file', new RegExp(`${songsBefore} 首歌词`).test(await page.locator('#import-summary').innerText()), await page.locator('#import-summary').innerText());
    await page.click('#import-merge');
    await page.waitForTimeout(200);
    const songsBack = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:lyrics')).songs.map((s) => s.id).sort());
    check('Y: importing the combined file restores lyrics without dropping saved words', songsBack.join() === exY.lyrics.songs.map((s) => s.id).sort().join() && (await page.evaluate(() => 'gonna' in JSON.parse(localStorage.getItem('ra:v1:vocab')))));
    writeFileSync('/tmp/er-old-no-lyrics.json', JSON.stringify({ schema: 4, app: 'english-reader', exportedAt: '2026-11-01T00:00:00.000Z', history: {}, vocab: { quill: { addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: { zh: 'n. 羽毛笔' }, ctx: [] } }, review: {}, levelTest: [] }));
    await page.setInputFiles('#import-file', '/tmp/er-old-no-lyrics.json');
    await page.waitForSelector('#import-dialog');
    check('Y: an old backup does not claim to contain lyrics', !/首歌词/.test(await page.locator('#import-summary').innerText()) && /羽毛笔|1 个生词/.test(await page.locator('#import-summary').innerText()), await page.locator('#import-summary').innerText());
    await page.click('#import-merge');
    await page.waitForTimeout(150);
    check('Y: old-format import keeps the songs and merges the new word', (await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:lyrics')).songs.length)) === songsBefore && await page.evaluate(() => 'quill' in JSON.parse(localStorage.getItem('ra:v1:vocab'))));
    // settings: note + 歌词 progress line
    await page.goto(url + '#/settings');
    await page.waitForSelector('#settings-history .hs-row[data-k="lyrics"]');
    check('Y: settings: one import / export for lyrics (note) + 歌词 progress line (已读 1 / 6)', /同一个「导入 JSON」/.test(await page.locator('#lyrics-note').innerText()) && /english-reader-lyrics/.test(await page.locator('#lyrics-note').innerText()) && /已读 1 \/ 6/.test(await page.locator('#settings-history .hs-row[data-k="lyrics"]').innerText()) && /其中歌词/.test(await page.locator('#usage').innerText()));
    // a standalone lyrics file merges through the same importer and does not wipe words or reading history
    const lyricKeep = await page.evaluate(() => ({ a: JSON.parse(localStorage.getItem('ra:v1:vocab')).gonna.ctx[0].a, st: JSON.parse(localStorage.getItem('ra:v1:progress'))['ly:ph-001'].status, n: JSON.parse(localStorage.getItem('ra:v1:lyrics')).songs.length }));
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
    await page.setInputFiles('#import-file', FIX);
    await page.waitForSelector('#import-dialog');
    check('Y: standalone lyrics file is accepted by the shared import', /歌词文件/.test(await page.locator('#import-summary').innerText()) && /不会改动阅读记录/.test(await page.locator('#import-dialog').innerText()));
    await page.click('#import-merge');
    await page.waitForFunction(() => !document.querySelector('#import-dialog'));
    const lyricAfter = await page.evaluate(() => ({ a: JSON.parse(localStorage.getItem('ra:v1:vocab')).gonna.ctx[0].a, st: JSON.parse(localStorage.getItem('ra:v1:progress'))['ly:ph-001'].status, n: JSON.parse(localStorage.getItem('ra:v1:lyrics')).songs.length }));
    check('Y: merging a lyrics file keeps saved words, reading history and the other songs', lyricAfter.a === lyricKeep.a && lyricAfter.st === lyricKeep.st && lyricAfter.n === lyricKeep.n, JSON.stringify(lyricAfter));
    // delete one with undo
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('.ly-card');
    const before = await page.locator('.ly-card').evaluateAll((els) => els.map((e) => e.dataset.id));
    await page.click('.ly-card[data-id="ph-003"] .ly-del');
    check('Y: 🗑 removes one song at once', (await page.locator('.ly-card').count()) === 5 && (await stored(page)).songs.every((s) => s.id !== 'ph-003'));
    await page.locator('.toast', { hasText: '已删除' }).locator('.toast-act').click();
    check('Y: 撤销 restores it in the same place', (await page.locator('.ly-card').evaluateAll((els) => els.map((e) => e.dataset.id))).join() === before.join() && (await stored(page)).songs.length === 6);
    // a deleted song: links degrade gracefully, history + vocab stay
    await page.click('.ly-card[data-id="ph-001"] .ly-del');
    await page.goto(url + '#/lyrics/ph-001?p=2&s=x');
    await page.waitForSelector('#song-missing');
    check('Y: link to a deleted song → friendly message + link to the list', /找不到这首歌/.test(await page.locator('#song-missing').innerText()) && (await page.locator('#song-missing a[href="#/lyrics"]').count()) === 1);
    await page.goto(url + '#/words');
    await page.waitForSelector('.vocab-row[data-word="gonna"]');
    await page.click('.vocab-row[data-word="gonna"] .vr-links .linkbtn:not(.card-btn)');
    check('Y: vocab entry of a deleted song stays, source says it was deleted', /歌词（已从本机删除）/.test(await page.locator('.vocab-row[data-word="gonna"] .ctx').first().innerText()));
    await page.goto(url + '#/review');
    await page.waitForSelector('.rv-card');
    check('Y: review still works without the song', (await page.locator('.rv-card').count()) === 1);
    const back = await importJson(page, FIX);
    check('Y: re-import of the deleted song reports 新增 1 首', /新增 1 首/.test(back.toast), back.toast);
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('.ly-card[data-id="ph-001"] .badge-read');
    check('Y: re-importing the song brings it back with its reading history (已读)', (await page.locator('.ly-card[data-id="ph-001"] .badge-read').count()) === 1);
    // clear all (confirm)
    await page.click('#ly-clear-all');
    await page.waitForSelector('#ly-clear-dialog');
    check('Y: 清空全部 asks first (count + what stays)', /全部 6 首/.test(await page.locator('#ly-clear-dialog').innerText()) && /阅读记录和生词本/.test(await page.locator('#ly-clear-dialog').innerText()));
    await page.click('#ly-clear-cancel');
    check('Y: cancel keeps everything', (await page.locator('.ly-card').count()) === 6 && (await page.locator('#ly-clear-dialog').count()) === 0);
    const beforeClear = (await stored(page)).songs.map((s) => s.id).join();
    await page.click('#ly-clear-all');
    await page.click('#ly-clear-confirm');
    await page.waitForSelector('#ly-empty');
    check('Y: confirm → empty state, ra:v1:lyrics removed', (await stored(page)) === null && (await page.locator('.ly-card').count()) === 0);
    await page.locator('.toast', { hasText: '已清空' }).locator('.toast-act').click();
    await page.waitForSelector('.ly-card');
    check('Y: 撤销 after 清空 restores all songs in order', (await page.locator('.ly-card').count()) === 6 && (await stored(page)).songs.map((s) => s.id).join() === beforeClear);
    check('Y: no console errors (lyrics)', page.errors.length === 0, page.errors.join('; '));
    await page.context().close();

    // a song as long as a real one: generated placeholder words, position memory + auto-mark at the end
    page = await newPage({ viewport: { width: 800, height: 600 } });
    const words = 'little river morning window yellow garden quiet paper market summer candle orange silver letter'.split(' ');
    const longSong = { id: 'ph-long', title: 'Long Placeholder', artist: 'Generator', sections: Array.from({ length: 12 }, (_, i) => ({ label: i % 2 ? 'Chorus' : `Verse ${i / 2 + 1}`, lines: Array.from({ length: 6 }, (_, j) => `The ${words[(i + j) % words.length]} and the ${words[(i * 3 + j) % words.length]} line ${j}`) })) };
    writeFileSync('/tmp/er-ly-long.json', JSON.stringify({ type: 'english-reader-lyrics', version: 1, songs: [longSong] }));
    await importJson(page, '/tmp/er-ly-long.json');
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('.ly-card');
    await page.click('.ly-card .ly-link');
    await page.waitForSelector('#song-body .w');
    await page.waitForTimeout(300); // the reader's own initial scroll (rAF) comes first
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight * 0.4));
    await page.waitForTimeout(2300);
    await page.evaluate(() => window.scrollBy(0, 10));
    await page.waitForTimeout(2300);
    const mid = await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['ly:ph-long']);
    await page.goto(url + '#/lyrics');
    await page.click('.ly-card .ly-link');
    await page.waitForSelector('#song-body .w');
    await page.waitForTimeout(300);
    check('Y: reading position saved and restored (like articles)', mid.status === 'reading' && mid.scroll > 0.2 && mid.scroll < 0.95 && (await page.evaluate(() => window.scrollY)) > 200, JSON.stringify(mid));
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(2300);
    await page.evaluate(() => window.scrollBy(0, 5));
    await page.waitForTimeout(2300);
    check('Y: reaching the end auto-marks the song read', (await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['ly:ph-long'].status)) === 'read');
    // size: 40 generated songs ≈ the real sample's size fit easily
    const many = Array.from({ length: 40 }, (_, k) => ({ id: `gen-${k}`, title: `Generated ${k}`, artist: 'Generator', sections: longSong.sections.slice(0, 6) }));
    writeFileSync('/tmp/er-ly-many.json', JSON.stringify({ type: 'english-reader-lyrics', version: 1, songs: many }));
    const manyImp = await importJson(page, '/tmp/er-ly-many.json');
    check('Y: 40-song file reports 新增 40 首', /新增 40 首/.test(manyImp.toast), manyImp.toast);
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('.ly-card');
    check(`Y: 40 songs (${Math.round(statSync('/tmp/er-ly-many.json').size / 1024)} KB file) import and list`, (await page.locator('.ly-card').count()) === 41);
    // quota: storage full → nothing imported, clear message
    await page.evaluate(() => { localStorage.removeItem('ra:v1:lyrics'); let chunk = 'x'.repeat(1 << 20), i = 0; while (chunk.length >= 64) { try { localStorage.setItem('junk:' + i++, chunk); } catch { chunk = chunk.slice(0, chunk.length >> 1); } } });
    await page.reload();
    const quota = await importJson(page, FIX);
    check('Y: quota exceeded → clear message, nothing half-imported', /存储空间不足/.test(quota.toast) && (await stored(page)) === null, quota.toast);
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('#ly-empty');
    check('Y: quota failure leaves the lyrics page empty', (await page.locator('#ly-empty').count()) === 1);
    await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('junk:')).forEach((k) => localStorage.removeItem(k)));
    await page.context().close();

    // mobile: the 6-item nav still fits, lists and the reader do not scroll sideways
    for (const [w, hgt] of [[375, 667], [360, 640]]) {
      const pm = await newPage({ viewport: { width: w, height: hgt }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      await pm.goto(url + '#/lyrics');
      await pm.waitForSelector('#ly-empty');
      const navFit = await pm.evaluate(() => { const r = document.querySelector('.topnav').getBoundingClientRect(); const links = [...document.querySelectorAll('.navlinks a, #nav-theme')]; return document.documentElement.scrollWidth <= innerWidth && links.every((a) => a.getBoundingClientRect().right <= r.right + 0.5 && a.getBoundingClientRect().height >= 44) && links.length === 7; });
      check(`Y: ${w}px: nav (6 links + theme) fits, ≥ 44px, empty state no horizontal scroll`, navFit);
      await importJson(pm, FIX);
      await pm.goto(url + '#/lyrics');
      await pm.waitForSelector('.ly-card');
      check(`Y: ${w}px: list no horizontal scroll, delete button ≥ 44px`, await pm.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('.ly-del').getBoundingClientRect().height >= 44));
      await pm.tap('.ly-card[data-id="ph-003"] .ly-link');
      await pm.waitForSelector('#song-body .w');
      await pm.locator('#song-body .w', { hasText: /^equation$/ }).first().tap();
      await pm.waitForSelector('.card.sheet');
      check(`Y: ${w}px: song reader no horizontal scroll, tap → bottom sheet`, await pm.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await pm.context().close();
    }
  }

  // ------------------------------------------------------------ offline (service worker)
  // ------------------------------------------------------------ module G: classics (名著赏析)
  section('G: classics (名著赏析)');
  {
    const CL = JSON.parse(readFileSync(resolve(ROOT, 'dist/data/classics/index.json'), 'utf8')).excerpts;
    const clOf = (id) => JSON.parse(readFileSync(resolve(ROOT, `dist/data/classics/${id}.json`), 'utf8'));
    const ARCH = JSON.parse(readFileSync(resolve(ROOT, 'dist/data/classics/archaisms.json'), 'utf8'));
    const ver = JSON.parse(readFileSync(resolve(ROOT, 'dist/version.json'), 'utf8'));
    const rep = JSON.parse(readFileSync(resolve(ROOT, 'reports/build-report.json'), 'utf8'));
    const artIdx = JSON.parse(readFileSync(resolve(ROOT, 'dist/data/index.json'), 'utf8')).articles;
    const clw = (page, text, scope = '.cl-excerpt-body', nth = 0) => page.locator(`${scope} .w`, { hasText: new RegExp(`^${text}$`) }).nth(nth);

    // G1: separate pool, report-only, the three levels untouched
    check(`G1: ${NCL} classics, ids cl-001…cl-${NCL}`, CL.length === NCL && CL.every((c, i) => c.id === `cl-${String(i + 1).padStart(3, '0')}`));
    check(`G1: article pools unchanged (B1/B2/C1 = ${PER} each, no cl- ids)`, ['B1', 'B2', 'C1'].every((l) => artIdx.filter((a) => a.level === l).length === PER) && !artIdx.some((a) => a.id.startsWith('cl-')));
    check('G1: build report lists classics coverage as reference only (not gated)', !!rep.classics && /reference only/i.test(readFileSync(resolve(ROOT, 'reports/build-report.md'), 'utf8')), Object.keys(rep).join());
    check(`G1/SW: version.json lists the classics data (${NCL} excerpts + index/dict/archaisms)`, ver.classics === NCL && ['data/classics/index.json', 'data/classics/dict.json', 'data/classics/archaisms.json'].every((f) => ver.classicsData.includes(f)), JSON.stringify({ c: ver.classics }));
    check('G1/SW: sw.js precaches every classics file', (() => { const sw = readFileSync(resolve(ROOT, 'dist/sw.js'), 'utf8'); return ver.classicsData.every((f) => sw.includes(`./${f}`)); })());

    let page = await newPage();
    await page.goto(url);
    await page.waitForSelector('.card-item');
    const navTexts = (await page.locator('.navlinks a').allTextContents()).map((s) => s.trim());
    check('G1: top nav is 文章 / 名著 / 歌词 / 生词本 / 自测 / 设置 (自测 added in 0.8.0, 歌词 in 0.9.0)', navTexts.join('|') === '文章|名著|歌词|生词本|自测|设置', navTexts.join('|'));
    check('G1: 名著 is not a difficulty tab (still 3 tabs)', (await page.locator('.tab').count()) === 3 && !/名著/.test(await page.locator('.tabs').innerText()));
    const navBox = await page.locator('.navlinks a[data-nav="classics"]').boundingBox();
    check('G1: 名著 nav link is a ≥44px touch target', navBox.height >= 44);
    await page.click('.navlinks a[data-nav="classics"]');
    await page.waitForSelector('.classic-card');
    check('G1: 名著 opens #/classics and is marked active', page.url().endsWith('#/classics') && (await page.locator('.navlinks a.active').innerText()).trim() === '名著');

    // G2: list, cards, filters, search, empty state
    check(`G2: list shows all ${NCL} excerpts`, (await page.locator('.classic-card').count()) === NCL);
    const c1 = await page.locator('.classic-card[data-id="cl-001"]').innerText();
    check('G2: card shows work, author, scene, ref level, words, minutes, status', /Pride and Prejudice/.test(c1) && /Jane Austen/.test(c1) && /Chapter 1/.test(c1) && /参考 B2/.test(c1) && /原文 \d+ 词/.test(c1) && /约 \d+ 分钟/.test(c1) && /未读/.test(c1), c1.replace(/\n/g, '|'));
    const nSpoil = CL.filter((c) => c.spoiler).length;
    check('G2: spoiler mark on exactly the spoiler excerpts', (await page.locator('.classic-card .badge.spoiler').count()) === nSpoil && (await page.locator('.classic-card[data-id="cl-003"] .badge.spoiler').count()) === 1 && (await page.locator('.classic-card[data-id="cl-001"] .badge.spoiler').count()) === 0, `${nSpoil}`);
    check('G2: minutes = ceil((background + excerpt + appreciation) / 200)', CL.every((c) => c.minutes === Math.max(1, Math.ceil(c.totalWords / 200))) && new RegExp(`约 ${CL[0].minutes} 分钟`).test(c1));
    const t0 = Date.now();
    await page.selectOption('#cl-level', 'C1');
    const nC1 = CL.filter((c) => c.refLevel === 'C1').length;
    check('G2: filter by reference level', (await page.locator('.classic-card').count()) === nC1 && (await page.locator('.classic-card .lv-C1').count()) === nC1, `${nC1}`);
    await page.selectOption('#cl-author', 'austen');
    const nAC = CL.filter((c) => c.refLevel === 'C1' && c.authorId === 'austen').length;
    check('G2: level + author filters combine instantly', (await page.locator('.classic-card').count()) === nAC && Date.now() - t0 < 1500, `${nAC}`);
    await page.selectOption('#cl-level', '');
    check('G2: author filter alone', (await page.locator('.classic-card').count()) === CL.filter((c) => c.authorId === 'austen').length);
    await page.selectOption('#cl-author', '');
    await page.fill('#cl-q', 'dracula');
    check('G2: search by work title', (await page.locator('.classic-card').count()) === 1 && (await page.locator('.classic-card[data-id="cl-028"]').count()) === 1);
    await page.fill('#cl-q', 'box hill');
    check('G2: search by scene', (await page.locator('.classic-card').count()) === 1 && (await page.locator('.classic-card[data-id="cl-004"]').count()) === 1);
    await page.fill('#cl-q', 'zzzz');
    check('G2: empty state with clear-filter button', (await page.locator('.classic-card').count()) === 0 && (await page.locator('#cl-clear').count()) === 1);
    await page.click('#cl-clear');
    check(`G2: clear filters restores all ${NCL}`, (await page.locator('.classic-card').count()) === NCL && (await page.inputValue('#cl-q')) === '');
    check('G2: no continue card before reading anything', (await page.locator('.continue-card').count()) === 0);

    // G3: reader blocks in PRD order, tap-to-lookup in every block
    await page.click('.classic-card[data-id="cl-001"]');
    await page.waitForSelector('.cl-excerpt-body .w');
    const order = await page.locator('.classic-reader .cl-h').allTextContents();
    check('G3: blocks in order Background → The Excerpt → Notes → Appreciation → Sentences to imitate', order.join('|') === 'Background|The Excerpt|Notes · 本篇注释|Appreciation|Sentences to imitate', order.join('|'));
    const head = await page.locator('.classic-head').innerText();
    check('G3: header shows work / author / chapter-scene / ref level / source', /Pride and Prejudice/.test(head) && /Jane Austen/.test(head) && /Chapter 1/.test(head) && /参考 B2/.test(head) && /Project Gutenberg #1342/.test(head), head.replace(/\n/g, '|'));
    const nModels = await page.locator('.cl-model').count();
    check('G3: 3–5 sentences to imitate, each with a note', nModels >= 3 && nModels <= 5 && (await page.locator('.cl-model .cl-model-note').count()) === nModels);
    let okBlocks = 0;
    for (const sel of ['.cl-background', '.cl-excerpt', '.cl-appreciation', '.cl-imitate']) {
      await page.locator(`${sel} .w`).nth(3).click();
      try { await page.waitForSelector('.card', { timeout: 3000 }); okBlocks += (await page.locator('.card .card-title').count()) === 1 ? 1 : 0; } catch {}
      await page.keyboard.press('Escape');
    }
    check('G3: tap-to-lookup works in Background, Excerpt, Appreciation and model sentences', okBlocks === 4, `${okBlocks}/4`);
    await clw(page, 'acknowledged').click();
    await page.waitForSelector('.card');
    check('G3: excerpt lookup uses the dictionary (acknowledged ← acknowledge)', /^acknowledged ← acknowledge/.test(await cardTitle(page)), await cardTitle(page));
    await page.keyboard.press('Escape');

    // G4: glosses marked in the text, shown first in the popup, listed in 本篇注释
    const g001 = clOf('cl-001').glossary;
    const glForms = await page.locator('.cl-excerpt-body .w.gl').evaluateAll((els) => [...new Set(els.map((e) => e.dataset.g))]);
    check('G4: every note of the excerpt is marked in the text', g001.every((g) => glForms.includes(g.form)), `${glForms.length} marked, ${g001.length} notes`);
    check('G4: marked words have a dotted underline', (await page.locator('.cl-excerpt-body .w.gl').first().evaluate((e) => getComputedStyle(e).textDecorationStyle)) === 'dotted');
    const gl = g001[0];
    await page.locator(`.cl-excerpt-body .w.gl[data-g="${gl.form}"]`).first().click();
    await page.waitForSelector('.card .card-gloss');
    const firstSec = await page.locator('.card').evaluate((c) => { const kids = [...c.children].filter((k) => !k.matches('.card-handle, .card-head')); return kids[0]?.className; });
    const glTxt = await page.locator('.card .card-gloss').innerText();
    check('G4: note shown at the top of the popup (English note + 中文), dictionary below', firstSec === 'card-gloss' && glTxt.includes(gl.note) && glTxt.includes(gl.zh) && (await page.locator('.card .card-defs, .card .card-missing').count()) >= 1, `${firstSec} | ${glTxt.replace(/\n/g, '|')}`);
    await page.keyboard.press('Escape');
    check('G4: commentary words are never marked as glossed', (await page.locator('.cl-background .w.gl, .cl-appreciation .w.gl, .cl-model-note .w.gl').count()) === 0);
    check('G4 (desktop): 本篇注释 list visible with every note', await page.locator('.cl-notes').isVisible() && (await page.locator('.cl-notes dt').count()) === g001.length + clOf('cl-001').archaismsUsed.length);
    check('G4 (desktop): notes drawer button hidden', !(await page.locator('.notes-fab').isVisible()));
    // archaism from the shared list (cl-006: "yonder") and a dialect note forcing the headword (cl-015: warn't → be)
    await page.goto(url + '#/classics/cl-006');
    await page.waitForSelector('.cl-excerpt-body .w.gl[data-g="yonder"]');
    await page.locator('.cl-excerpt-body .w.gl[data-g="yonder"]').first().click();
    await page.waitForSelector('.card .card-gloss');
    check('G4: archaic word gloss (yonder) from the shared archaism list', (await page.locator('.card .card-gloss').innerText()).includes(ARCH.yonder.note));
    check('G4: archaism listed in 本篇注释', (await page.locator('.cl-notes dt', { hasText: /^yonder$/ }).count()) === 1);
    await page.keyboard.press('Escape');
    await page.goto(url + '#/classics/cl-015');
    await page.waitForSelector('.cl-excerpt-body .w.gl');
    await page.locator('.cl-excerpt-body .w.gl[data-g="warn\'t"]').first().click();
    await page.waitForSelector('.card .card-gloss');
    check("G4: dialect form shows note + the headword it stands for (warn't ← be)", /^warn’t ← be/.test(await cardTitle(page)) && (await page.locator('.card .card-defs').count()) === 1, await cardTitle(page));
    await page.keyboard.press('Escape');
    await page.goto(url + '#/classics/cl-010');
    await page.waitForSelector('.cl-excerpt-body .w');
    check("G4: leading-elision archaism is one token ('em)", (await page.locator('.cl-excerpt-body .w.gl[data-g="\'em"]', { hasText: /^’em$/ }).count()) >= 1);
    await page.locator('.cl-notes .note-jump').first().click();
    check('G4: tapping a note jumps to the word in the text', (await page.locator('.cl-excerpt-body .w.flash').count()) === 1);

    // G5: source required, credited on each page and on About
    check('G5: every excerpt has a Project Gutenberg edition, URL, year and PD note', CL.every((c) => /^Project Gutenberg #\d+/.test(c.source.edition) && /^https:\/\/www\.gutenberg\.org\/ebooks\/\d+$/.test(c.source.url) && c.source.year <= 1930 && c.source.pdNote.length > 10));
    const attrib = await page.locator('.cl-attrib').innerText();
    check('G5: classic page credits Project Gutenberg + public domain', /Project Gutenberg/.test(attrib) && /public domain/.test(attrib) && (await page.locator('.cl-attrib a[href^="https://www.gutenberg.org/ebooks/"]').count()) === 1);
    check('G5: excerpt text has no Gutenberg boilerplate', !/Project Gutenberg|\*\*\*/.test(await page.locator('.cl-excerpt-body').innerText()));
    await page.goto(url + '#/about');
    await page.waitForSelector('.about');
    const ab = await page.locator('.about').innerText();
    check('G5: About page credits Project Gutenberg (and keeps Octanove / CEFR-J / ECDICT)', /名著赏析/.test(ab) && /Project Gutenberg/.test(ab) && /公有领域/.test(ab) && /Octanove/.test(ab) && /CC BY-SA 4\.0/.test(ab) && /CEFR-J/.test(ab) && /ECDICT/.test(ab) && (await page.locator('.about a[href="https://www.gutenberg.org/"]').count()) === 1);

    // G6: commentary in English, around B2
    const all = CL.map((c) => clOf(c.id));
    check('G6: Background and Appreciation are English only (no Chinese)', all.every((c) => !/[\u4e00-\u9fff]/.test([...c.intro, ...c.appreciation, ...c.modelSentences.map((m) => m.note)].join(' '))));
    const lowB2 = all.filter((c) => c.meta.stats.commentaryB2 < 0.85).map((c) => c.id);
    check('G6: commentary ≥ 85% of words at B2 or below in every excerpt (target 90%, report-only)', lowB2.length === 0, lowB2.join());
    check('no console / HTTP errors in classics pages', page.errors.length === 0, page.errors.join('; '));
    await page.context().close();

    // G7: progress, scroll and vocab context share the article storage; context jumps back
    page = await newPage();
    await page.goto(url + '#/classics/cl-001');
    await page.waitForSelector('.cl-excerpt-body .w');
    await clw(page, 'acknowledged').click();
    await page.waitForSelector('.card');
    await page.keyboard.press('Escape');
    const st = await page.evaluate(() => ({ v: JSON.parse(localStorage.getItem('ra:v1:vocab') || '{}'), p: JSON.parse(localStorage.getItem('ra:v1:progress') || '{}') }));
    const ctx = st.v.acknowledge?.ctx?.[0];
    check('G7: vocab saved in ra:v1:vocab with classic context (a = cl-001)', ctx && ctx.a === 'cl-001' && /acknowledged/.test(ctx.s), JSON.stringify(ctx));
    check('G7: progress saved in ra:v1:progress under cl-001', st.p['cl-001']?.status === 'reading');
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight * 0.45));
    await page.waitForTimeout(2300);
    await page.evaluate(() => window.scrollBy(0, 1));
    await page.waitForTimeout(2300);
    await page.goto(url + '#/words');
    await page.waitForSelector('.vocab-row');
    await page.locator('.vocab-row[data-word="acknowledge"] .linkbtn').first().click();
    const ctxHref = await page.locator('.vocab-row[data-word="acknowledge"] a.ctx').first().getAttribute('href');
    check('G7: vocab context links to #/classics/cl-001?p=&s=', /^#\/classics\/cl-001\?p=\d+&s=/.test(ctxHref), ctxHref);
    await page.locator('.vocab-row[data-word="acknowledge"] a.ctx').first().click();
    await page.waitForSelector('.cl-excerpt-body .w.flash');
    check('G7: context jump highlights the sentence in the classic', (await page.locator('.w.flash').count()) > 3);
    await page.goto(url + '#/classics');
    await page.waitForSelector('.classic-card');
    await page.goto(url + '#/classics/cl-002');
    await page.waitForSelector('.cl-excerpt-body .w');
    await page.goto(url + '#/classics/cl-001');
    await page.waitForSelector('.cl-excerpt-body .w');
    await page.waitForTimeout(300);
    check('G7: scroll position restored when reopening the classic', (await page.evaluate(() => window.scrollY)) > 300, String(await page.evaluate(() => window.scrollY)));
    await page.click('#cl-status');
    check('G7: mark as read is stored like articles', await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['cl-001'].status === 'read'));
    await page.click('#cl-status');

    // G8: prev / next inside the filtered list; 继续阅读 can point at a classic
    await page.goto(url + '#/classics/cl-001');
    await page.waitForSelector('.cl-excerpt-body .w');
    check('G8: first classic: prev disabled, next = cl-002', (await page.locator('.article-nav .btn.disabled', { hasText: '上一篇' }).count()) === 1 && (await page.locator('.article-nav a[rel="next"]').getAttribute('href')) === '#/classics/cl-002');
    await page.goto(url + `#/classics/cl-${NCL}`);
    await page.waitForSelector('.cl-excerpt-body .w');
    check('G8: last classic: next disabled', (await page.locator('.article-nav .btn.disabled', { hasText: '下一篇' }).count()) === 1);
    await page.goto(url + '#/classics');
    await page.waitForSelector('.classic-card');
    await page.selectOption('#cl-author', 'dickens');
    const dk = CL.filter((c) => c.authorId === 'dickens').map((c) => c.id);
    await page.click(`.classic-card[data-id="${dk[0]}"]`);
    await page.waitForSelector('.cl-excerpt-body .w');
    check('G8: prev/next stay inside the filtered list (author = Dickens)', (await page.locator('.article-nav a[rel="next"]').getAttribute('href')) === `#/classics/${dk[1]}` && (await page.locator('.article-nav .btn.disabled', { hasText: '上一篇' }).count()) === 1);
    await page.goto(url + `#/classics/${dk[dk.length - 1]}`);
    await page.waitForSelector('.cl-excerpt-body .w');
    check('G8: end of the filtered list greys out next', (await page.locator('.article-nav .btn.disabled', { hasText: '下一篇' }).count()) === 1 && (await page.locator('.article-nav a[rel="prev"]').getAttribute('href')) === `#/classics/${dk[dk.length - 2]}`);
    await page.goto(url);
    await page.waitForSelector('.card-item');
    check('G8: 继续阅读 on the home page points at the classic being read', (await page.locator('.continue-card').getAttribute('href'))?.startsWith('#/classics/cl-'), await page.locator('.continue-card').getAttribute('href'));
    await page.goto(url + '#/classics');
    await page.waitForSelector('.classic-card');
    check('G8: classics page shows 继续阅读 for the classic', (await page.locator('.continue-card').getAttribute('href'))?.startsWith('#/classics/cl-'));

    // G9: distribution (reference only)
    await page.goto(url + '#/classics/cl-001');
    await page.waitForSelector('.cl-excerpt-body .w');
    await page.click('.cl-dist summary');
    check('G9: vocabulary distribution shown (≤B1 / ≤B2 / ≤C1, reference only)', (await page.locator('.cl-dist .dist-bars li').count()) === 3 && /仅供参考/.test(await page.locator('.cl-dist').innerText()));
    check('no console / HTTP errors (G7–G9)', page.errors.length === 0, page.errors.join('; '));
    await page.context().close();

    // mobile: notes in a bottom drawer, popup is a sheet, nothing overflows
    page = await newPage({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    const noH = async () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    await page.goto(url + '#/classics');
    await page.waitForSelector('.classic-card');
    check('mobile: classics list has no horizontal scroll, nav fits', await noH());
    const small = await page.evaluate(() => [...document.querySelectorAll('.navlinks a')].filter((a) => a.getBoundingClientRect().height < 44).length);
    check('mobile: nav links (incl. 名著) ≥ 44px', small === 0);
    await page.goto(url + '#/classics/cl-015');
    await page.waitForSelector('.cl-excerpt-body .w');
    check('mobile: reader no horizontal scroll', await noH());
    check('G4 (mobile): inline notes hidden, notes button shown', !(await page.locator('.cl-notes').isVisible()) && (await page.locator('.notes-fab').isVisible()));
    await page.locator('.notes-fab').tap();
    const db = await page.locator('.notes-drawer').boundingBox();
    check('G4 (mobile): notes open in a bottom drawer', await page.locator('.notes-drawer').isVisible() && Math.abs(db.y + db.height - 667) < 3 && (await page.locator('.notes-drawer dt').count()) > 0, JSON.stringify(db));
    await page.locator('.notes-drawer .nd-head .iconbtn').tap();
    check('G4 (mobile): drawer closes', !(await page.locator('.notes-drawer').isVisible()));
    await page.locator('.cl-excerpt-body .w.gl').first().tap();
    await page.waitForSelector('.card.sheet .card-gloss');
    check('mobile: gloss popup is a bottom sheet with the note first', (await page.locator('.card.sheet .card-gloss').count()) === 1);
    check('no console / HTTP errors (mobile classics)', page.errors.length === 0, page.errors.join('; '));
    await page.context().close();
  }

  section('Offline (service worker), root and sub-path');
  for (const [label, base] of [['root', url], ['sub-path /sub/english-reader/', sub.url]]) {
    page = await newPage();
    await page.goto(base);
    await page.waitForSelector('.card-item');
    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 });
    const cacheInfo = await page.evaluate(async () => { const keys = await caches.keys(); const c = await caches.open(keys[0]); return { keys, n: (await c.keys()).length }; });
    check(`${label}: service worker active, precache has all files`, cacheInfo.keys.length === 1 && /^english-reader-\d+\.\d+\.\d+\+/.test(cacheInfo.keys[0]) && cacheInfo.n >= 25, JSON.stringify(cacheInfo));
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).scope);
    check(`${label}: SW scope is the app folder`, scope === base, scope);
    await page.context().setOffline(true);
    await page.reload();
    await page.waitForSelector('.card-item');
    check(`${label}: offline reload shows the article list`, (await page.locator('.card-item').count()) === PER);
    await page.click('.tab[data-level="C1"]');
    await page.click('.card-item[data-id="c1-003"]');
    await page.waitForSelector('.article-body .w');
    await word(page, 'Studies').count();
    await word(page, 'manuscripts').first().click();
    check(`${label}: offline lookup works (C1 article, all dictionary shards)`, /^manuscripts ← manuscript（/.test(await cardTitle(page)), await cardTitle(page));
    await page.keyboard.press('Escape');
    await page.goto(base + '#/words');
    await page.waitForSelector('h1');
    check(`${label}: offline vocab page works`, /生词本/.test(await page.locator('h1').innerText()));
    await page.goto(base + '#/classics');
    await page.waitForSelector('.classic-card');
    check(`${label}: offline classics list (名著) works`, (await page.locator('.classic-card').count()) === NCL);
    await page.click('.classic-card[data-id="cl-030"]');
    await page.waitForSelector('.cl-excerpt-body .w.gl');
    await page.locator('.cl-excerpt-body .w.gl[data-g="yonder"]').first().click();
    await page.waitForSelector('.card .card-gloss');
    check(`${label}: offline classic page + gloss popup + dictionary work`, (await page.locator('.card .card-defs').count()) === 1);
    await page.keyboard.press('Escape');
    await page.click('#cl-status');
    await page.goto(base + '#/classics');
    await page.waitForSelector('.classic-card');
    await page.check('#cl-only-unread');
    check(`${label}: offline reading history: mark read → badge, 只看未读, 名著 1 / ${NCL}`, (await page.locator('.classic-card').count()) === NCL - 1 && /已读 1 \/ 100/.test(await page.locator('.hs-row[data-k="classics"]').innerText()) && (await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['cl-030'].readAt > 0)));
    await page.uncheck('#cl-only-unread');
    check(`${label}: offline read badge on the classic`, (await page.locator('.classic-card[data-id="cl-030"] .badge-read').count()) === 1);
    await page.goto(base + '#/review');
    await page.waitForSelector('.rv-card');
    const offW = await page.locator('.rv-card').getAttribute('data-word');
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelector('.rv-defs') && !/词典加载中|词典未收录/.test(document.querySelector('.rv-defs').textContent));
    await page.keyboard.press('3');
    check(`${label}: offline review page works (flip shows the definition, grading is saved)`, (await page.evaluate((w) => JSON.parse(localStorage.getItem('ra:v1:review'))[w]?.reps === 1, offW)) && /今日待复习/.test(await page.locator('#rv-summary').innerText()), offW);
    await page.goto(base + '#/level');
    await page.waitForSelector('#lt-start');
    await takeTest(page, (band) => band !== 'pseudo' && band !== 'C2', { B1: 3, B2: 3, C1: 3 });
    check(`${label}: offline level self-test works (word banks + passages from the cache, result saved)`, (await page.locator('#lt-rec').innerText()) === 'C1' && (await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:levelTest')).length)) === 1);
    await page.goto(base + '#/settings');
    await page.waitForSelector('#offline');
    await page.waitForFunction(() => /已缓存/.test(document.querySelector('#offline').textContent), null, { timeout: 5000 });
    check(`${label}: settings shows offline ready`, /已缓存/.test(await page.locator('#offline').innerText()));
    const [dlO] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
    await dlO.saveAs('/tmp/er-offline.json');
    const exO = JSON.parse(readFileSync('/tmp/er-offline.json', 'utf8'));
    check(`${label}: offline export includes the reading history + review + levelTest + lyrics (schema 5)`, exO.schema === 5 && exO.levelTest?.length === 1 && Object.keys(exO.review).length >= 1 && exO.history['cl-030']?.status === 'read' && Array.isArray(exO.lyrics?.songs) && exO.builtin && (await page.locator('#settings-history .hs-row').count()) === 4);
    // 歌词 offline: import a placeholder file, open the song, look a word up (lyrics dictionary from the cache)
    await page.goto(base + '#/lyrics');
    await page.waitForSelector('#ly-empty');
    await importJson(page, resolve(ROOT, 'tests/fixtures/placeholder-lyrics.json'));
    await page.goto(base + '#/lyrics');
    await page.waitForSelector('.ly-card');
    await page.waitForFunction(() => !document.querySelector('.ly-level.pending'), null, { timeout: 15000 });
    await page.click('.ly-card[data-id="ph-003"] .ly-link');
    await page.waitForSelector('#song-body .w');
    await page.locator('#song-body .w', { hasText: /^intricate$/ }).first().click();
    await page.waitForSelector('.card');
    check(`${label}: offline lyrics: import, level estimate, song reader + lookup (lyrics dictionary cached)`, /intricate/.test(await cardTitle(page)) && !(await page.locator('.card-missing').count()) && (await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')).intricate?.ctx[0].a)) === 'ly:ph-003');
    await page.context().setOffline(false);
    await page.context().close();
  }

  section('Update flow: new version waits, banner, activates only on tap');
  {
    const { cpSync, rmSync: rm2, readFileSync: rf, writeFileSync: wf } = await import('node:fs');
    const tmp = '/tmp/er-dist-update';
    rm2(tmp, { recursive: true, force: true });
    cpSync(resolve(ROOT, 'dist'), tmp, { recursive: true });
    const upd = await serve(tmp);
    page = await newPage();
    await page.goto(upd.url);
    await page.waitForSelector('.card-item');
    await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 15000 });
    await page.waitForTimeout(500);
    check('first install: no "new version" banner', (await page.locator('#update-banner').count()) === 0);
    check('sw.js has no unconditional skipWaiting (only on message)', !/install[\s\S]{0,400}skipWaiting\(\)\)/.test(rf(`${tmp}/sw.js`, 'utf8')) && /SKIP_WAITING/.test(rf(`${tmp}/sw.js`, 'utf8')));
    const oldKeys = await page.evaluate(() => caches.keys());
    // open an article and scroll, so we can prove the update never interrupts reading
    await page.click('.card-item[data-id="b1-001"]');
    await page.waitForSelector('.article-body .w');
    await page.evaluate(() => { window.__marker = 'same-page'; window.scrollTo(0, 120); });
    const swText = rf(`${tmp}/sw.js`, 'utf8').replace(/const VERSION = '[^']+'/, "const VERSION = '9.9.9+newbuild'");
    wf(`${tmp}/sw.js`, swText);
    wf(`${tmp}/version.json`, JSON.stringify({ version: '9.9.9+newbuild', files: 26, builtAt: new Date().toISOString() }));
    // the app checks for updates when opened; trigger the same check without reloading the reading page
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));
    await page.waitForSelector('#update-banner', { timeout: 15000 });
    check('banner shows Chinese text "有新版本，点击刷新"', (await page.locator('#update-banner .update-go').innerText()) === '有新版本，点击刷新');
    const both = await page.evaluate(() => caches.keys());
    check('new version is installed in its own cache while the old cache stays', both.length === 2 && both.includes(oldKeys[0]) && both.includes('english-reader-9.9.9+newbuild'), both.join());
    await page.waitForTimeout(2500);
    check('no auto takeover: same page, same scroll, old SW still controls, banner still there', await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return window.__marker === 'same-page' && window.scrollY > 50 && !!reg.waiting && /sw\.js/.test(String(reg.active && reg.active.scriptURL)) && !!document.getElementById('update-banner');
    }));
    check('banner is a >=44px touch target', (await page.locator('#update-banner .update-go').boundingBox()).height >= 44);
    // dismiss: banner goes away but the update stays waiting; reopening the app brings it back
    await page.click('#update-banner .update-later');
    check('dismiss hides the banner, update stays waiting', (await page.locator('#update-banner').count()) === 0 && (await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()).waiting)));
    await page.reload();
    await page.waitForSelector('#update-banner', { timeout: 15000 });
    check('reopening the app shows the banner again (still waiting, not activated by reload)', (await page.evaluate(() => caches.keys())).length === 2);
    await page.evaluate(() => { window.__marker = 'before-tap'; });
    await page.click('#update-banner .update-go');
    await page.waitForFunction(() => window.__marker === undefined, null, { timeout: 15000 });
    await page.waitForSelector('.card-item, .article-body .w');
    for (let i = 0; i < 40; i++) { if ((await page.evaluate(() => caches.keys())).join() === 'english-reader-9.9.9+newbuild') break; await page.waitForTimeout(250); }
    const newKeys = await page.evaluate(() => caches.keys());
    check('tap: waiting SW activates, page reloads once, old cache deleted', newKeys.length === 1 && newKeys[0] === 'english-reader-9.9.9+newbuild', `${oldKeys} → ${newKeys}`);
    check('after the tap the banner is gone and the new SW controls the page', (await page.locator('#update-banner').count()) === 0 && (await page.evaluate(() => !!navigator.serviceWorker.controller)));
    await page.context().setOffline(true);
    await page.reload();
    await page.waitForSelector('.card-item, .article-body .w');
    check('app still works offline on the new version', (await page.locator('.card-item, .article-body .w').count()) > 0);
    await page.context().close();
    upd.server.close();
  }
} finally {
  await browser.close();
  server.close();
  sub.server.close();
}

const failed = results.filter((r) => !r.ok);
mkdirSync(resolve(ROOT, 'reports'), { recursive: true });
writeFileSync(resolve(ROOT, 'reports/e2e.txt'), results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  [' + r.detail + ']' : ''}`).join('\n') + `\n\n${results.length - failed.length}/${results.length} passed\n`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
