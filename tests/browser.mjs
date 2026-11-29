import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const bundle = await build({ entryPoints: ['tests/fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline' });
const html = `<!doctype html><meta charset="utf-8"><style>body{font:16px system-ui;background:#f5f5f6;color:#252529;margin:0}main{max-width:780px;margin:40px auto;padding-bottom:300px}article{padding:20px;background:white;border-radius:12px;margin:20px 0;line-height:1.7}.composer{position:fixed;bottom:30px;width:780px;background:white;box-shadow:0 8px 40px #0002;border:1px solid #ddd;border-radius:14px;padding:14px;box-sizing:border-box}textarea{background:transparent;color:inherit;font:inherit;width:100%;height:70px;border:0;resize:none}.actions{display:flex;justify-content:space-between}button{cursor:pointer}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
page.setDefaultTimeout(7000);
const errors = []; page.on('pageerror', e => errors.push(e.message));
const url = `http://127.0.0.1:${server.address().port}`;
let count = 0;
async function check(name, fn) { await fn(); console.log(`PASS ${++count}: ${name}`); }
async function annotate(message, quote, question, occurrence = 0) {
  const pos = await page.evaluate(({ message, quote, occurrence }) => {
    const el = document.querySelector(`[data-message-id="${message}"]`);
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); const nodes = [];
    for (let n; n = walker.nextNode();) nodes.push(n);
    const all = nodes.map(n => n.textContent).join(''); let start = -1;
    for (let n = 0; n <= occurrence; n++) start = all.indexOf(quote, start + 1);
    if (start < 0) throw Error('missing quote');
    const r = document.createRange(); let offset = 0;
    for (const node of nodes) { const end = offset + node.length;
      if (start >= offset && start < end) r.setStart(node, start - offset);
      if (start + quote.length > offset && start + quote.length <= end) r.setEnd(node, start + quote.length - offset);
      offset = end;
    }
    getSelection().removeAllRanges(); getSelection().addRange(r); const rect = r.getBoundingClientRect();
    return { x: rect.x + 3, y: rect.y + rect.height / 2 };
  }, { message, quote, occurrence });
  await page.mouse.click(pos.x, pos.y, { button: 'right' });
  await page.getByRole('menuitem', { name: '批注', exact: true }).click();
  await page.getByRole('textbox', { name: '批注问题' }).fill(question);
  await page.getByRole('button', { name: '保存批注', exact: true }).click();
}
try {
  await page.goto(url);
  await check('zero annotations leave no composer annotation tray', async () => {
    await page.waitForTimeout(450);
    assert.equal(await page.locator('.ca-tray').count(), 0);
  });
  await check('selection context menu, exact duplicate anchor and one card per annotation', async () => {
    await annotate('m1', '重复内容', '第一问', 1);
    await annotate('m2', '另一条消息', '第二问');
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-card]').length === 2);
    assert.equal(await page.getByRole('button', { name: '发送批注', exact: true }).count(), 0);
    assert.equal(await page.locator('[data-ca-marker]').count(), 2);
  });
  await check('edit via original-text icon and preserve creation order', async () => {
    await page.getByRole('button', { name: 'Voice input', exact: true }).click();
    assert.equal(await page.evaluate(() => fixture.calls.length), 0);
    assert.equal(await page.evaluate(() => fixture.voiceClicks), 1);
    await page.locator('textarea[data-composer-input]').press('Shift+Enter');
    await page.locator('textarea[data-composer-input]').dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.equal(await page.evaluate(() => fixture.calls.length), 0);
    await page.locator('textarea[data-composer-input]').fill('');
    await page.locator('[data-ca-marker]').first().click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('修改后的第一问');
    await page.getByRole('button', { name: '保存批注', exact: true }).click();
    await page.locator('textarea[data-composer-input]').fill('分别给出例子');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.waitForFunction(() => fixture.calls.length === 1 && document.querySelectorAll('[data-ca-card]').length === 0);
    assert.equal(await page.locator('.ca-tray').count(), 0);
    const call = await page.evaluate(() => fixture.calls[0]);
    assert.ok(call.text.startsWith('分别给出例子'));
    assert.ok(call.text.indexOf('修改后的第一问') < call.text.indexOf('第二问'));
    assert.equal(call.options.attachments[0].data, 'original-image');
  });
  await check('annotation-only send uses the native composer callback', async () => {
    await page.evaluate(() => { fixture.includeAttachment = false; fixture.refresh(); });
    await page.getByRole('button', { name: 'Start voice', exact: true }).waitFor({ state: 'visible' });
    await annotate('m2', '第二个批注', '只有批注');
    assert.equal(await page.locator('textarea[data-composer-input]').inputValue(), '');
    assert.equal(await page.getByRole('button', { name: '发送批注', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.waitForFunction(() => fixture.calls.length === 2 && document.querySelectorAll('[data-ca-card]').length === 0);
    assert.ok((await page.evaluate(() => fixture.calls[1].text)).includes('只有批注'));
    assert.deepEqual(await page.evaluate(() => fixture.calls[1].options.attachments), []);
    await page.getByRole('button', { name: 'Start voice', exact: true }).waitFor({ state: 'visible' });
  });
  await check('sent icon can reopen, virtualized message remount restores icons, scope is isolated', async () => {
    await page.locator('[data-ca-marker]').first().click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('再次追问');
    await page.getByRole('button', { name: '保存批注', exact: true }).click();
    await page.evaluate(() => fixture.toggleMessage()); await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-ca-marker]').count(), 2);
    await page.evaluate(() => fixture.toggleMessage()); await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-ca-marker]').count(), 3);
    await page.evaluate(() => fixture.switchAgent('other')); await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-ca-card]').count(), 0);
    assert.equal(await page.locator('.ca-tray').count(), 0);
    await page.evaluate(() => fixture.switchAgent('a1')); await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-ca-card]').count(), 1);
  });
  await check('native queue is preserved and acceptance is observed when queued message is sent', async () => {
    await page.evaluate(() => { fixture.running = true; fixture.behavior = 'queue'; fixture.refresh(); });
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.waitForFunction(() => fixture.queue.length === 1);
    assert.equal(await page.evaluate(() => fixture.calls.length), 2);
    await page.evaluate(async () => { const queued = fixture.queue.shift(); await fixtureClient.sendAgentMessage(queued.agentId, queued.payload.text, { attachments: queued.payload.attachments }); });
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-card]').length === 0);
  });
  await check('unknown send retains drafts and blocks duplicate send; reload and GET recover acceptance', async () => {
    await page.evaluate(() => { fixture.running = false; fixture.mode = 'reject'; fixture.refresh(); });
    await annotate('m2', '另一条消息', '断线的问题');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.waitForFunction(() => document.body.textContent.includes('待核实'));
    const calls = await page.evaluate(() => fixture.calls.length);
    await page.locator('textarea[data-composer-input]').press('Enter');
    assert.equal(await page.evaluate(() => fixture.calls.length), calls);
    await page.reload(); await page.waitForTimeout(600);
    assert.equal(await page.locator('[data-ca-card]').count(), 1);
    const data = await page.evaluate(() => JSON.parse(localStorage.getItem('paseo.chat-annotations.v1')));
    await page.evaluate(body => { fixture.paginate = true; fixture.history.push({ item: { type: 'user_message', text: body } }); }, data.batches.at(-1).body);
    await page.getByRole('button', { name: '核实发送结果', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-card]').length === 0);
  });
  await annotate('m1', '跨格式选择 的文本', '跨格式的解释');
  await mkdir('docs/evidence', { recursive: true });
  await page.screenshot({ path: 'docs/evidence/desktop-annotations.png' });
  await page.evaluate(() => { document.body.style.background = '#18181b'; document.body.style.color = '#f4f4f5'; document.querySelector('.composer').style.background = '#252529'; document.querySelectorAll('article').forEach(el => el.style.background = '#252529'); });
  await page.waitForTimeout(600); await page.screenshot({ path: 'docs/evidence/desktop-annotations-dark.png' });
  await check('cleanup removes UI and restores client method', async () => {
    await page.evaluate(() => cleanupAnnotations());
    assert.equal(await page.locator('[data-ca-owned]').count(), 0);
    assert.equal(await page.evaluate(() => fixtureClient.sendAgentMessage === fixtureOriginalSend), true);
    assert.deepEqual(errors, []);
  });
  await writeFile('docs/evidence/browser-results.json', JSON.stringify({ passed: count, pageErrors: errors, date: new Date().toISOString() }, null, 2));
} catch (error) {
  console.log(await page.evaluate(() => ({ body: document.body.innerText.slice(-3000), data: localStorage.getItem('paseo.chat-annotations.v1'), calls: window.fixture?.calls, errors: [] })));
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
