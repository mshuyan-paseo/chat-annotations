import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Real React lifecycle with a native host double. Verifies the public-contract
// native flow: streaming transform skip, message-level annotation entry,
// attachment sync both ways, manager editing and the manual fallback screen.
const host = `
import React, { forwardRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnnotationStore } from './shared/store.ts';

export const Platform = { OS: 'ios', Version: 'test' };
const flat = style => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : typeof style === 'function' ? flat(style({ pressed: false })) : typeof style === 'object' ? style : {};
export const View = forwardRef(function View({ children, style, ...rest }, ref) {
  return <div ref={ref} style={flat(style)} role={rest.accessibilityRole} aria-label={rest.accessibilityLabel}>{children}</div>;
});
export const Text = ({ children, style }) => <span style={flat(style)}>{children}</span>;
export const Pressable = ({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole }) => (
  <div role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} onClick={disabled ? undefined : onPress} style={flat(style)}>{children}</div>
);
export const Icon = ({ name }) => <span data-icon={name} />;
export const Markdown = ({ children }) => <div data-markdown="true">{children}</div>;
export const ScrollView = ({ children }) => <div style={{ display: 'flex', overflowX: 'auto' }}>{children}</div>;
export const Modal = ({ open, title, children }) => open ? createPortal(<div role="dialog" aria-label={title}>{children}</div>, document.body) : null;
Modal.Content = ({ children }) => <div>{children}</div>;
export const TextInput = ({ accessibilityLabel, defaultValue, value, onChangeText, placeholder, editable }) => (
  <textarea aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false}
    {...(value !== undefined ? { value } : { defaultValue })}
    onChange={event => onChangeText(event.target.value)} />
);
const toastErrors = window.__toastErrors = [];
export const useToast = () => ({ show() {}, error(message) { toastErrors.push(message); } });
export const copyText = async () => {};
export const ComposerPill = ({ label, title, onPress }) => <button aria-label={title ?? label} onClick={onPress}>{label}</button>;
export const defineRpc = contract => contract;
export const PluginAttachmentSearchPayloadSchema = { safeParse: value => ({ success: true, data: value }) };

// ---- composer double with official attachment semantics ----
const PLUGIN_ID = 'chat-annotations';
const composerStates = new Map();
const listeners = new Set(); let revision = 0;
const emit = () => { revision++; listeners.forEach(listener => listener()); };
const useRevision = () => useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => revision);
function composerState(agentId) {
  let state = composerStates.get(agentId);
  if (!state) { state = { attachments: [] }; composerStates.set(agentId, state); }
  return state;
}
export function composerFor(agentId) {
  const state = composerState(agentId);
  return {
    context: 'agent', prompt: '',
    get attachments() { return state.attachments.filter(a => a.pluginId === PLUGIN_ID).map(a => ({ sourceId: a.sourceId, item: a.item })); },
    addAttachment({ sourceId, item }) {
      if (state.attachments.some(a => a.pluginId === PLUGIN_ID && a.sourceId === sourceId && a.item.id === item.id)) return;
      state.attachments = [...state.attachments, { kind: 'plugin_resource', pluginId: PLUGIN_ID, sourceId, item }];
      emit();
    },
    removeAttachment({ sourceId, itemId }) {
      state.attachments = state.attachments.filter(a => !(a.pluginId === PLUGIN_ID && a.sourceId === sourceId && a.item.id === itemId));
      emit();
    },
  };
}
export const useComposers = selector => { useRevision(); return [composerFor(selector.agentId ?? 'a1')]; };
export const useAgent = (id, selector) => selector({ workspaceId: 'w1' });

// ---- mobile storage RPC double ----
let raw = null;
const store = new AnnotationStore({ read: () => raw, write: value => { raw = value; } });
const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
window.nativeOps = [];
window.nativeAttachmentCount = () => composerState('a1').attachments.length;
window.nativeAttachmentItems = () => composerState('a1').attachments.map(a => a.item);
window.nativeRemoveAttachment = () => {
  const state = composerState('a1');
  const item = state.attachments[0];
  if (item) { state.attachments = state.attachments.filter(a => a !== item); emit(); }
};

// ---- registrations ----
const pillItems = [], screens = [], transformers = [], renderers = [];
window.commandCenterItems = [];
export const theme = { colors: Object.fromEntries(['foreground', 'foregroundMuted', 'border', 'accent', 'accentForeground', 'surface0', 'surface1', 'surface2'].map(key => [key, '#444'])) };
export const layout = { compact: true, platform: 'ios' };
export const client = {
  async rpc(contract, request) {
    if (contract.name === 'chat-annotations.search') return { items: [] };
    window.nativeOps.push(request.op);
    if (request.op === 'add') store.add(scope, request.anchor, request.question);
    if (request.op === 'update') store.update(scope, request.id, request.revision, request.question);
    if (request.op === 'remove') store.remove(scope, request.id, request.revision);
    if (request.op === 'clear') store.clear(scope);
    return { raw: raw ?? JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} }) };
  },
  addAttachmentSource(source) { window.attachmentSource = source; return () => {}; },
  addComposerPillItem(item) { pillItems.push(item); emit(); return () => { const i = pillItems.indexOf(item); if (i >= 0) pillItems.splice(i, 1); emit(); }; },
  addScreen(screen) { screens.push(screen); emit(); return () => { const i = screens.indexOf(screen); if (i >= 0) screens.splice(i, 1); emit(); }; },
  addCommandCenterItem(item) { window.commandCenterItems.push(item.id); return () => {}; },
  addTimelineRenderer(renderer) { renderers.push(renderer); emit(); return () => { const i = renderers.indexOf(renderer); if (i >= 0) renderers.splice(i, 1); emit(); }; },
  addTimelineTransformer(transformer) { transformers.push(transformer); return () => { const i = transformers.indexOf(transformer); if (i >= 0) transformers.splice(i, 1); }; },
  composers(selector) { return [composerFor(selector.agentId ?? 'a1')]; },
};
window.nativeTransformers = transformers;
window.nativeRenderers = renderers;
window.nativeScreens = screens;
const hostProps = { id: 's1', label: 'Test host' };
export function Pills() {
  useRevision();
  const [popover, setPopover] = useState(null);
  const props = { host: hostProps, workspaceId: 'w1', agentId: 'a1', theme, layout, openScreen() {}, openPopover: Content => setPopover(() => Content) };
  const PopoverContent = popover;
  return <>
    {pillItems.map(item => <item.Component key={item.id} {...props} />)}
    {PopoverContent && createPortal(<div data-ca-popover="true"><PopoverContent {...props} close={() => setPopover(null)} /></div>, document.body)}
  </>;
}
export function PluginMessage({ text, messageId }) {
  useRevision();
  const Renderer = renderers[0]?.Component;
  if (!Renderer) return null;
  return <Renderer agentId="a1" host={hostProps} layout={layout} theme={theme} timestamp={new Date()} item={{ type: 'plugin', kind: 'chat-annotations', version: 1, data: { messageId, text } }} />;
}
export function ManualScreenHost() {
  useRevision();
  const screen = screens.find(s => s.id === 'manual-annotation');
  if (!screen) return null;
  const Component = screen.Component;
  return <Component theme={theme} layout={layout} host={hostProps} openScreen={() => {}} />;
}
`;
const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import contribute from './index.client.ts';
import { client, Pills, PluginMessage, ManualScreenHost } from 'native-test-host';
window.stopNativeAnnotations = contribute(client);
function App() {
  return <>
    <PluginMessage messageId="m1" text="历史回复的第一段内容。" />
    <Pills />
    <ManualScreenHost />
  </>;
}
createRoot(document.getElementById('root')).render(<App />);
`;
const bundle = await build({
  stdin: { contents: fixture, loader: 'jsx', resolveDir: process.cwd() }, bundle: true, write: false, format: 'iife',
  plugins: [{
    name: 'native-host',
    setup(builder) {
      builder.onResolve({ filter: /^(native-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'native-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'native-test' }, () => ({ contents: host, loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const server = createServer((request, response) => { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end('<meta charset="utf-8"><div id="root"></div><script>' + bundle.outputFiles[0].text.replaceAll('</script', '<\\/script') + '</script>'); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.stack ?? error.message));
page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
page.setDefaultTimeout(7000);
let count = 0;
async function check(name, fn) { await fn(); console.log(`PASS ${++count}: ${name}`); }
const pill = () => page.getByRole('button', { name: '聊天批注', exact: true });
try {
  await page.goto('http://127.0.0.1:' + server.address().port);
  await check('streaming messages skip the plugin transform; complete messages convert', async () => {
    const result = await page.evaluate(() => {
      const transformer = window.nativeTransformers[0];
      const item = { type: 'assistant_message', messageId: 'm1', text: '流式中的文本' };
      return {
        streaming: transformer.transform({ item, phase: 'streaming' }),
        complete: transformer.transform({ item, phase: 'complete' }),
        noMessageId: transformer.transform({ item: { type: 'assistant_message', text: '历史' }, phase: 'complete' }),
      };
    });
    assert.equal(result.streaming, undefined);
    assert.equal(result.complete.items[0].kind, 'chat-annotations');
    assert.equal(result.complete.items[0].data.text, '流式中的文本');
    assert.equal(result.noMessageId, undefined);
  });
  await check('zero annotations keep the pill hidden; message entry renders with Markdown', async () => {
    await page.waitForSelector('[data-markdown]');
    assert.equal(await pill().count(), 0);
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 0);
    assert.ok(await page.getByRole('button', { name: '批注这条消息' }).isVisible());
  });
  await check('message annotation creates the aggregate attachment through the host RPC', async () => {
    await page.getByRole('button', { name: '批注这条消息' }).click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('第一条中文批注');
    await page.getByRole('button', { name: '保存批注' }).click();
    await pill().waitFor({ state: 'visible' });
    assert.equal(await pill().textContent(), '批注 · 1');
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 1);
    const items = await page.evaluate(() => window.nativeAttachmentItems());
    assert.ok(items[0].text.includes('第一条中文批注'));
    assert.ok(items[0].text.includes('历史回复的第一段内容。'));
    assert.ok((await page.evaluate(() => window.nativeOps)).includes('add'));
  });
  await check('manager edits and deletes; deleting the last draft removes the attachment', async () => {
    await pill().click();
    await page.getByRole('button', { name: '调整批注：第一条中文批注' }).click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('修改后的批注');
    await page.getByRole('button', { name: '保存批注' }).click();
    await page.waitForFunction(() => window.nativeAttachmentItems()[0]?.text.includes('修改后的批注'));
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 1);
    await pill().click();
    await page.getByRole('button', { name: '调整批注：修改后的批注' }).click();
    await page.getByRole('button', { name: '删除批注' }).click();
    await pill().waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 0);
  });
  await check('external attachment removal clears drafts through the host clear op', async () => {
    await page.getByRole('button', { name: '批注这条消息' }).click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('外部移除的问题');
    await page.getByRole('button', { name: '保存批注' }).click();
    await pill().waitFor({ state: 'visible' });
    await page.evaluate(() => window.nativeRemoveAttachment());
    await pill().waitFor({ state: 'hidden' });
    await page.waitForFunction(() => window.nativeOps.includes('clear'));
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 0);
  });
  await check('manual fallback screen creates an annotation without any selection', async () => {
    await page.getByRole('textbox', { name: '手动批注引用内容' }).fill('手动粘贴的引用');
    await page.getByRole('button', { name: '选择会话 a1' }).click();
    await page.getByRole('button', { name: '添加手动批注' }).click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('手动引用的问题');
    await page.getByRole('button', { name: '保存批注' }).click();
    await pill().waitFor({ state: 'visible' });
    const items = await page.evaluate(() => window.nativeAttachmentItems());
    assert.ok(items[0].text.includes('手动粘贴的引用'));
    assert.ok(items[0].text.includes('手动引用的问题'));
    assert.ok(await page.evaluate(() => window.commandCenterItems.includes('manual-annotation')));
  });
  await check('cleanup removes registrations without page errors', async () => {
    await page.evaluate(() => window.stopNativeAnnotations());
    await page.waitForTimeout(300);
    assert.equal(await pill().count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.__toastErrors), []);
  });
  console.log(`PASS native React lifecycle: ${count} checks (streaming skip, message entry, RPC-backed sync, manager, external removal, manual fallback)`);
} catch (error) {
  console.error('Native ops:', await page.evaluate(() => window.nativeOps));
  console.error('Page errors:', errors);
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
