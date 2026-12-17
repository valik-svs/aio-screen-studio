// Run with Node and a Playwright module path as argv[2]. No real theme files or LCD access.
const assert = require('node:assert/strict');
const { chromium } = require(process.argv[2] || 'playwright');

(async () => {
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      const layer = (id, x, locked = false) => ({ id, type: 'text', name: id, visible: true, locked,
        transform: { x, y: 80, width: 60, height: 40, rotation: 0, opacity: 1, fit: 'contain' }, content: { text: id } });
      window.testDocument = { id: 'test-theme', name: 'Editor smoke', version: 1,
        canvas: { width: 320, height: 320, background: 'transparent' }, assets: [],
        layers: [layer('Movable', 20), layer('Locked', 200, true),
          { ...layer('Second', 120), transform: { ...layer('Second', 120).transform, y: 180 } }] };
      window.saveCalls = 0;
      window.failSave = false;
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
        if (cmd === 'info') return { connected: false, port: null };
        if (cmd === 'list_themes') return [{ id: 'test-theme', name: 'Editor smoke', version: 1 }];
        if (cmd === 'load_theme') return structuredClone(window.testDocument);
        if (cmd === 'save_theme') {
          window.saveCalls++;
          if (window.failSave) throw new Error('Simulated disk failure');
          window.testDocument = structuredClone(args.document);
          return structuredClone(window.testDocument);
        }
        throw new Error(`Unexpected command: ${cmd}`);
      } };
    });
    await page.goto('http://127.0.0.1:5173');
    await page.getByRole('button', { name: /Editor smoke/ }).click();
    await page.getByRole('button', { name: 'Layer Editor', exact: true }).click();
    const canvas = page.getByRole('group', { name: '320 by 320 LCD canvas' });
    const layer = page.getByRole('button', { name: 'Select Movable', exact: true });
    await layer.waitFor();
    const drag = async (dx, dy, cancel = false) => {
      const box = await layer.boundingBox();
      await page.mouse.move(box.x + 10, box.y + 10);
      await page.mouse.down();
      await page.mouse.move(box.x + 10 + dx, box.y + 10 + dy, { steps: 5 });
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
    };
    assert.equal(Math.round((await canvas.boundingBox()).width), 320);
    await drag(30, 20);
    await page.waitForFunction(() => window.testDocument.layers[0].transform.x === 50);
    assert.equal(await page.evaluate(() => window.testDocument.layers[0].transform.y), 100);
    assert.equal(await page.evaluate(() => window.saveCalls), 1);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.waitForFunction(() => window.testDocument.layers[0].transform.x === 20);
    await page.getByRole('button', { name: '×2', exact: true }).click();
    assert.equal(Math.round((await canvas.boundingBox()).width), 640);
    await drag(40, 20);
    await page.waitForFunction(() => window.testDocument.layers[0].transform.x === 40);
    assert.equal(await page.evaluate(() => window.testDocument.layers[0].transform.y), 90);
    const saves = await page.evaluate(() => window.saveCalls);
    await drag(40, 20, true);
    assert.equal(await page.evaluate(() => window.saveCalls), saves);
    const locked = await page.getByRole('button', { name: 'Select Locked', exact: true }).boundingBox();
    await page.mouse.click(locked.x + 5, locked.y + 5);
    assert.equal(await page.getByRole('button', { name: 'Select Locked', exact: true }).getAttribute('aria-pressed'), 'false');
    await page.evaluate(() => { window.failSave = true; });
    await drag(30, 10);
    await page.getByRole('alert').filter({ hasText: 'Could not save the layer position' }).waitFor();
    assert.equal(await page.evaluate(() => window.testDocument.layers[0].transform.x), 40);
    await page.getByRole('button', { name: 'Free', exact: true }).click();
    await canvas.scrollIntoViewIfNeeded();
    const freeBox = await canvas.boundingBox();
    await page.mouse.move(freeBox.x + freeBox.width / 2, freeBox.y + freeBox.height / 2);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, 200);
    await page.waitForFunction(() => document.querySelector('.canvas-surface').getBoundingClientRect().width < 320);
    await page.keyboard.up('Control');
    await page.evaluate(() => { window.failSave = false; });
    await page.getByRole('button', { name: '1:1', exact: true }).click();
    await page.getByRole('button', { name: 'Select Second', exact: true }).click({ modifiers: ['Control'] });
    assert.equal(await layer.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('button', { name: 'Select Second', exact: true }).getAttribute('aria-pressed'), 'true');
    const groupSaves = await page.evaluate(() => window.saveCalls);
    await drag(20, 10);
    await page.waitForFunction(() => window.testDocument.layers[0].transform.x === 60);
    assert.equal(await page.evaluate(() => window.testDocument.layers[2].transform.x), 140);
    assert.equal(await page.evaluate(() => window.testDocument.layers[2].transform.y), 190);
    assert.equal(await page.evaluate(() => window.saveCalls), groupSaves + 1);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.waitForFunction(() => window.testDocument.layers[2].transform.x === 120);
    assert.equal(await page.evaluate(() => window.testDocument.layers[0].transform.x), 40);
    await page.getByRole('button', { name: 'Layers', exact: true }).click();
    assert.equal(await page.locator('.layers-panel').count(), 0);
    await page.getByRole('button', { name: 'Layers', exact: true }).click();
    await page.locator('.layers-list button').filter({ hasText: 'Movable' }).click();
    await page.getByLabel('Text', { exact: true }).fill('Unsaved text');
    await page.locator('.layers-list button').filter({ hasText: 'Second' }).click();
    await page.getByRole('dialog', { name: 'Save changes?' }).waitFor();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await page.getByLabel('Text', { exact: true }).inputValue(), 'Unsaved text');
    await page.locator('.layers-list button').filter({ hasText: 'Second' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForFunction(() => window.testDocument.layers[0].content.text === 'Unsaved text');
    await page.getByLabel('Text', { exact: true }).fill('Discard this');
    await page.getByRole('button', { name: 'Themes', exact: true }).click();
    await page.getByRole('button', { name: 'Don’t save', exact: true }).click();
    await page.getByRole('button', { name: 'Layer Editor', exact: true }).click();
    assert.equal(await page.getByLabel('Text', { exact: true }).inputValue(), 'Second');
    assert.deepEqual(errors, []);
    console.log('PASS: zoom coordinates, save once, Undo, Escape, lock, save failure, Free wheel, group move/Undo, panels, unsaved Save/Discard/Cancel.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
