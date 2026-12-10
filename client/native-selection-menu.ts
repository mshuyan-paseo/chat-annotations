/**
 * Native selection-menu injection — the ONLY file allowed to touch private
 * runtime surfaces (master decision 2026-12-10: keep the “批注” item in the
 * phone's native text-selection menu).
 *
 * Private surfaces depended on:
 * - React internal instance handles on host views (`__internalInstanceHandle`,
 *   `_internalInstanceHandle`, `_internalFiberInstanceHandleDEV`,
 *   `_reactInternals`) and internal tree fields (`return`, `child`, `sibling`,
 *   `stateNode`, `memoizedProps`, `tag`) used to locate the exact message
 *   branch and the Markdown host views inside it.
 * - RN Fabric internals: `globalThis.nativeFabricUIManager.setNativeProps`,
 *   `stateNode.node`, `stateNode.canonical` (`publicInstance`, `currentProps`,
 *   `viewConfig.validAttributes`) used to apply and track injected props.
 * - The host Markdown native view's `contextMenuItems` /
 *   `onContextMenuItemPress` props, which the public plugin SDK does not
 *   expose (official `Markdown` accepts only `children`).
 *
 * Why: there is no public API to add a custom item to the native selection
 * menu; the user chose to keep this capability. Everything else (sending,
 * draft storage, attachment sync) stays on public plugin APIs.
 *
 * Failure behavior: if the private structures are absent, shaped differently,
 * or injection throws, this module gives up without touching message rendering,
 * text selection itself, or sending. Users keep the message-level “批注” button
 * and the manual-quote fallback. The owning component is told once per plugin
 * load (`onDegraded`) so it can surface the reason in the host log, and it is
 * told whenever the native selection event cannot be mapped onto the rendered
 * text (`onInvalidSelection`) so the user gets a hint instead of silence.
 * This file contains no send interception, no hook-state mutation, and no
 * polling; re-syncs happen only when the owning component re-renders.
 */

import type { MobileDiagnostic } from '../shared/mobile-rpc.ts';

type Props = Record<string, any>;
type NativeFiber = {
  tag?: number;
  return?: NativeFiber;
  child?: NativeFiber;
  sibling?: NativeFiber;
  alternate?: NativeFiber;
  memoizedProps?: Props;
  memoizedState?: any;
  stateNode?: any;
};

export type SelectionQuote = { start: number; end: number; quote: string };
export interface SelectionMenuHooks {
  /** The native selection event could not be mapped onto the rendered text; no editor opens. */
  onInvalidSelection?(): void;
  /** The private surface is unavailable. Raised once per plugin load with the failure text only. */
  onDegraded?(report: MobileDiagnostic): void;
}
export interface SelectionMenuHandle {
  /** Re-apply after host re-renders; safe to call on every owning render. */
  resync(onSelect?: (selection: SelectionQuote) => void): void;
  cleanup(): void;
}

type Notifier = { warn(reason: unknown): void; invalidSelection(): void };
/** One warning per plugin load (per bundle copy), however many components attach. */
let warned = false;
function failureText(reason: unknown): string {
  const text = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown';
}
function createNotifier(hooks: SelectionMenuHooks): Notifier {
  return {
    warn(reason) {
      if (warned) return;
      warned = true;
      console.warn('[chat-annotations] 原生选区菜单注入不可用，已降级为消息批注按钮与手动引用：', reason);
      try { hooks.onDegraded?.({ reason: 'selection-menu-unavailable', detail: failureText(reason) }); }
      catch { /* Reporting must never break the fallback. */ }
    },
    invalidSelection() {
      try { hooks.onInvalidSelection?.(); }
      catch { /* The hint is best effort. */ }
    },
  };
}

const ownedMenuItems = new WeakSet<object>();
const ownedHandlers = new WeakMap<Function, () => ((event: any) => void) | undefined>();

