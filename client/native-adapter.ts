import type { Anchor, Scope } from '../shared/model.ts';
import type { Host } from './host.ts';

export type NativeFiber = {
  tag?: number;
  return?: NativeFiber;
  child?: NativeFiber;
  sibling?: NativeFiber;
  alternate?: NativeFiber;
  memoizedProps?: Record<string, any>;
  memoizedState?: any;
  stateNode?: any;
};

export type SelectionHostPatch = {
  key: object;
  sync: (fiber: NativeFiber, select: (anchor: Omit<Anchor, 'messageId' | 'rowId'>) => void) => boolean;
  cleanup: () => void;
};

const ownedMenuItems = new WeakSet<object>();
const ownedHandlers = new WeakMap<Function, () => ((event: any) => void) | undefined>();

function isHiddenOffscreen(fiber: NativeFiber): boolean {
  return fiber.tag === 22 && (fiber.memoizedState != null || fiber.memoizedProps?.mode === 'hidden');
}

export function walkNative(root: NativeFiber, skipHiddenOffscreen = true): NativeFiber[] {
  const result: NativeFiber[] = [], stack = [root];
  while (stack.length) {
    const f = stack.pop()!;
    result.push(f);
    if (skipHiddenOffscreen && isHiddenOffscreen(f)) continue;
    for (let child = f.child; child; child = child.sibling) stack.push(child);
  }
  return result;
}

export function publicInstance(f: NativeFiber): any {
  return f.stateNode?.canonical?.publicInstance ?? (typeof f.stateNode?.setNativeProps === 'function' ? f.stateNode : undefined);
}

function viewAttributes(instance: any): Record<string, any> | undefined {
  return instance?.__viewConfig?.validAttributes ?? instance?._viewConfig?.validAttributes ?? instance?.viewConfig?.validAttributes;
}

function fabricUiManager(): any {
  const manager = (globalThis as any).nativeFabricUIManager;
  return typeof manager?.setNativeProps === 'function' ? manager : undefined;
}

function applyNativePropsToHost(
  fiber: NativeFiber,
  props: { contextMenuItems: any[]; onContextMenuItemPress?: ((event: any) => void) | undefined },
): boolean {
  const pub = publicInstance(fiber);
  if (typeof pub?.setNativeProps === 'function') {
    pub.setNativeProps(props);
    return true;
  }
  const node = fiber.stateNode?.node;
  const uiManager = fabricUiManager();
  if (node != null && uiManager) {
    const nativeItems = props.contextMenuItems.map((item: any) => ({
      text: item.text,
      ...(item.icon !== undefined ? { icon: item.icon } : {}),
    }));
    uiManager.setNativeProps(node, {
      contextMenuItems: nativeItems,
      onContextMenuItemPress: typeof props.onContextMenuItemPress === 'function' ? true : null,
    });
    return true;
  }
  return false;
}

/** Touch RN 0.81 childNodes in a bounded BFS so lazy canonical.publicInstance materializes early. */
function warmPublicInstances(view: any, maxNodes = 64): void {
  try {
    if (!view?.childNodes) return;
    const queue: any[] = [view];
    let visited = 0;
    while (queue.length && visited < maxNodes) {
      const current = queue.shift();
      visited++;
      const children = current?.childNodes;
      if (!children) continue;
      for (let i = 0; i < children.length && visited + queue.length < maxNodes; i++) {
        const child = children[i];
        if (child) queue.push(child);
      }
    }
  } catch { /* Non-DOM RN hosts or mock instances may omit childNodes. */ }
}

export function selectionMenuHost(fiber: NativeFiber): {
  key: object;
  fiber: NativeFiber;
  instance: any;
  canonical: any;
  attributes: Record<string, any>;
} | undefined {
  const canonical = fiber.stateNode?.canonical;
  const pub = publicInstance(fiber);
  const attributes = viewAttributes(pub) ?? canonical?.viewConfig?.validAttributes;
  if (!attributes?.contextMenuItems || !attributes?.onContextMenuItemPress) return;
  const hasPublicSetter = typeof pub?.setNativeProps === 'function';
  const hasFabricSetter = fiber.stateNode?.node != null && !!fabricUiManager();
  if (!hasPublicSetter && !hasFabricSetter) return;
  const key = canonical ?? pub;
  if (!key) return;
  return { key, fiber, instance: pub, canonical, attributes };
}

