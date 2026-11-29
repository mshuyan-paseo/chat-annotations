import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findNativeHost, patchSelectionMenu, createSelectionHostPatch, patchNativeSend, originalNativeMessages, messageNativeFibers, nativeSendInstances, setNativeAnnotationPresence, setNativePillVisible } from '../client/native-adapter.ts';

test('empty native pill hides its complete trigger while keeping the selection probe mounted', () => {
  const calls: any[] = [];
  const button: any = { memoizedProps: { accessibilityRole: 'button', accessibilityLabel: '聊天批注', style: [{ display: 'flex', padding: 8 }] }, stateNode: { setNativeProps: (props: any) => calls.push(props) } };
  const probe: any = { return: button };
  const instance = { __internalInstanceHandle: probe };
  const restore = setNativePillVisible(instance, false);
  assert.deepEqual(calls.at(-1), { style: { display: 'none' } });
  assert.equal(probe.return, button);
  setNativePillVisible(instance, true);
  assert.deepEqual(calls.at(-1), { style: { display: 'flex' } });
  restore?.();
  button.memoizedProps.accessibilityLabel = 'Other plugin';
  const previous = calls.length;
  assert.equal(setNativePillVisible(instance, false), undefined);
  assert.equal(calls.length, previous);
});

function fixture() {
  const calls: any[] = [], nativeProps: any[] = [];
  const client = { sendAgentMessage: async (...args: any[]) => { calls.push(args); } };
  const root: any = { stateNode: {} }; root.stateNode.current = root;
  const panel: any = { return: root, memoizedProps: { serverId: 's1', agentId: 'a1', workspaceId: 'w1' } }; root.child = panel;
  const probe: any = { return: panel, memoizedProps: {} }; panel.child = probe;
  const input: any = { return: panel, memoizedProps: { value: '正文', onChangeText() {}, onSubmit(payload: any) { calls.push(payload); }, attachments: [{ file: 'photo' }], client } }; probe.sibling = input;
  const textProps = { markdown: '第一段。第二段。', contextMenuItems: [], onContextMenuItemPress: undefined };
  const instance = { __internalInstanceHandle: probe, setNativeProps: (p: any) => nativeProps.push(p), __viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } } };
  const native: any = { return: probe, memoizedProps: textProps, stateNode: { canonical: { publicInstance: instance, currentProps: textProps } } }; probe.child = native;
  return { root, panel, probe, input, native, instance, calls, nativeProps };
}
test('native probe resolves current composer by exact scope, never neighboring agent', () => {
  const f = fixture();
  assert.equal(findNativeHost(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' })?.props, f.input.memoizedProps);
  assert.equal(findNativeHost(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'other' }), undefined);
});
test('native memo/forward-ref wrappers resolve one input; history uses actual row identity', () => {
  const f = fixture();
  const nested: any = { return: f.input, memoizedProps: f.input.memoizedProps }; f.input.child = nested;
  assert.equal(findNativeHost(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' })?.node, nested);
  f.probe.memoizedProps = { messageId: 'stable-history-row' };
  const assistant: any = { return: f.probe, memoizedProps: { occurrenceKey: 'occurrence', message: '原文', phase: 'complete' }, child: f.native };
  f.probe.child = assistant; f.native.return = assistant;
  assert.equal(originalNativeMessages(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' })[0].messageId, 'stable-history-row');
  assert.equal(originalNativeMessages(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'other' }).length, 0);
});
test('native selection appends its menu, validates ranges and restores props on cleanup', () => {
  const f = fixture(), events: any[] = [];
  const original = f.native.memoizedProps;
  const cleanup = patchSelectionMenu(f.native, event => events.push(event));
  assert.ok(cleanup);
  const props = f.native.stateNode.canonical.currentProps;
  assert.equal(f.nativeProps.at(-1).contextMenuItems.at(-1).text, '批注');
  props.onContextMenuItemPress({ nativeEvent: { itemText: '批注', selectedText: '第二段', selectionStart: 4, selectionEnd: 7 } });
  assert.equal(events[0].quote, '第二段');
  props.contextMenuItems.at(-1).onPress({ text: '第二段', selection: { start: 4, end: 7 } });
  assert.equal(events[1].quote, '第二段');
  props.onContextMenuItemPress({ nativeEvent: { itemText: '批注', selectedText: '错的', selectionStart: 4, selectionEnd: 7 } });
  assert.equal(events.length, 2);
  cleanup!(); assert.equal(f.native.memoizedProps, original);
  assert.deepEqual(f.nativeProps.at(-1).contextMenuItems, []);
});
test('native selection patches segmented hosts that do not carry a markdown prop', () => {
  const f = fixture(), events: any[] = [];
  f.probe.memoizedProps = { messageId: 'segment-row', occurrenceKey: 'segment-occurrence', message: '分段', phase: 'complete' };
  const props = { contextMenuItems: [] as any[] };
  const instance = { setNativeProps: (next: any) => { props.contextMenuItems = next.contextMenuItems; }, __viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } } };
  const segment: any = { return: f.native, memoizedProps: props, stateNode: { canonical: { publicInstance: instance, currentProps: props } } };
  f.native.child = segment;
  const cleanup = patchSelectionMenu(segment, event => events.push(event));
  assert.ok(cleanup);
  assert.equal(props.contextMenuItems.at(-1).text, '批注');
  props.contextMenuItems.at(-1).onPress({ text: '分段', selection: { start: 2, end: 4 } });
  assert.equal(events[0].quote, '分段');
  assert.ok(messageNativeFibers(f.instance).includes(segment));
  assert.ok(originalNativeMessages(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' }).some(item => item.fiber === segment));
  cleanup!();
});
test('send wrapper follows Pressability reconfiguration and restores native callbacks', () => {
  let originals = 0, annotations = 0;
  const press = { _config: { onPress: () => { originals++; } }, configure(config: any) { this._config = config; } };
  const originalConfigure = press.configure;
  const cleanup = patchNativeSend(press, () => { annotations++; return true; });
  press._config.onPress();
  press.configure({ onPress: () => { originals++; } }); press._config.onPress();
  assert.equal(annotations, 2); assert.equal(originals, 0);
  cleanup(); assert.equal(press.configure, originalConfigure); press._config.onPress(); assert.equal(originals, 1);
});
test('native send candidates exclude a reused voice or loading button', () => {
  const f = fixture(), action = () => {};
  const pressability = { _config: { onPress: action }, configure() {} };
  const primary: any = { memoizedProps: { kind: 'send', onDefaultSendAction: action }, memoizedState: { memoizedState: { current: pressability } } };
  f.input.child = primary;
  const host = findNativeHost(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' })!;
  assert.deepEqual(nativeSendInstances(host), [pressability]);
  const known = new Set([pressability]); pressability._config.onPress = () => {};
  assert.deepEqual(nativeSendInstances(host, known), [pressability]);
  primary.memoizedProps.kind = 'voice'; assert.equal(nativeSendInstances(host, known).length, 0);
  primary.memoizedProps.kind = 'send'; primary.memoizedProps.isSubmitLoading = true; assert.equal(nativeSendInstances(host, known).length, 0);
});
test('native send finds the unique Pressability callback wrapped by the host button', () => {
  const f = fixture(), action = () => {};
  const pressability = { _config: { onPress: () => action() }, configure() {} };
  f.input.child = { memoizedProps: { kind: 'send', onDefaultSendAction: action }, child: { memoizedState: { memoizedState: { current: pressability } } } };
  const host = findNativeHost(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' })!;
  assert.deepEqual(nativeSendInstances(host), [pressability]);
});
test('annotation-only presence enables the original send action without inserting text', () => {
  const f = fixture(), states: boolean[] = [];
  f.input.memoizedProps.value = '';
  const presenceRef = { current: false };
  const rootView = { __internalInstanceHandle: { memoizedProps: { testID: 'message-input-root' } } };
  f.input.memoizedState = { memoizedState: false, queue: { dispatch: (v: boolean) => states.push(v) }, next: { memoizedState: presenceRef, next: { memoizedState: { current: rootView } } } };
  const host = findNativeHost(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' })!;
  assert.equal(setNativeAnnotationPresence(host, true), true);
  assert.deepEqual(states, [true]); assert.equal(f.input.memoizedProps.value, '');
  assert.equal(setNativeAnnotationPresence(host, false), true); assert.deepEqual(states, [true, false]);
  f.input.memoizedProps.value = '正文'; setNativeAnnotationPresence(host, false); assert.equal(states.at(-1), true);
});

test('RN 0.81 Fabric lazy publicInstance === null patches via nativeFabricUIManager without touching before long press', () => {
  const fabricCalls: Array<{ node: any; payload: any }> = [];
  const prevManager = (globalThis as any).nativeFabricUIManager;
  (globalThis as any).nativeFabricUIManager = {
    setNativeProps(node: any, payload: any) { fabricCalls.push({ node, payload }); },
  };
  try {
    const events: any[] = [];
    const root: any = { stateNode: {} }; root.stateNode.current = root;
    const panel: any = { return: root, memoizedProps: { serverId: 's1', agentId: 'a1', context: { workspaceId: 'w1' } } }; root.child = panel;
    const probeInst: any = { setNativeProps() {} };
    const probeFiber: any = { return: panel, memoizedProps: { messageId: 'lazy-row', occurrenceKey: 'occ', message: '历史', phase: 'complete' }, stateNode: { canonical: { publicInstance: probeInst } } };
    probeInst.__internalInstanceHandle = probeFiber;
    panel.child = probeFiber;
    const shadowNode = { tag: 99 };
    const canonical: any = {
      publicInstance: null,
      viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } },
      currentProps: { markdown: '惰性原文', contextMenuItems: [] },
    };
    const lazyNative: any = {
      return: probeFiber,
      memoizedProps: canonical.currentProps,
      stateNode: { node: shadowNode, canonical },
    };
    probeFiber.child = lazyNative;

    assert.equal(messageNativeFibers(probeInst).length, 1);
    const originals = originalNativeMessages(probeInst, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' });
    assert.equal(originals.length, 1);
    assert.equal(originals[0].messageId, 'lazy-row');

    const patch = createSelectionHostPatch(lazyNative, event => events.push(event));
    assert.ok(patch);
    assert.equal(fabricCalls.length, 1);
    assert.equal(fabricCalls[0].node, shadowNode);
    assert.deepEqual(fabricCalls[0].payload.contextMenuItems, [{ text: '批注', icon: 'text.bubble' }]);
    assert.equal(fabricCalls[0].payload.onContextMenuItemPress, true);
    assert.equal(lazyNative.memoizedProps.contextMenuItems.length, 0);

    canonical.currentProps.onContextMenuItemPress({ nativeEvent: { itemText: '批注', selectedText: '惰性', selectionStart: 0, selectionEnd: 2 } });
    assert.equal(events.length, 1);
    assert.equal(events[0].quote, '惰性');

    patch!.cleanup();
    assert.equal(fabricCalls.length, 2);
    assert.deepEqual(fabricCalls[1].payload.contextMenuItems, []);
    assert.equal(fabricCalls[1].payload.onContextMenuItemPress, null);
  } finally {
    (globalThis as any).nativeFabricUIManager = prevManager;
  }
});

test('Fiber double-buffering swap does not wipe or lock out menu and syncs prop updates onto cloned node', () => {
  const fabricCalls: Array<{ node: any; payload: any }> = [];
  const prevManager = (globalThis as any).nativeFabricUIManager;
  (globalThis as any).nativeFabricUIManager = {
    setNativeProps(node: any, payload: any) { fabricCalls.push({ node, payload }); },
  };
  try {
    const events: string[] = [];
    const baseProps = { markdown: '初始文本', contextMenuItems: [] };
    const node1 = { rev: 1 };
    const canonical: any = {
      publicInstance: null,
      viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } },
      currentProps: baseProps,
    };
    const fiberA: any = { memoizedProps: baseProps, stateNode: { node: node1, canonical } };
    const patch = createSelectionHostPatch(fiberA, event => events.push(`a:${event.quote}`));
    assert.ok(patch);
    assert.equal(fabricCalls.length, 1);
    // React memoizedProps must remain untouched so Fabric diffing does not emit contextMenuItems: null.
    assert.deepEqual(fiberA.memoizedProps.contextMenuItems, []);

    // Bailout swaps current fiber from fiberA -> fiberB while canonical & currentProps stay intact.
    const fiberB: any = { alternate: fiberA, memoizedProps: baseProps, stateNode: { node: node1, canonical } };
    assert.equal(patch!.sync(fiberB, event => events.push(`b:${event.quote}`)), true);
    assert.equal(fabricCalls.length, 1);

    canonical.currentProps.onContextMenuItemPress({ nativeEvent: { itemText: '批注', selectedText: '初始', selectionStart: 0, selectionEnd: 2 } });
    assert.deepEqual(events, ['b:初始']);

    // Real commit updates canonical.currentProps and clones a new shadow node.
    const nextBaseProps = { markdown: '流式追加文本', contextMenuItems: [] };
    const node2 = { rev: 2 };
    canonical.currentProps = nextBaseProps;
    const fiberC: any = { alternate: fiberB, memoizedProps: nextBaseProps, stateNode: { node: node2, canonical } };
    assert.equal(patch!.sync(fiberC, event => events.push(`c:${event.quote}`)), true);
    assert.equal(fabricCalls.length, 2);
    assert.equal(fabricCalls[1].node, node2);
    assert.deepEqual(fabricCalls[1].payload.contextMenuItems, [{ text: '批注', icon: 'text.bubble' }]);

    canonical.currentProps.onContextMenuItemPress({ nativeEvent: { itemText: '批注', selectedText: '流式', selectionStart: 0, selectionEnd: 2 } });
    assert.deepEqual(events, ['b:初始', 'c:流式']);

    patch!.cleanup();
    assert.equal(canonical.currentProps, nextBaseProps);
    assert.equal(fabricCalls.at(-1)!.node, node2);
    assert.deepEqual(fabricCalls.at(-1)!.payload.contextMenuItems, []);
  } finally {
    (globalThis as any).nativeFabricUIManager = prevManager;
  }
});

test('nativeScope reads context.workspaceId, skips hidden OffscreenComponent subtrees, and accepts _viewConfig', () => {
  const f = fixture();
  delete f.panel.memoizedProps.workspaceId;
  f.panel.memoizedProps.context = { workspaceId: 'w1' };
  const hiddenProps = { markdown: '冻结会话内容', contextMenuItems: [] };
  const hiddenInst = { setNativeProps() {}, _viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } } };
  const hiddenMsg: any = { memoizedProps: hiddenProps, stateNode: { canonical: { publicInstance: hiddenInst, currentProps: hiddenProps } } };
  const hiddenOffscreen: any = { tag: 22, return: f.panel, memoizedState: { baseLanes: 1 }, memoizedProps: { mode: 'hidden' }, child: hiddenMsg };
  hiddenMsg.return = hiddenOffscreen;

  // Put visible historical message on ReactFabricHostComponent style `_viewConfig` as sibling.
  const visProps = { markdown: '可见历史', contextMenuItems: [] };
  const visCalls: any[] = [];
  const visInst = { setNativeProps: (p: any) => visCalls.push(p), _viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } } };
  const visMsg: any = { memoizedProps: visProps, stateNode: { canonical: { publicInstance: visInst, currentProps: visProps } } };
  const visWrap: any = { return: f.panel, memoizedProps: { occurrenceKey: 'occ2', message: '可见历史', phase: 'complete', messageId: 'vis-row' }, child: visMsg };
  visMsg.return = visWrap;
  f.probe.sibling = hiddenOffscreen;
  hiddenOffscreen.sibling = visWrap;
  visWrap.sibling = f.input;

  const found = originalNativeMessages(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' });
  assert.equal(found.length, 1);
  assert.equal(found[0].messageId, 'vis-row');
  assert.equal(found[0].fiber, visMsg);
  assert.equal(findNativeHost(f.instance, { serverId: 's1', workspaceId: 'w1', agentId: 'a1' })?.props, f.input.memoizedProps);
});
