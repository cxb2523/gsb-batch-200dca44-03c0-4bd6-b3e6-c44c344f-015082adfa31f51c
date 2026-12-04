const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

(async () => {
  const candidate = process.argv[2] === 'candidate';
  const tmp = process.env.RUNNER_TEMP;
  const url = 'https://etf.jtxaionline.com/cases/kol-opinion-map/';
  const browser = await chromium.launch({channel:'chrome',headless:true});
  try {
    for (const width of [1440,390]) {
      const mobile = width === 390;
      const page = await browser.newPage({viewport:{width,height:900},colorScheme:'dark',isMobile:mobile,hasTouch:mobile});
      const errors = [];
      page.on('pageerror',e=>errors.push(e.message));
      if (candidate) await page.route(url,route=>route.fulfill({path:path.join(tmp,'kol-candidate.html'),contentType:'text/html; charset=utf-8'}));
      await page.goto(url,{waitUntil:'domcontentloaded'});
      await page.frameLocator('iframe').locator('#vsList article.vs').first().waitFor();
      const frame = page.frames().find(f=>f.parentFrame()===page.mainFrame());
      const board = await frame.evaluate(()=>window.BOARD);
      if (candidate) assert.deepEqual(board,JSON.parse(fs.readFileSync(path.join(tmp,'kol-board.json'))));
      assert.equal(await frame.locator('#vsList article.vs').count(),board.topics.length);
      assert.equal(await frame.locator('select').first().inputValue(),board.meta.date);
      for (const [mode,bg] of [['dark','rgb(9, 23, 31)'],['light','rgb(245, 246, 248)']]) {
        await frame.waitForFunction(([m,c])=>document.documentElement.dataset.theme===m && getComputedStyle(document.body).backgroundColor===c,[mode,bg]);
        if (mode==='dark') await page.locator('[data-ft-theme-toggle]')[mobile?'tap':'click']();
      }
      assert.deepEqual(errors,[]);
      await page.close();
    }
  } finally {await browser.close();}
})().catch(e=>{console.error(e.message?.slice(0,240));process.exitCode=1;});