function probeInternalHandle(instance: any): NativeFiber | undefined {
  return instance?.__internalInstanceHandle ?? instance?._internalInstanceHandle ?? instance?._internalFiberInstanceHandleDEV ?? instance?._reactInternals;
}
function currentRoot(instance: any): NativeFiber | undefined {
  const probe = probeInternalHandle(instance); if (!probe) return;
  let root = probe;
  while (root.return) root = root.return;
  return root.stateNode?.current ?? root;
}
function isHiddenOffscreen(node: NativeFiber): boolean {
  return node.tag === 22 && (node.memoizedState != null || node.memoizedProps?.mode === 'hidden');
}
function walkSubtree(root: NativeFiber): NativeFiber[] {
  const result: NativeFiber[] = [], stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    result.push(node);
    if (isHiddenOffscreen(node)) continue;
    for (let child = node.child; child; child = child.sibling) stack.push(child);
  }
  return result;
}
function publicInstance(node: NativeFiber): any {
  return node.stateNode?.canonical?.publicInstance ?? (typeof node.stateNode?.setNativeProps === 'function' ? node.stateNode : undefined);
}
function viewAttributes(instance: any): Record<string, any> | undefined {
  return instance?.__viewConfig?.validAttributes ?? instance?._viewConfig?.validAttributes ?? instance?.viewConfig?.validAttributes;
}
function fabricUiManager(): any {
  const manager = (globalThis as any).nativeFabricUIManager;
  return typeof manager?.setNativeProps === 'function' ? manager : undefined;
}
function applyNativePropsToHost(node: NativeFiber, props: { contextMenuItems: any[]; onContextMenuItemPress?: ((event: any) => void) | undefined }): boolean {
  const pub = publicInstance(node);
  if (typeof pub?.setNativeProps === 'function') { pub.setNativeProps(props); return true; }
  const shadow = node.stateNode?.node;
  const uiManager = fabricUiManager();
  if (shadow != null && uiManager) {
    const nativeItems = props.contextMenuItems.map((item: any) => ({ text: item.text, ...(item.icon !== undefined ? { icon: item.icon } : {}) }));
    uiManager.setNativeProps(shadow, { contextMenuItems: nativeItems, onContextMenuItemPress: typeof props.onContextMenuItemPress === 'function' ? true : null });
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
function selectionMenuHost(node: NativeFiber): { key: object; fiber: NativeFiber } | undefined {
  const canonical = node.stateNode?.canonical;
  const pub = publicInstance(node);
  const attributes = viewAttributes(pub) ?? canonical?.viewConfig?.validAttributes;
  if (!attributes?.contextMenuItems || !attributes?.onContextMenuItemPress) return;
  const hasPublicSetter = typeof pub?.setNativeProps === 'function';
  const hasFabricSetter = node.stateNode?.node != null && !!fabricUiManager();
  if (!hasPublicSetter && !hasFabricSetter) return;
  const key = canonical ?? pub;
  if (!key) return;
  return { key, fiber: node };
}
/** Locate the current branch of our own View so menus never attach to another message. */
function resolveOwnBranch(instance: any, root: NativeFiber): NativeFiber | undefined {
  const direct = probeInternalHandle(instance);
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
  return walkSubtree(root).find(node => publicInstance(node) === instance);
}
function selectionHostsInView(view: any): { key: object; fiber: NativeFiber }[] {
  warmPublicInstances(view);
  const root = currentRoot(view); if (!root) return [];
  const own = resolveOwnBranch(view, root); if (!own) return [];
  const seen = new Set<object>(), result: { key: object; fiber: NativeFiber }[] = [];
  for (const node of walkSubtree(own)) {
    const host = selectionMenuHost(node);
    if (!host || seen.has(host.key)) continue;
    seen.add(host.key);
    result.push(host);
  }
  return result;
}
function unwrapContextMenuHandler(handler: any): ((event: any) => void) | undefined {
  let current = handler;
  const seen = new Set<Function>();
  while (typeof current === 'function' && !seen.has(current)) {
    const unwrap = ownedHandlers.get(current);
    if (!unwrap) return current;
    current = unwrap();
  }
  return typeof current === 'function' ? current : undefined;
}

type HostPatch = {
  key: object;
  sync: (fiber: NativeFiber, select: (selection: SelectionQuote) => void) => boolean;
  cleanup: () => void;
};

function createSelectionHostPatch(fiber: NativeFiber, select: (selection: SelectionQuote) => void, notify: Notifier): HostPatch | undefined {
  const initialHost = selectionMenuHost(fiber);
  if (!initialHost) return;
  const key = initialHost.key;
  let currentFiber = fiber;
  let latestSelect = select;
  let baseProps: Props = {};
  let baseItems: any[] = [];
  let baseHandler: ((event: any) => void) | undefined;
  let patchedCanonical: Props | undefined;
  let lastFiberProps: Props | undefined;
  let lastMarkdown: unknown;

  const press = (event: any) => {
    const e = event?.nativeEvent ?? event;
    if (typeof e?.itemText === 'string' && e.itemText !== '批注') { baseHandler?.(event); return; }
    const start = e?.selection?.start ?? e?.selectionStart;
    const end = e?.selection?.end ?? e?.selectionEnd;
    const quote = e?.text ?? e?.selectedText;
    // Rendered-text offsets from the native selection event are authoritative;
    // an event that fails this check cannot be anchored, so tell the user
    // instead of leaving the tap without any effect.
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || typeof quote !== 'string' || !quote.trim() || quote.length !== end - start) { notify.invalidSelection(); return; }
    latestSelect({ start, end, quote });
  };
  const item = { text: '批注', icon: 'text.bubble', visible: true, onPress: press };
  ownedMenuItems.add(item);
  const handler = (event: any) => {
    const e = event?.nativeEvent ?? event;
    if (e?.itemText === '批注' || !e?.itemText) press(event);
    else baseHandler?.(event);
  };
  ownedHandlers.set(handler, () => baseHandler);

  function applyOn(targetFiber: NativeFiber, sourceProps: Props): boolean {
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
    // Never mutate memoizedProps: Fabric diffs React props against it, so
    // mutating it would make React wipe contextMenuItems on the next update.
    if (canonical) canonical.currentProps = nextProps;
    try {
      if (!applyNativePropsToHost(targetFiber, { contextMenuItems: nextItems, onContextMenuItemPress: handler })) {
        if (canonical) canonical.currentProps = previousCanonical;
        patchedCanonical = undefined;
        return false;
      }
      return true;
    } catch (error) {
      if (canonical) canonical.currentProps = previousCanonical;
      patchedCanonical = undefined;
      notify.warn(error);
      return false;
    }
  }

  const initialSource = initialHost.fiber.stateNode?.canonical?.currentProps ?? fiber.memoizedProps;
  if (!initialSource || !applyOn(fiber, initialSource)) return;

  return {
    key,
    sync(nextFiber, nextSelect) {
      latestSelect = nextSelect;
      currentFiber = nextFiber;
      const liveCanonical = nextFiber.stateNode?.canonical;
      const propsChanged = liveCanonical ? liveCanonical.currentProps !== patchedCanonical : nextFiber.memoizedProps !== lastFiberProps;
      const markdownChanged = typeof nextFiber.memoizedProps?.markdown === 'string' && nextFiber.memoizedProps.markdown !== lastMarkdown;
      if (!propsChanged && !markdownChanged) return true;
      const freshSource = (liveCanonical && liveCanonical.currentProps !== patchedCanonical ? liveCanonical.currentProps : undefined) ?? nextFiber.memoizedProps;
      if (!freshSource) return false;
      return applyOn(nextFiber, freshSource);
    },
    cleanup() {
      const liveCanonical = currentFiber.stateNode?.canonical;
      const stillOwned = liveCanonical ? liveCanonical.currentProps === patchedCanonical : true;
      if (liveCanonical && liveCanonical.currentProps === patchedCanonical) liveCanonical.currentProps = baseProps;
      if (stillOwned) {
        try { applyNativePropsToHost(currentFiber, { contextMenuItems: baseItems, onContextMenuItemPress: baseHandler }); }
        catch { /* View may already be unmounted. */ }
      }
    },
  };
}

/**
 * Attach the “批注” selection-menu item to every selectable host inside the
 * plugin-owned message view. Event-driven: the owning component calls
 * `resync` on its renders and `cleanup` on unmount. Returns undefined when the
 * private surface is unavailable (one warn per load, reported through `hooks`).
 */
export function attachSelectionMenu(view: unknown, onSelect: (selection: SelectionQuote) => void, hooks: SelectionMenuHooks = {}): SelectionMenuHandle | undefined {
  const notify = createNotifier(hooks);
  try {
    if (!view || typeof view !== 'object') { notify.warn('missing view'); return; }
    const patches = new Map<object, HostPatch>();
    let latestSelect = onSelect;
    const reconcile = () => {
      const desired = selectionHostsInView(view);
      if (!desired.length) {
        if (!patches.size) notify.warn('no selection host found');
        for (const patch of patches.values()) patch.cleanup();
        patches.clear();
        return;
      }
      const desiredKeys = new Set(desired.map(host => host.key));
      for (const [key, patch] of patches) if (!desiredKeys.has(key)) { patch.cleanup(); patches.delete(key); }
      for (const { key, fiber } of desired) {
        const existing = patches.get(key);
        if (existing) {
          if (!existing.sync(fiber, latestSelect)) {
            existing.cleanup(); patches.delete(key);
            const replacement = createSelectionHostPatch(fiber, latestSelect, notify);
            if (replacement) patches.set(key, replacement);
          }
        } else {
          const created = createSelectionHostPatch(fiber, latestSelect, notify);
          if (created) patches.set(key, created);
          else notify.warn('injection failed');
        }
      }
    };
    reconcile();
    if (!patches.size) return;
    return {
      resync(nextSelect) {
        try { if (nextSelect) latestSelect = nextSelect; reconcile(); }
        catch (error) { notify.warn(error); }
      },
      cleanup() {
        try { for (const patch of patches.values()) patch.cleanup(); }
        catch { /* Views may already be unmounted. */ }
        patches.clear();
      },
    };
  } catch (error) {
    notify.warn(error);
    return;
  }
}
