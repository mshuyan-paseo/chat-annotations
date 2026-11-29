import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Real React lifecycle, with a native host double exposing Fiber and native props.
// This checks bootstrap/menu/editor/streaming/tab-switch lifetime; it does not emulate iOS selection UI.
const host = `
import React, { forwardRef, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
export const Platform = { OS: 'ios', Version: 'test' };
export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
export const Alert = { alert() {} };
export const defineRpc = contract => contract;
const flat = style => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : typeof style === 'object' ? style : {};
const findFiber = node => {
  const key = Object.keys(node).find(k => k.startsWith('__reactFiber$'));
  return key ? node[key] : undefined;
};
export const View = forwardRef(function View({ children, style, accessibilityRole, accessibilityLabel, onPress, markdown, selectionSurface, lazyFabric, ...rest }, ref) {
  const attach = useCallback(node => {
    if (node) {
      if (lazyFabric) {
        const shadowNode = { tag: Math.random() };
        node.__fabricShadowNode = shadowNode;
        const syncFiber = () => {
          const f = findFiber(node);
          if (f) {
            f.stateNode = {
              node: shadowNode,
              canonical: node.__fabricCanonical || (node.__fabricCanonical = {
                publicInstance: null,
                viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } },
                currentProps: f.memoizedProps,
              }),
            };
          }
        };
        queueMicrotask(syncFiber);
      } else {
        node.__nativeProps = {};
        node.__viewConfig = { validAttributes: !window.disableNativeSelectionMenu && (markdown || selectionSurface) ? { contextMenuItems: true, onContextMenuItemPress: true } : {} };
        Object.defineProperty(node, '__internalInstanceHandle', { configurable: true, get: () => findFiber(node) });
        node.setNativeProps = props => {
          if (window.disablePrivatePillHide && props.style?.display === 'none') throw new Error('private hide unavailable');
          Object.assign(node.__nativeProps, props);
          if (props.style) Object.assign(node.style, props.style);
        };
      }
    }
    if (typeof ref === 'function') ref(node); else if (ref) ref.current = node;
  }, [markdown, ref, selectionSurface, lazyFabric]);
  useEffect(() => {
    // Keep lazyFabric currentProps updated on React re-renders just like Fabric commitUpdate.
  });
  return <div ref={attach} style={flat(style)} role={accessibilityRole} aria-label={accessibilityLabel} accessibilityRole={accessibilityRole} accessibilityLabel={accessibilityLabel} onClick={onPress} markdown={markdown} data-markdown={markdown ? 'true' : undefined} data-selection-surface={selectionSurface ? 'true' : undefined} data-lazy-fabric={lazyFabric ? 'true' : undefined}>{children}</div>;
});
export const Text = ({ children }) => <span>{children}</span>;
export const Pressable = View;
export const ScrollView = View;
export const Icon = () => <span>icon</span>;
export const TextInput = ({ accessibilityLabel, onChangeText, defaultValue, editable }) => <textarea aria-label={accessibilityLabel} defaultValue={defaultValue} disabled={editable === false} onChange={event => onChangeText(event.target.value)} />;
export const Modal = ({ open, children }) => open ? createPortal(<div role="dialog">{children}</div>, document.body) : null;
Modal.Content = View;
export const Markdown = ({ children }) => <View markdown={children}>{children}<View selectionSurface /></View>;
const toast = { show() {}, error() {} };
export const useToast = () => toast;
export const useAgent = (id, selector) => selector({ workspaceId: 'w1' });
const entries = new Map(), subscribers = new Set(); let revision = 0;
const emit = () => { revision++; subscribers.forEach(listener => listener()); };
export const addComposerPill = entry => {
  entries.set(entry.id, entry); emit();
  return { update(patch) { Object.assign(entry.button, patch); emit(); }, remove() { if (entries.delete(entry.id)) emit(); } };
};
const colors = Object.fromEntries(['foreground', 'foregroundMuted', 'border', 'accent', 'accentForeground', 'surface0', 'surface1', 'surface2'].map(key => [key, '#444']));
const props = { host: { id: 's1', label: 'Test host' }, workspaceId: 'w1', agentId: 'a1', theme: { colors }, layout: { compact: true, platform: 'ios' } };
function Pill({ entry }) {
  if (entry.button.visible === false) return null;
  const [open, setOpen] = useState(false), IconComponent = entry.button.icon, Content = entry.button.behavior.Content;
  return <><View accessibilityRole="button" accessibilityLabel={entry.button.title} onPress={() => setOpen(true)}><IconComponent {...props} size={16} color="#444" /><Text>{entry.button.label}</Text></View>{open && Content && <Content {...props} close={() => setOpen(false)} />}</>;
}
export function Pills() {
  useSyncExternalStore(listener => { subscribers.add(listener); return () => subscribers.delete(listener); }, () => revision);
  return [...entries.values()].map(entry => <Pill key={entry.id} entry={entry} />);
}
`;
const fixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Markdown, View, Pills, addComposerPill } from 'native-test-host';
import { startNativeAnnotations } from './client/native.tsx';
import { AnnotationStore } from './shared/store.ts';
let raw = null;
const store = new AnnotationStore({ read: () => raw, write: value => { raw = value; } });
const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
window.nativeStages = [];
window.nativeStageEvents = [];
window.fabricNativePropsByNode = new WeakMap();
if (!new URLSearchParams(location.search).has('disable-native-selection-menu')) {
  window.nativeFabricUIManager = {
    setNativeProps(node, payload) {
      window.fabricNativePropsByNode.set(node, { ...(window.fabricNativePropsByNode.get(node) || {}), ...payload });
    },
  };
}
const renderers = [];
const client = {
  paseo: { agents: { list: async () => ({ entries: [{ agent: { id: 'a1', workspaceId: 'w1' } }] }) } },
  rpc: async (contract, request) => {
    if (contract.name.endsWith('status')) {
      window.nativeStages.push(request.stage);
      window.nativeStageEvents.push(request);
      return {};
    }
    if (request.op === 'add') store.add(scope, request.anchor, request.question);
    if (request.op === 'update') store.edit(scope, request.id, request.revision, request.question);
    if (request.op === 'remove') store.remove(scope, request.id, request.revision);
    return { raw: raw ?? JSON.stringify({ version: 1, notes: [], batches: [] }) };
  },
  addComposerPill, addScreen: () => () => {},
  addCommandCenterItem: item => { window.commandCenterItems.push(item.id); return () => {}; },
  addTimelineRenderer: renderer => { renderers.push(renderer); return () => {}; }, addTimelineTransformer: () => () => {},
};
function Historical({ messageId, occurrenceKey, message, phase }) {
  return <View markdown={message}><View lazyFabric /></View>;
}
function Agent({ serverId, context, agentId }) {
  const [visible, setVisible] = useState(true);
  const [streamText, setStreamText] = useState('流式初始');
  window.__setAgentVisible = setVisible;
  window.__setStreamText = setStreamText;
  const PluginMsg = renderers[0]?.Component;
  const hostProps = { id: 's1', label: 'Test host' };
  const colors = Object.fromEntries(['foreground', 'foregroundMuted', 'border', 'accent', 'accentForeground', 'surface0', 'surface1', 'surface2'].map(key => [key, '#444']));
  return visible ? <>
    <Historical messageId="old-row" occurrenceKey="old-occurrence" message="历史回复" phase="complete" />
    {PluginMsg && <PluginMsg agentId={agentId} host={hostProps} layout={{ compact: true, platform: 'ios' }} theme={{ colors }} timestamp={new Date()} item={{ type: 'plugin', kind: 'native-annotations', version: 1, data: { messageId: 'stream-row', text: streamText } }} />}
    <Pills />
  </> : null;
}
window.disableNativeSelectionMenu = new URLSearchParams(location.search).has('disable-native-selection-menu');
window.disablePrivatePillHide = new URLSearchParams(location.search).has('disable-private-pill-hide');
window.commandCenterItems = [];
window.stopNativeAnnotations = startNativeAnnotations(client);
createRoot(document.getElementById('root')).render(<Agent serverId="s1" context={{ workspaceId: 'w1' }} agentId="a1" />);
`;
const bundle = await build({ stdin: { contents: fixture, loader: 'jsx', resolveDir: process.cwd() }, bundle: true, write: false, format: 'iife', plugins: [{ name: 'native-host', setup(builder) {
  if (process.argv[2]) builder.onLoad({ filter: /[\\/]client[\\/]native\.tsx$/ }, async args => ({ contents: await readFile(process.argv[2], 'utf8'), loader: 'tsx', resolveDir: args.path.slice(0, args.path.lastIndexOf('native.tsx')) }));
  builder.onResolve({ filter: /^(native-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/(?:react-native|ui))?)?)$/ }, () => ({ path: 'host', namespace: 'native-test' }));
  builder.onLoad({ filter: /.*/, namespace: 'native-test' }, () => ({ contents: host, loader: 'jsx', resolveDir: process.cwd() }));
} }] });
const server = createServer((request, response) => { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end('<meta charset="utf-8"><div id="root"></div><script>' + bundle.outputFiles[0].text.replaceAll('</script', '<\\/script') + '</script>'); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.setDefaultTimeout(7000);
try {
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => document.querySelector('[data-markdown]')?.__nativeProps?.contextMenuItems?.some(item => item.text === '批注'));
  await page.waitForFunction(() => {
    const lazy = document.querySelector('[data-lazy-fabric]');
    const props = lazy && window.fabricNativePropsByNode.get(lazy.__fabricShadowNode);
    return props?.contextMenuItems?.some(item => item.text === '批注');
  });
  await page.waitForFunction(() => document.querySelector('[data-selection-surface]')?.__nativeProps?.contextMenuItems?.some(item => item.text === '批注'));
  assert.equal(await page.getByRole('button', { name: '聊天批注', exact: true }).isVisible(), false);

  // Streaming update on plugin Message keeps menu patched immediately without lockout.
  await page.evaluate(() => window.__setStreamText('流式初始 + 更新后文本'));
  await page.waitForFunction(() => {
    const nodes = [...document.querySelectorAll('[data-selection-surface]')];
    return nodes.length >= 1 && nodes.every(n => n.__nativeProps?.contextMenuItems?.some(item => item.text === '批注'));
  });

  // Tab switch (hide/unmount -> restore/remount) immediately restores menu on existing historical + plugin messages.
  await page.evaluate(() => window.__setAgentVisible(false));
  await page.waitForFunction(() => !document.querySelector('[data-markdown]'));
  await page.evaluate(() => window.__setAgentVisible(true));
  await page.waitForFunction(() => {
    const lazy = document.querySelector('[data-lazy-fabric]');
    const lazyProps = lazy && window.fabricNativePropsByNode.get(lazy.__fabricShadowNode);
    const surfaces = [...document.querySelectorAll('[data-selection-surface]')];
    return lazyProps?.contextMenuItems?.some(item => item.text === '批注')
      && surfaces.length >= 1
      && surfaces.every(n => n.__nativeProps?.contextMenuItems?.some(item => item.text === '批注'));
  });

  const select = () => page.evaluate(() => document.querySelector('[data-markdown]').__nativeProps.onContextMenuItemPress({ nativeEvent: { itemText: '批注', selectedText: '历史', selectionStart: 0, selectionEnd: 2 } }));
  await select();
  await page.getByRole('textbox', { name: '批注问题' }).fill('第一条中文批注');
  await page.getByRole('button', { name: '保存批注' }).click();
  await page.getByRole('button', { name: '聊天批注', exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '聊天批注', exact: true }).click();
  await page.getByRole('button', { name: '调整批注：第一条中文批注' }).click();
  await page.getByRole('button', { name: '删除批注' }).click();
  await page.getByRole('button', { name: '聊天批注', exact: true }).waitFor({ state: 'hidden' });
  await select();
  await page.getByRole('textbox', { name: '批注问题' }).waitFor({ state: 'visible' });
  assert.deepEqual(errors, []);
  console.log('PASS native React lifecycle: cold lazy Fabric + historical menu, streaming update, tab remount recovery, hidden empty pill, first Chinese note, delete to zero, select again');
  await page.goto('http://127.0.0.1:' + server.address().port + '?disable-native-selection-menu=1&disable-private-pill-hide=1');
  await page.waitForFunction(() => window.commandCenterItems.includes('manual-annotation'));
  await page.waitForTimeout(3500);
  assert.equal(await page.getByRole('button', { name: '聊天批注', exact: true }).isVisible(), false);
  console.log('PASS native fallback: zero annotations stay hidden and manual entry remains in Command Center');
} catch (error) {
  console.error('Native stages:', await page.evaluate(() => window.nativeStages));
  console.error('Page errors:', errors);
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
