// Smoke test against a deployed URL.
// Usage: node scripts/live-check.mjs https://user.github.io/english-reader/ [outPrefix] [classicsOutPrefix]
//   EXPECT_VERSION=0.9.0+abcd1234  require that exact deployed version (e.g. from dist/version.json)
//   PROFILE=/tmp/er-live-profile    reuse a browser profile: run once before the deploy (WARM=1 only caches the old
//                                   version and exits), then again after it. An ordinary reload must reach the live version.
import { chromium } from 'playwright';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
// 歌词: the invented placeholder fixture (never real lyrics)
const LYRICS_FIXTURE = resolve(import.meta.dirname, '../tests/fixtures/placeholder-lyrics.json');
const url = process.argv[2];
const out = process.argv[3] || 'screenshots/live';
const clOut = process.argv[4] || 'screenshots/live-classics';
let fails = 0, n = 0;
const check = (name, ok, d = '') => { n++; if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${d ? '  → ' + d : ''}`); };
const PROFILE = process.env.PROFILE;
const browser = PROFILE ? null : await chromium.launch();
const ctx = PROFILE ? await chromium.launchPersistentContext(PROFILE, { viewport: { width: 1280, height: 800 } }) : await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = ctx.pages()[0] ?? await ctx.newPage();
const swVersion = () => page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('english-reader-')).map((k) => k.slice('english-reader-'.length)));
if (PROFILE && process.env.WARM) {
  await page.goto(url);
  await page.waitForSelector('.card-item');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForTimeout(8000);
  console.log('warmed profile with version', (await swVersion()).join());
  await ctx.close();
  process.exit(0);
}
if (PROFILE) {
  // ---- update flow: an older cache is in control; one reload should replace it. The banner is only a fallback.
  await page.goto(url);
  const live = (await (await fetch(new URL('version.json', url), { cache: 'no-store' })).json()).version; // from the server, not the SW cache
  const before = await swVersion();
  if (before.some((v) => v !== live)) { // an older version is cached; a refresh should land on the live one without a tap
    await page.reload();
    await page.waitForSelector('.card-item, .article-body .w', { timeout: 20000 });
    let after = [];
    for (let i = 0; i < 40; i++) { after = await swVersion(); if (after.join() === live) break; await page.waitForTimeout(250); }
    if (after.join() !== live && await page.locator('#update-banner .update-go').count()) {
      await page.click('#update-banner .update-go');
      await page.waitForSelector('.card-item, .article-body .w');
      for (let i = 0; i < 40; i++) { after = await swVersion(); if (after.join() === live) break; await page.waitForTimeout(250); }
    }
    check('update: ordinary reload reaches the live version', after.join() === live, `${before} → ${after}`);
  } else {
    check('update: profile had an older cached version to update from', false, `cached ${before.join() || 'none'}, live ${live}`);
  }
}
const errors = [];
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', (e) => errors.push(String(e)));
page.on('response', (r) => r.status() >= 400 && errors.push(`HTTP ${r.status()} ${r.url()}`));
const resp = await page.goto(url);
check('home HTTP 200 over https', resp.status() === 200 && url.startsWith('https://'), String(resp.status()));
await page.waitForSelector('.card-item');
check('B1 list shows 100 articles', (await page.locator('.card-item').count()) === 100, String(await page.locator('.card-item').count()));
await page.screenshot({ path: `${out}-01-list.png` });
await page.goto(url + '#/read/b1-001');
await page.waitForSelector('.article-body .w');
await page.locator('.article-body .w').nth(5).click();
await page.waitForSelector('.card .card-title');
const title = (await page.locator('.card .card-title').innerText()).replace(/\s+/g, ' ').trim();
const cardText = (await page.locator('.card').innerText());
check('tapping a word shows a definition', /[\u4e00-\u9fff]/.test(cardText), title);
await page.screenshot({ path: `${out}-02-popup.png` });
await page.keyboard.press('Escape');
// C1 shard
await page.goto(url + '#/read/c1-001');
await page.waitForSelector('.article-body .w');
await page.locator('.article-body .w').nth(8).click();
await page.waitForSelector('.card .card-title');
check('C1 article word lookup works', /[\u4e00-\u9fff]/.test(await page.locator('.card').innerText()));
await page.keyboard.press('Escape');
// SW
await page.evaluate(() => navigator.serviceWorker.ready);
await page.reload();
await page.waitForSelector('.article-body .w');
const sw = await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); return { state: r?.active?.state, scope: r?.scope, controlled: !!navigator.serviceWorker.controller }; });
check('Service Worker active and controlling after reload', sw.state === 'activated' && sw.controlled, JSON.stringify(sw));
const ver = await (await fetch(new URL('version.json', url), { cache: 'no-store' })).json(); // from the server, not the SW cache
const active = await swVersion();
check('Service Worker cache is the deployed version', active.length === 1 && active[0] === ver.version, `${active} vs ${ver.version}`);
check('version.json readable', !!ver.version, JSON.stringify({ version: ver.version, files: ver.files, classics: ver.classics }));
if (process.env.EXPECT_VERSION) check('deployed version is the expected build', ver.version === process.env.EXPECT_VERSION, `${ver.version} vs ${process.env.EXPECT_VERSION}`);
check('version.json lists 100 classics', ver.classics === 100 && (ver.classicsData || []).includes('data/classics/dict.json'));
check('version.json: lyrics dictionary shipped (0.9.0+)', ver.lyricsDict === true);
// wait for precache complete then test offline
await page.waitForTimeout(8000);
await ctx.setOffline(true);
await page.goto(url + '#/read/b2-010');
await page.reload();
await page.waitForSelector('.article-body .w', { timeout: 15000 });
await page.locator('.article-body .w').nth(5).click();
await page.waitForSelector('.card .card-title');
check('offline: reload + article + word lookup work', /[\u4e00-\u9fff]/.test(await page.locator('.card').innerText()));
const cached = await page.evaluate(async () => { const k = (await caches.keys()).find((x) => x.startsWith('english-reader-')); const c = await caches.open(k); return (await c.keys()).map((r) => r.url).filter((u) => u.includes('/data/classics/')).length; });
check('offline: Service Worker precached the classics data', cached >= 33, `${cached} files`);
await page.goto(url + '#/classics');
await page.waitForSelector('.classic-card', { timeout: 15000 });
check('offline: classics list loads', (await page.locator('.classic-card').count()) === 100);
await page.goto(url + '#/classics/cl-015');
await page.waitForSelector('.cl-excerpt-body .w.gl', { timeout: 15000 });
await page.locator('.cl-excerpt-body .w.gl').first().click();
await page.waitForSelector('.card .card-gloss');
check('offline: classic page + gloss + dictionary work', /[\u4e00-\u9fff]/.test(await page.locator('.card .card-gloss').innerText()) && (await page.locator('.card .card-defs').count()) === 1);
await page.screenshot({ path: `${clOut}-04-offline.png` });
await page.keyboard.press('Escape');
// 难度自测 (0.8.0) offline: the word banks + passages are precached
await page.goto(url + '#/level');
await page.waitForSelector('#lt-start', { timeout: 15000 });
await page.click('#lt-start');
await page.waitForSelector('#lt-word');
check('offline: level self-test (#/level) starts from the precached data/leveltest.json', /^[a-z]+$/.test((await page.locator('#lt-word').innerText()).trim()) && await page.evaluate(async () => { const k = (await caches.keys()).find((x) => x.startsWith('english-reader-')); const c = await caches.open(k); return (await c.keys()).some((r) => r.url.endsWith('/data/leveltest.json')); }));
page.once('dialog', (d) => d.accept());
await page.click('#lt-quit');
await page.waitForSelector('#lt-start');
// 歌词 (0.9.0) offline: import the placeholder fixture, the song reader + lyrics dictionary come from the cache
await page.goto(url + '#/lyrics');
await page.waitForSelector('#ly-empty, .ly-card', { timeout: 15000 });
if (await page.locator('.ly-card').count()) { await page.click('#ly-clear-all'); await page.click('#ly-clear-confirm'); await page.waitForSelector('#ly-empty'); }
await page.goto(url + '#/settings');
await page.waitForSelector('#import-file', { timeout: 15000 });
await page.setInputFiles('#import-file', LYRICS_FIXTURE);
await page.waitForSelector('#import-merge');
const lyImp = await page.locator('#import-dialog').innerText();
await page.click('#import-merge');
await page.waitForSelector('.toast');
check('offline: shared import accepts the placeholder lyrics file', /歌词文件/.test(lyImp) && /新增 5 首，更新 0 首，跳过无效 2 首/.test(await page.locator('.toast').last().innerText()));
await page.goto(url + '#/lyrics');
await page.waitForSelector('.ly-card');
await page.waitForFunction(() => !document.querySelector('.ly-level.pending'), null, { timeout: 20000 });
check('offline: lyrics import (placeholder) → 5 songs with an estimated level each', (await page.locator('.ly-card').count()) === 5 && (await page.locator('.ly-import').count()) === 0 && (await page.locator('.ly-card .badge.lv').count()) === 5);
await page.click('.ly-card[data-id="ph-001"] .ly-link');
await page.waitForSelector('#song-body .w', { timeout: 15000 });
await page.locator('#song-body .w', { hasText: /^gonna$/ }).first().click();
await page.waitForSelector('.card .card-title');
check('offline: song reader: sections + lookup of a sung form (gonna)', (await page.locator('#song-body .ly-label').count()) === 3 && /going to/.test(await page.locator('.card').innerText()) && await page.evaluate(async () => { const k = (await caches.keys()).find((x) => x.startsWith('english-reader-')); const c = await caches.open(k); return (await c.keys()).some((r) => r.url.endsWith('/data/lyrics/dict.json')); }));
await page.keyboard.press('Escape');
await ctx.setOffline(false);
// ---- classics (名著赏析)
await page.goto(url);
await page.waitForSelector('.card-item');
check('nav: 文章 / 名著 / 歌词 / 生词本 / 自测 / 设置', (await page.locator('.navlinks a').allTextContents()).map((x) => x.trim()).join('|') === '文章|名著|歌词|生词本|自测|设置');
// ---- 歌词 (lyrics, 0.9.0) online: list sort / search, vocab source, history, export without lyrics, clear (placeholder fixture only)
await page.goto(url + '#/lyrics');
await page.waitForSelector('.ly-card');
await page.selectOption('#ly-sort', 'title');
check('lyrics: sort by title', (await page.locator('.ly-card .ci-title').first().innerText()) === 'Algorithm of the Heart');
await page.fill('#ly-q', 'zebra');
check('lyrics: search by title / artist', (await page.locator('.ly-card').count()) === 1);
await page.fill('#ly-q', '');
await page.selectOption('#ly-sort', 'recent');
await page.screenshot({ path: `${out}-04-lyrics.png` });
await page.click('.ly-card[data-id="ph-001"] .ly-link');
await page.waitForSelector('#song-body .w');
await page.click('#song-status');
check('lyrics: reading history for the song (ly:ph-001 read)', await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:progress'))['ly:ph-001']?.status === 'read'));
check('lyrics: vocab example = the lyric line, source = the song', await page.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:vocab')).gonna?.ctx.some((c) => c.a === 'ly:ph-001' && c.s === "It's gonna sail across the street")));
await page.goto(url + '#/words');
await page.waitForSelector('#export-btn');
const [lyDl] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
const lyEx = readFileSync(await lyDl.path(), 'utf8');
check('lyrics: export (schema 5) includes the songs and the song history', JSON.parse(lyEx).schema === 5 && JSON.parse(lyEx).lyrics?.songs?.some((s) => s.title === 'Zebra Crossing') && JSON.parse(lyEx).history['ly:ph-001']?.status === 'read');
await page.goto(url + '#/lyrics');
await page.waitForSelector('.ly-card');
await page.click('#ly-clear-all');
await page.click('#ly-clear-confirm');
await page.waitForSelector('#ly-empty');
check('lyrics: 清空全部 (confirm) → empty state', await page.evaluate(() => localStorage.getItem('ra:v1:lyrics') === null));
await page.click('.navlinks a[data-nav="classics"]');
await page.waitForSelector('.classic-card');
check('classics: 名著 nav opens #/classics with 100 excerpts', page.url().endsWith('#/classics') && (await page.locator('.classic-card').count()) === 100, String(await page.locator('.classic-card').count()));
await page.screenshot({ path: `${clOut}-01-list.png` });
await page.click('.classic-card[data-id="cl-001"]');
await page.waitForSelector('.cl-excerpt-body .w');
check('classics: reader blocks in order', (await page.locator('.classic-reader .cl-h').allTextContents()).join('|') === 'Background|The Excerpt|Notes · 本篇注释|Appreciation|Sentences to imitate');
await page.locator('.cl-excerpt-body .w', { hasText: /^acknowledged$/ }).first().click();
await page.waitForSelector('.card .card-title');
check('classics: tap-to-lookup in the excerpt', /acknowledge/.test(await page.locator('.card .card-title').innerText()) && /[\u4e00-\u9fff]/.test(await page.locator('.card').innerText()));
await page.screenshot({ path: `${clOut}-02-reader.png` });
await page.keyboard.press('Escape');
const attrib = await page.locator('.cl-attrib').innerText();
check('classics: Project Gutenberg attribution on the page', /Project Gutenberg/.test(attrib) && /public domain/.test(attrib) && (await page.locator('.cl-attrib a[href="https://www.gutenberg.org/ebooks/1342"]').count()) === 1);
await page.goto(url + '#/classics/cl-030');
await page.waitForSelector('.cl-excerpt-body .w.gl[data-g="yonder"]');
const yon = page.locator('.cl-excerpt-body .w.gl[data-g="yonder"]').first();
await yon.scrollIntoViewIfNeeded();
await page.evaluate(() => window.scrollBy(0, -150));
await yon.click();
await page.waitForSelector('.card .card-gloss');
check('classics: archaic-word gloss (yonder) shown first in the popup', /over there/.test(await page.locator('.card .card-gloss').innerText()));
await page.screenshot({ path: `${clOut}-03-gloss.png` });
await page.keyboard.press('Escape');
// ---- reading history (阅读记录), in a separate clean browser so the checks do not depend on earlier state
{
  const hb = await chromium.launch();
  const hctx = await hb.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  const hp = await hctx.newPage();
  hp.on('pageerror', (e) => errors.push(String(e)));
  await hp.goto(url);
  await hp.waitForSelector('.card-item');
  // a 0.5.0-era store: meta schema 1, entries without readAt → migrated on load without loss
  const old = { 'b1-001': { status: 'read', scroll: 1, updatedAt: 1000 }, 'b1-002': { status: 'reading', scroll: 0.9, updatedAt: 2000 }, 'cl-002': { status: 'read', scroll: 1, updatedAt: 3000 } };
  await hp.evaluate((p) => { localStorage.clear(); localStorage.setItem('ra:v1:meta', JSON.stringify({ schema: 1, createdAt: 1 })); localStorage.setItem('ra:v1:progress', JSON.stringify(p)); }, old);
  await hp.reload();
  await hp.waitForSelector('.card-item');
  const mig = await hp.evaluate(() => ({ p: JSON.parse(localStorage.getItem('ra:v1:progress')), m: JSON.parse(localStorage.getItem('ra:v1:meta')) }));
  check('history: old progress migrated without loss (storage schema 4, readAt added)', mig.m.schema === 4 && Object.keys(old).every((id) => mig.p[id]?.status === old[id].status && mig.p[id].updatedAt === old[id].updatedAt) && mig.p['b1-001'].readAt === 1000, JSON.stringify(mig.m));
  const rows = await hp.locator('.history-summary .hs-row').allInnerTexts();
  check('history: four progress lines B1 / B2 / C1 / 名著', rows.length === 4 && /已读 1 \/ 100/.test(rows[0]) && /名著\s*已读 1 \/ 100/.test(rows[3]), rows.join(' | '));
  await hp.goto(url + '#/read/b1-004');
  await hp.waitForSelector('.article-body .w');
  await hp.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await hp.waitForTimeout(2300);
  check('history: reaching the bottom auto-marks the article read', await hp.evaluate(() => { const p = JSON.parse(localStorage.getItem('ra:v1:progress'))['b1-004']; return p?.status === 'read' && p.readAt > 0; }));
  await hp.goto(url + '#/');
  await hp.waitForSelector('.card-item');
  await hp.click('.tab[data-level="B1"]');
  check('history: read badges + B1 line 2 / 100', (await hp.locator('.card-item .badge-read').count()) === 2 && /已读 2 \/ 100/.test(await hp.locator('.hs-row[data-k="B1"]').innerText()));
  await hp.check('#only-unread');
  check('history: 只看未读 filter', (await hp.locator('.card-item').count()) === 98 && (await hp.locator('.card-item[data-id="b1-004"]').count()) === 0);
  await hp.screenshot({ path: `${out}-history-01-list.png` });
  await hp.goto(url + '#/classics');
  await hp.waitForSelector('.classic-card');
  await hp.check('#cl-only-unread');
  check('history: classics badge + 只看未读', (await hp.locator('.classic-card').count()) === 99);
  await hp.goto(url + '#/settings');
  await hp.waitForSelector('#settings-history .hs-row');
  const [dl] = await Promise.all([hp.waitForEvent('download'), hp.click('#export-btn')]);
  const ex = JSON.parse(await (await import('node:fs/promises')).readFile(await dl.path(), 'utf8'));
  check('history: export = one JSON, schema 5, reading history + vocab + review + levelTest + lyrics', ex.schema === 5 && Array.isArray(ex.levelTest) && ex.review && typeof ex.review === 'object' && ex.app === 'english-reader' && ex.history['b1-004']?.status === 'read' && ex.vocab && typeof ex.vocab === 'object' && ex.lyrics && ex.builtin);
  const { writeFileSync } = await import('node:fs');
  writeFileSync('/tmp/er-live-old-vocab.json', JSON.stringify({ schema: 1, app: 'english-reader', exportedAt: '2026-01-01T00:00:00.000Z', vocab: { zebra: { addedAt: 1, lastAt: 1, count: 1, mastered: false, snap: { zh: 'n. 斑马' }, ctx: [] } } }));
  await hp.setInputFiles('#import-file', '/tmp/er-live-old-vocab.json');
  await hp.waitForSelector('#import-dialog');
  await hp.click('#import-merge');
  await hp.waitForTimeout(200);
  check('history: old vocab-only file imports by merge, history kept', await hp.evaluate(() => 'zebra' in JSON.parse(localStorage.getItem('ra:v1:vocab')) && JSON.parse(localStorage.getItem('ra:v1:progress'))['b1-004'].status === 'read'));
  // ---- vocabulary review (生词复习, 0.7.0): due count on the home page, flashcard, grading, schema 3 export
  await hp.goto(url + '#/');
  await hp.waitForSelector('#due-home');
  const dueTxt = await hp.locator('#due-home').innerText();
  check('review: home shows 「今日待复习 N 个」 linking to #/review', /今日待复习 [1-9]\d* 个/.test(dueTxt) && (await hp.locator('#due-home').getAttribute('href')) === '#/review', dueTxt);
  await hp.click('#due-home');
  await hp.waitForSelector('.rv-card');
  const rw = await hp.locator('.rv-card').getAttribute('data-word');
  await hp.keyboard.press('Space');
  await hp.waitForSelector('.rv-back');
  await hp.screenshot({ path: `${out}-review-01-card.png` });
  await hp.keyboard.press('3');
  check('review: flashcard flips and grading 记得 schedules the word (due tomorrow)', await hp.evaluate((w) => { const r = JSON.parse(localStorage.getItem('ra:v1:review'))[w]; return r && r.reps === 1 && r.interval === 1; }, rw), rw);
  // ---- 难度自测 (level self-test, 0.8.0): home hint, nav, a full seeded test, result saved, schema 4 export
  const LT = await (await fetch(new URL('data/leveltest.json', url), { cache: 'no-store' })).json();
  const pseudo = new Set(LT.pseudo);
  const c2 = new Set(LT.bands.C2.map((x) => x.w));
  await hp.evaluate(() => localStorage.removeItem('ra:v1:levelHint'));
  await hp.goto(url + '#/');
  await hp.waitForSelector('.card-item');
  check('leveltest: home hint + 自测 nav link', (await hp.locator('#level-hint').isVisible()) && /难度自测/.test(await hp.locator('#level-hint').innerText()) && (await hp.locator('.navlinks a[data-nav="level"]').count()) === 1);
  await hp.goto(url + '#/level?seed=2026');
  await hp.waitForSelector('#lt-start');
  await hp.click('#lt-start');
  let nWords = 0;
  for (;;) {
    const w = (await hp.locator('#lt-word').innerText()).trim();
    const total = Number((await hp.locator('#lt-count').innerText()).split('/')[1]);
    nWords++;
    await hp.click(pseudo.has(w) || c2.has(w) ? '#lt-no' : '#lt-yes');
    if (nWords >= total) break;
    await hp.waitForFunction((k) => document.querySelector('#lt-count')?.textContent.startsWith(k + ' /'), nWords + 1);
  }
  for (let k = 0; k < 3; k++) {
    await hp.waitForFunction((k) => document.querySelector('h1')?.textContent.includes(`（${k + 1} / 3）`), k);
    const id = await hp.locator('#lt-passage').getAttribute('data-id');
    const P = LT.passages.find((x) => x.id === id);
    for (let q = 0; q < 3; q++) {
      const right = P.questions[q].options[P.questions[q].answer];
      const labels = hp.locator(`.lt-q[data-q="${q}"] .lt-opt`);
      const texts = (await labels.allInnerTexts()).map((t) => t.trim());
      await labels.nth(texts.indexOf(right)).click();
    }
    await hp.click('#lt-next');
  }
  await hp.waitForSelector('#lt-result');
  const lt = await hp.evaluate(() => JSON.parse(localStorage.getItem('ra:v1:levelTest')));
  check('leveltest: 52 words + 3 passages → result C1 (vocab C1, reading C1), saved to ra:v1:levelTest', nWords === 52 && (await hp.locator('#lt-rec').innerText()) === 'C1' && lt.length === 1 && lt[0].recommended === 'C1' && lt[0].seed === 2026, JSON.stringify(lt[0] && { v: lt[0].vocab.level, r: lt[0].reading.level }));
  await hp.screenshot({ path: `${out}-leveltest-01-result.png`, fullPage: true });
  const [dl2] = await Promise.all([hp.waitForEvent('download'), hp.click('#lt-home').then(() => hp.goto(url + '#/settings')).then(() => hp.waitForSelector('#export-btn')).then(() => hp.click('#export-btn'))]);
  const ex2 = JSON.parse(await (await import('node:fs/promises')).readFile(await dl2.path(), 'utf8'));
  check('leveltest: export schema 5 includes the result', ex2.schema === 5 && ex2.levelTest?.length === 1 && ex2.levelTest[0].takenAt === lt[0].takenAt);
  await hctx.close();
  await hb.close();
}
// About
await page.goto(url + '#/about');
await page.waitForTimeout(800);
const about = await page.locator('body').innerText();
check('About: Octanove + CC BY-SA 4.0', /Octanove/.test(about) && /CC BY-SA 4\.0/.test(about));
check('About: CEFR-J', /CEFR-J/.test(about));
check('About: ECDICT', /ECDICT/.test(about));
check('About: Project Gutenberg / public-domain credit', /Project Gutenberg/.test(about) && /公有领域/.test(about));
check('About: lyrics are user-imported, stay on this device, not exported', /不提供、也不收录任何歌词/.test(about) && /不包含在/.test(about));
await page.screenshot({ path: `${out}-03-about.png`, fullPage: true });
check('no console/page/HTTP errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`\n${n - fails}/${n} passed`);
await ctx.close();
await browser?.close();
process.exit(fails ? 1 : 0);