function probeFiber(instance: any): NativeFiber | undefined {
  return instance?.__internalInstanceHandle ?? instance?._internalInstanceHandle ?? instance?._internalFiberInstanceHandleDEV ?? instance?._reactInternals;
}

/** Keep native selection/editor hooks mounted while collapsing only our empty trigger. */
export function setNativePillVisible(probe: any, visible: boolean): (() => void) | undefined {
  for (let fiber = probeFiber(probe), depth = 0; fiber && depth < 160; fiber = fiber.return, depth++) {
    const props = fiber.memoizedProps, instance = publicInstance(fiber);
    if (props?.accessibilityRole !== 'button' || props.accessibilityLabel !== '聊天批注') continue;
    const canUsePublic = typeof instance?.setNativeProps === 'function';
    const node = fiber.stateNode?.node;
    const uiManager = !canUsePublic ? fabricUiManager() : undefined;
    const canUseFabric = !canUsePublic && node != null && !!fiber.stateNode?.canonical?.viewConfig?.validAttributes?.style && !!uiManager;
    if (!canUsePublic && !canUseFabric) continue;
    const display = (style: any): string | undefined => {
      if (Array.isArray(style)) { for (let i = style.length - 1; i >= 0; i--) { const value = display(style[i]); if (value !== undefined) return value; } }
      else if (style && typeof style === 'object' && typeof style.display === 'string') return style.display;
    };
    const original = display(props.style) ?? 'flex';
    const applyDisplay = (value: string) => {
      if (canUsePublic) instance.setNativeProps({ style: { display: value } });
      else uiManager.setNativeProps(node, { style: { display: value } });
    };
    const restore = () => { try { applyDisplay(original); } catch { /* View may have unmounted. */ } };
    try { applyDisplay(visible ? original : 'none'); }
    catch { return; }
    return restore;
  }
}

export function nativeScope(f: NativeFiber): Partial<Scope> {
  const scope: Partial<Scope> = {};
  for (let current: NativeFiber | undefined = f, depth = 0; current && depth < 240; current = current.return, depth++) {
    const p = current.memoizedProps;
    if (!p) continue;
    if (!scope.serverId) {
      if (typeof p.serverId === 'string') scope.serverId = p.serverId;
      else if (typeof p.host?.id === 'string') scope.serverId = p.host.id;
    }
    if (!scope.agentId) {
      if (typeof p.agentId === 'string') scope.agentId = p.agentId;
      else if (typeof p.agent?.id === 'string') scope.agentId = p.agent.id;
    }
    if (!scope.workspaceId) {
      if (typeof p.workspaceId === 'string') scope.workspaceId = p.workspaceId;
      else if (typeof p.context?.workspaceId === 'string') scope.workspaceId = p.context.workspaceId;
      else if (typeof p.agent?.workspaceId === 'string') scope.workspaceId = p.agent.workspaceId;
    }
  }
  return scope;
}

function currentRoot(instance: any): NativeFiber | undefined {
  let root = probeFiber(instance); if (!root) return;
  while (root.return) root = root.return;
  return root.stateNode?.current ?? root;
}

export function findNativeHost(instance: any, expected: Pick<Scope, 'serverId' | 'agentId'> & Partial<Scope>): Host | undefined {
  const root = currentRoot(instance); if (!root) return;
  const found: Host[] = [];
  for (const f of walkNative(root)) {
    const p = f.memoizedProps;
    if (typeof p?.onSubmit !== 'function' || typeof p.onChangeText !== 'function' || typeof p.value !== 'string' || typeof p.client?.sendAgentMessage !== 'function') continue;
    const scope = nativeScope(f);
    if (scope.serverId !== expected.serverId || scope.agentId !== expected.agentId || !scope.workspaceId || expected.workspaceId && scope.workspaceId !== expected.workspaceId) continue;
    const previous = found.findIndex(h => {
      for (let parent = f.return; parent; parent = parent.return) if (parent === h.node) return h.props.onSubmit === p.onSubmit;
      return false;
    });
    if (previous >= 0) found.splice(previous, 1);
    found.push({ scope: scope as Scope, props: p, client: p.client, node: f });
  }
  // Two copies of one composer are ambiguous; never guess which pane to send into.
  return found.length === 1 ? found[0] : undefined;
}

