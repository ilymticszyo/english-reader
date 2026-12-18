// Screenshots of the 歌词 (lyrics) section — invented placeholder lyrics only (tests/fixtures), never real lyrics.
//   Usage: npm run build && node scripts/screenshots-lyrics.mjs   → screenshots/lyrics-*.png
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { serve } from './static-server.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = resolve(ROOT, 'screenshots');
const FIX = resolve(ROOT, 'tests/fixtures/placeholder-lyrics.json');
const FIX2 = resolve(ROOT, 'tests/fixtures/placeholder-lyrics-update.json');
mkdirSync(OUT, { recursive: true });
const { server, url } = await serve(resolve(ROOT, 'dist'));
const browser = await chromium.launch();
const ready = (page) => page.waitForFunction(() => document.querySelector('.ly-card') && !document.querySelector('.ly-level.pending'), null, { timeout: 20000 });

for (const [name, viewport, mobile] of [['', { width: 1280, height: 860 }, false], ['-mobile', { width: 375, height: 760 }, true]]) {
  const ctx = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
  const page = await ctx.newPage();
  await page.goto(url + '#/lyrics');
  await page.waitForSelector('#ly-empty');
  await page.screenshot({ path: `${OUT}/lyrics-empty${name}.png`, fullPage: !mobile });
  await page.goto(url + '#/settings');
  await page.waitForSelector('#import-file');
  await page.setInputFiles('#import-file', FIX);
  await page.waitForSelector('#import-merge');
  await page.click('#import-merge');
  await page.goto(url + '#/lyrics');
  await ready(page);
  await page.screenshot({ path: `${OUT}/lyrics-imported${name}.png` });
  if (!mobile) {
    await page.goto(url + '#/settings');
    await page.setInputFiles('#import-file', FIX2);
    await page.waitForSelector('#import-merge');
    await page.click('#import-merge');
    await page.goto(url + '#/lyrics');
    await ready(page);
    await page.screenshot({ path: `${OUT}/lyrics-merge.png` });
    await page.selectOption('#ly-sort', 'level');
    await page.fill('#ly-q', '');
    await page.screenshot({ path: `${OUT}/lyrics-sort-level.png` });
    await page.selectOption('#ly-sort', 'recent');
  }
  await page.click('.ly-card[data-id="ph-001"] .ly-link');
  await page.waitForSelector('#song-body .w');
  await page.evaluate(() => document.getElementById('toasts')?.replaceChildren());
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/lyrics-song${name}.png`, fullPage: !mobile });
  const w = page.locator('#song-body .w', { hasText: /^gonna$/ }).first();
  if (mobile) await w.tap(); else await w.click();
  await page.waitForSelector('.card');
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/lyrics-lookup${name}.png` });
  await page.keyboard.press('Escape');
  if (!mobile) {
    await page.locator('#song-body .w', { hasText: /^running$/ }).first().click();
    await page.waitForSelector('.card');
    await page.keyboard.press('Escape');
    await page.click('#song-status');
    await page.goto(url + '#/words');
    await page.waitForSelector('.vocab-row[data-word="gonna"]');
    await page.click('.vocab-row[data-word="gonna"] .vr-links .linkbtn:not(.card-btn)');
    await page.screenshot({ path: `${OUT}/lyrics-vocab.png` });
    await page.goto(url + '#/review?pool=lyrics');
    await page.waitForSelector('.rv-card');
    await page.keyboard.press('Space');
    await page.waitForSelector('.rv-source');
    await page.screenshot({ path: `${OUT}/lyrics-review.png` });
    await page.goto(url + '#/settings');
    await page.waitForSelector('#settings-history .hs-row[data-k="lyrics"]');
    await page.locator('#lyrics-note').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}/lyrics-settings.png` });
    await page.goto(url + '#/lyrics');
    await page.waitForSelector('.ly-card');
    await page.click('#ly-clear-all');
    await page.waitForSelector('#ly-clear-dialog');
    await page.screenshot({ path: `${OUT}/lyrics-clear-confirm.png` });
  }
  await ctx.close();
}
await browser.close();
server.close();
console.log('screenshots → screenshots/lyrics-*.png');