export function nativeDraft(host: Host): string {
  const ref = (host.node as any).ref?.current;
  return typeof ref?.getText === 'function' ? ref.getText() : host.props.value;
}

/** Drive the host's existing empty/nonempty presentation state; never insert dummy text. */
export function setNativeAnnotationPresence(host: Host, hasAnnotations: boolean): boolean {
  const desired = hasAnnotations || !!nativeDraft(host).trim();
  for (let hook = (host.node as NativeFiber).memoizedState; hook; hook = hook.next) {
    const presence = hook.next?.memoizedState;
    const root = hook.next?.next?.memoizedState?.current;
    const rootProps = probeFiber(root)?.memoizedProps;
    if (typeof hook.memoizedState !== 'boolean' || typeof hook.queue?.dispatch !== 'function' || typeof presence?.current !== 'boolean' || rootProps?.testID !== 'message-input-root') continue;
    if (presence.current !== desired) { presence.current = desired; hook.queue.dispatch(desired); }
    return true;
  }
  return false;
}

function unwrapContextMenuHandler(handler: any): ((event: any) => void) | undefined {
  let current = handler;
  const seen = new Set<Function>();
  while (typeof current === 'function' && !seen.has(current)) {
    seen.add(current);
    const unwrap = ownedHandlers.get(current);
    if (!unwrap) return current;
    current = unwrap();
  }
  return typeof current === 'function' ? current : undefined;
}

export function createSelectionHostPatch(
  fiber: NativeFiber,
  select: (anchor: Omit<Anchor, 'messageId' | 'rowId'>) => void,
): SelectionHostPatch | undefined {
  const initialHost = selectionMenuHost(fiber);
  if (!initialHost) return;
  const key = initialHost.key;
  let currentFiber = fiber;
  let latestSelect = select;
  let baseProps: Record<string, any> = {};
  let baseItems: any[] = [];
  let baseHandler: ((event: any) => void) | undefined;
  let patchedCanonical: Record<string, any> | undefined;
  let lastFiberProps: Record<string, any> | undefined;
  let lastMarkdown: unknown;

  const press = (event: any) => {
    const e = event?.nativeEvent ?? event;
    if (typeof e?.itemText === 'string' && e.itemText !== '批注') {
      baseHandler?.(event);
      return;
    }
    const start = e?.selection?.start ?? e?.selectionStart;
    const end = e?.selection?.end ?? e?.selectionEnd;
    const quote = e?.text ?? e?.selectedText;
    // These are rendered-text offsets, not Markdown-source offsets. The native
    // selection event is authoritative, including rich formatting and duplicate text.
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || typeof quote !== 'string' || !quote.trim() || quote.length !== end - start) return;
    latestSelect({ start, end, quote, prefix: '', suffix: '' });
  };

  const item = { text: '批注', icon: 'text.bubble', visible: true, onPress: press };
  ownedMenuItems.add(item);

  const handler = (event: any) => {
    const e = event?.nativeEvent ?? event;
    if (e?.itemText === '批注' || !e?.itemText) press(event);
    else baseHandler?.(event);
  };
  ownedHandlers.set(handler, () => baseHandler);

  function applyOn(targetFiber: NativeFiber, sourceProps: Record<string, any>): boolean {
    const rawItems = sourceProps.contextMenuItems ?? [];
    if (!Array.isArray(rawItems)) return false;
    const cleanItems = rawItems.filter((entry: any) => !entry || typeof entry !== 'object' || !ownedMenuItems.has(entry));
    if (cleanItems.some((entry: any) => entry?.text === '批注')) return false;

    const cleanHandler = unwrapContextMenuHandler(sourceProps.onContextMenuItemPress);
    const canonical = targetFiber.stateNode?.canonical;
    const previousCanonical = canonical?.currentProps;
    const nextItems = [...cleanItems, item];
    const nextProps = { ...sourceProps, contextMenuItems: nextItems, onContextMenuItemPress: handler };

    baseProps = sourceProps;
    baseItems = cleanItems;
    baseHandler = cleanHandler;
    patchedCanonical = canonical ? nextProps : undefined;
    lastFiberProps = targetFiber.memoizedProps;
    lastMarkdown = targetFiber.memoizedProps?.markdown;

    // Never mutate targetFiber.memoizedProps: Fabric diffs React props against
    // memoizedProps, so mutating it causes React to wipe contextMenuItems on update.
    if (canonical) canonical.currentProps = nextProps;
    try {
      if (!applyNativePropsToHost(targetFiber, { contextMenuItems: nextItems, onContextMenuItemPress: handler })) {
        if (canonical) canonical.currentProps = previousCanonical;
        patchedCanonical = undefined;
        return false;
      }
      return true;
    } catch {
      if (canonical) canonical.currentProps = previousCanonical;
      patchedCanonical = undefined;
      return false;
    }
  }

  const initialSource = initialHost.canonical?.currentProps ?? fiber.memoizedProps;
  if (!initialSource || !applyOn(fiber, initialSource)) return;

  return {
    key,
    sync(nextFiber, nextSelect) {
      latestSelect = nextSelect;
      currentFiber = nextFiber;
      const liveCanonical = nextFiber.stateNode?.canonical;
      const propsChanged = liveCanonical
        ? liveCanonical.currentProps !== patchedCanonical
        : nextFiber.memoizedProps !== lastFiberProps;
      const markdownChanged = typeof nextFiber.memoizedProps?.markdown === 'string'
        && nextFiber.memoizedProps.markdown !== lastMarkdown;
      if (!propsChanged && !markdownChanged) return true;
      const freshSource = (liveCanonical && liveCanonical.currentProps !== patchedCanonical
        ? liveCanonical.currentProps
        : undefined) ?? nextFiber.memoizedProps;
      if (!freshSource) return false;
      return applyOn(nextFiber, freshSource);
    },
    cleanup() {
      const liveCanonical = currentFiber.stateNode?.canonical;
      const stillOwned = liveCanonical ? liveCanonical.currentProps === patchedCanonical : true;
      if (liveCanonical && liveCanonical.currentProps === patchedCanonical) {
        liveCanonical.currentProps = baseProps;
      }
      if (stillOwned) {
        try {
          applyNativePropsToHost(currentFiber, {
            contextMenuItems: baseItems,
            onContextMenuItemPress: baseHandler,
          });
        } catch { /* View may already be unmounted. */ }
      }
    },
  };
}

/** Attach to the compiled Markdown host and every selectable segment it owns. */
export function patchSelectionMenu(fiber: NativeFiber, select: (anchor: Omit<Anchor, 'messageId' | 'rowId'>) => void): (() => void) | undefined {
  const seen = new Set<object>(), cleanups: (() => void)[] = [];
  for (const candidate of walkNative(fiber)) {
    const host = selectionMenuHost(candidate);
    if (!host || seen.has(host.key)) continue;
    seen.add(host.key);
    const patch = createSelectionHostPatch(candidate, select);
    if (patch) cleanups.push(patch.cleanup);
  }
  return cleanups.length ? () => cleanups.forEach(cleanup => cleanup()) : undefined;
}

/** Pressability.configure is refreshed by React; keep the wrapper across those refreshes. */
export function patchNativeSend(pressability: any, intercept: () => boolean): () => void {
  const configure = pressability.configure;
  let latestConfig: any, originalPress: any, wrapper: any, disposed = false;
  function bind() {
    const config = pressability._config;
    if (!config || config.onPress === wrapper || typeof config.onPress !== 'function') return;
    latestConfig = config; originalPress = config.onPress;
    const original = originalPress;
    wrapper = function(this: any, ...args: any[]) { if (!intercept()) return original.apply(this, args); };
    config.onPress = wrapper;
  }
  const wrappedConfigure = function(this: any, ...args: any[]) { const result = configure.apply(this, args); if (!disposed) bind(); return result; };
  pressability.configure = wrappedConfigure; bind();
  return () => {
    disposed = true;
    if (pressability.configure === wrappedConfigure) pressability.configure = configure;
    if (latestConfig?.onPress === wrapper) latestConfig.onPress = originalPress;
  };
}

export function nativeSendInstances(host: Host, known = new Set<any>()): any[] {
  const result = new Set<any>();
  for (const f of walkNative(host.node as NativeFiber)) {
    const p = f.memoizedProps;
    if (p?.kind !== 'send' || typeof p.onDefaultSendAction !== 'function' || p.isSubmitLoading) continue;
    const wrapped = new Set<any>(), exact = new Set<any>();
    for (const inner of walkNative(f)) for (let hook = inner.memoizedState; hook; hook = hook.next) {
      const value = hook.memoizedState?.current;
      if (typeof value?.configure !== 'function' || typeof value._config?.onPress !== 'function') continue;
      wrapped.add(value);
      if (value._config.onPress === p.onDefaultSendAction || known.has(value)) exact.add(value);
    }
    // TooltipTrigger wraps the actual onPress. A unique Pressability under the
    // active send action is still unambiguous; voice/loading actions are excluded above.
    if (exact.size) exact.forEach(value => result.add(value));
    else if (wrapped.size === 1) wrapped.forEach(value => result.add(value));
  }
  return [...result];
}

function resolveCurrentBranchFiber(instance: any, root: NativeFiber): NativeFiber | undefined {
  const direct = probeFiber(instance);
  for (const candidate of [direct, direct?.alternate]) {
    if (!candidate) continue;
    let cursor: NativeFiber | undefined = candidate;
    let hidden = false;
    while (cursor) {
      if (isHiddenOffscreen(cursor)) { hidden = true; break; }
      if (cursor === root) return candidate;
      cursor = cursor.return;
    }
    if (hidden) return undefined;
  }
  return walkNative(root).find(f => publicInstance(f) === instance);
}

export function messageNativeFibers(instance: any): NativeFiber[] {
  warmPublicInstances(instance);
  const root = currentRoot(instance); if (!root) return [];
  // Locate the current branch of our own View, so menus never attach to another message.
  const own = resolveCurrentBranchFiber(instance, root);
  if (!own) return [];
  const seen = new Set<object>(), result: NativeFiber[] = [];
  for (const fiber of walkNative(own)) {
    const host = selectionMenuHost(fiber);
    if (!host || seen.has(host.key)) continue;
    seen.add(host.key);
    result.push(fiber);
  }
  return result;
}

export function originalNativeMessages(instance: any, expected: Scope): { fiber: NativeFiber; messageId: string }[] {
  const root = currentRoot(instance); if (!root) return [];
  const result: { fiber: NativeFiber; messageId: string }[] = [];
  const seen = new Set<object>();
  for (const fiber of walkNative(root)) {
    const host = selectionMenuHost(fiber);
    const key = host?.key;
    if (!key || seen.has(key)) continue;
    const scope = nativeScope(fiber);
    if (scope.serverId !== expected.serverId || scope.agentId !== expected.agentId || scope.workspaceId !== expected.workspaceId) continue;
    let assistant = false, messageId: string | undefined;
    for (let parent: NativeFiber | undefined = fiber, depth = 0; parent && depth < 160; parent = parent.return, depth++) {
      const p = parent.memoizedProps;
      if (typeof p?.occurrenceKey === 'string' && typeof p.message === 'string' && typeof p.phase === 'string') assistant = true;
      // ChatFindExpansion carries Paseo's actual row identity, also for older
      // messages whose provider never assigned a messageId.
      if (!messageId && typeof p?.messageId === 'string') messageId = p.messageId;
    }
    if (assistant && messageId) {
      seen.add(key);
      result.push({ fiber, messageId });
    }
  }
  return result;
}
