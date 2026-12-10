/// <reference lib="dom" />
import { Platform } from 'react-native';
import { copyText } from '@getpaseo/plugin/client/ui';
import type { Anchor, Annotation, Scope } from '../shared/model.ts';
import { isQuotaExceeded, QUOTA_MESSAGE, type Persistence } from '../shared/store.ts';
import type { PluginRuntime } from './runtime.ts';

/**
 * Web-only selection surface. All DOM access lives in this platform-guarded
 * file; it is event-driven (context menu, scroll, resize, mutation, storage)
 * with no polling. Sending is never intercepted: drafts ride the official
 * composer attachment maintained by the shared sync.
 */
const STORAGE = 'paseo.chat-annotations.v2';
/** Same-window storage notification: native `storage` events only cross windows. */
const STORAGE_EVENT = 'paseo:chat-annotations-storage';
const OWN = '[data-ca-owned]';
/** Mirrors Paseo 0.20.3's own rendered-text extraction: hidden KaTeX MathML and
 * aria-hidden presentation never enter quotes; single-line KaTeX spans are
 * tolerated by clamping selection endpoints to the nearest visible text. */
const EXCLUDED = `button,[role="button"],script,style,[aria-hidden="true"],.katex-mathml,annotation,annotation-xml,[data-paseo-markdown-ignore="true"],${OWN}`;

export function createWebPersistence(instanceId: string): Persistence {
  return {
    read: () => localStorage.getItem(STORAGE),
    write: value => {
      // The editor shows the rejection message as-is: translate the browser's
      // raw quota error, keep every other failure untouched.
      try { localStorage.setItem(STORAGE, value); }
      catch (error) { if (isQuotaExceeded(error)) throw new Error(QUOTA_MESSAGE); throw error; }
      // Tell the other host instances in this same window (native `storage`
      // events never fire here); each ignores its own echo by owner id.
      window.dispatchEvent(new CustomEvent(STORAGE_EVENT, { detail: { owner: instanceId } }));
    },
  };
}

/**
 * Tags the agent pane that contains both the chat scroll area and this pill's
 * composer, so a selection in a message row can be attributed to the exact
 * host/workspace/agent without reading any host internals. The scope itself
 * comes from public pill props, never from the DOM.
 */
export function tagComposerPane(node: unknown, scope: Scope, ownerId: string): void {
  if (Platform.OS !== 'web' || typeof document === 'undefined' || !(node instanceof Element)) return;
  for (let el: Element | null = node; el; el = el.parentElement) {
    const chats = el.querySelectorAll('[data-testid="agent-chat-scroll"]');
    if (chats.length === 1) {
      (el as HTMLElement).dataset.caScope = JSON.stringify(scope);
      (el as HTMLElement).dataset.caOwner = ownerId;
      return;
    }
    if (chats.length > 1) return;
  }
}

function textNodes(root: Element): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode(node) {
    return node.parentElement?.closest(EXCLUDED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
  } });
  const result: Text[] = [];
  for (let n; (n = walker.nextNode());) result.push(n as Text);
  return result;
}
function textOf(root: Element): string { return textNodes(root).map(n => n.data).join(''); }

/**
 * Relaxed offset mapping: an endpoint inside excluded content (e.g. a KaTeX
 * span) clamps to the gap between the surrounding visible text instead of
 * failing the whole selection.
 */
function pointOffset(root: Element, node: Node, offset: number): number | undefined {
  let total = 0;
  for (const current of textNodes(root)) {
    const range = document.createRange(); range.selectNodeContents(current);
    let cmp: number;
    try { cmp = range.comparePoint(node, offset); } catch { return undefined; }
    if (cmp < 0) return total;
    if (cmp === 0) {
      const prefix = document.createRange(); prefix.setStart(current, 0);
      try { prefix.setEnd(node, offset); } catch { return undefined; }
      return total + prefix.toString().length;
    }
    total += current.length;
  }
  return total;
}
function rangeAt(root: Element, start: number, end: number): Range | undefined {
  const range = document.createRange(); let offset = 0, started = false;
  for (const node of textNodes(root)) {
    const next = offset + node.length;
    if (!started && start >= offset && start < next) { range.setStart(node, start - offset); started = true; }
    if (started && end > offset && end <= next) { range.setEnd(node, end - offset); return range; }
    offset = next;
  }
}
function anchoredRange(root: Element, a: Anchor): Range | undefined {
  const text = textOf(root);
  const matches = (start: number) => text.slice(start, start + a.quote.length) === a.quote &&
    text.slice(Math.max(0, start - a.prefix.length), start) === a.prefix && text.slice(start + a.quote.length, start + a.quote.length + a.suffix.length) === a.suffix;
  if (matches(a.start)) return rangeAt(root, a.start, a.start + a.quote.length);
  const found: number[] = [];
  for (let i = text.indexOf(a.quote); i >= 0; i = text.indexOf(a.quote, i + 1)) if (matches(i)) found.push(i);
  if (found.length === 1) return rangeAt(root, found[0], found[0] + a.quote.length);
}
/** Scope plus owning instance id read from the pane tag; untagged panes have no owner. */
function taggedScope(el: Element): { scope: Scope; owner: string } | undefined {
  const tagged = el.closest<HTMLElement>('[data-ca-scope]');
  if (!tagged?.dataset.caScope) return undefined;
  try {
    const scope = JSON.parse(tagged.dataset.caScope) as Scope;
    if (scope?.serverId && scope?.agentId && scope?.workspaceId) return { scope, owner: tagged.dataset.caOwner ?? '' };
  } catch { /* malformed tag; treat as unattributed */ }
  return undefined;
}

type SelectionAnchor = { anchor: Anchor; scope: Scope; owner: string; rect: DOMRect };
function selection(): SelectionAnchor | undefined {
  const selected = getSelection(); if (!selected || selected.isCollapsed || selected.rangeCount !== 1) return;
  const r = selected.getRangeAt(0), startEl = r.startContainer.parentElement, endEl = r.endContainer.parentElement;
  if (!startEl || !endEl || startEl.closest(OWN)) return;
  const message = startEl.closest<HTMLElement>('[data-message-id]');
  if (!message || message !== endEl.closest('[data-message-id]')) return;
  const tagged = taggedScope(message); if (!tagged) return;
  const start = pointOffset(message, r.startContainer, r.startOffset), end = pointOffset(message, r.endContainer, r.endOffset);
  if (start === undefined || end === undefined || end <= start) return;
  const all = textOf(message), quote = all.slice(start, end); if (!quote.trim()) return;
  return { scope: tagged.scope, owner: tagged.owner, rect: r.getBoundingClientRect(), anchor: { messageId: message.dataset.messageId!,
    rowId: message.closest<HTMLElement>('[data-history-row-id]')?.dataset.historyRowId ?? '', start, end, quote,
    prefix: all.slice(Math.max(0, start - 32), start), suffix: all.slice(end, end + 32) } };
}

/** Desktop/browser selection annotations; native clients receive a no-op. */
export function startWebAnnotations(runtime: PluginRuntime): () => void {
  if (Platform.OS !== 'web' || typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  let disposed = false;

  const layer = document.createElement('div'); layer.dataset.caOwned = ''; layer.className = 'ca-layer';
  const marks = document.createElement('div'); layer.append(marks);
  const style = document.createElement('style'); style.dataset.caOwned = '';
  style.textContent = `
  .ca-layer{--ca-bg:var(--colors-popover,#fff);--ca-fg:var(--colors-foreground,#252529);--ca-muted:var(--colors-foreground-muted,#71717a);--ca-line:var(--colors-border,#8884);--ca-accent:var(--colors-accent,#7562ef);font:13px/1.5 system-ui,sans-serif;color:var(--ca-fg);position:fixed;inset:0;z-index:10000;pointer-events:none}
  .ca-layer button,.ca-layer textarea{font:inherit}
  .ca-layer button{cursor:pointer;border:0;color:inherit}
  .ca-highlight{position:fixed;background:color-mix(in srgb,var(--ca-accent) 20%,transparent);border-bottom:2px solid color-mix(in srgb,var(--ca-accent) 65%,transparent);pointer-events:none;border-radius:2px}
  .ca-marker{position:fixed;pointer-events:auto;display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:24px;height:24px;border-radius:6px;background:var(--ca-bg);box-shadow:0 1px 5px #0003;padding:3px;color:var(--ca-accent)!important}
  .ca-popup{position:fixed;box-sizing:border-box;pointer-events:auto;background:var(--ca-bg);color:var(--ca-fg);border:1px solid var(--ca-line);border-radius:12px;box-shadow:0 12px 40px #0003;padding:14px;width:min(350px,calc(100vw - 24px))}
  .ca-popup textarea{box-sizing:border-box;width:100%;min-height:86px;max-height:220px;resize:vertical;background:transparent;color:inherit;border:1px solid var(--ca-line);border-radius:8px;padding:9px;margin:10px 0;outline-color:var(--ca-accent)}
  .ca-quote{font-size:12px;color:var(--ca-muted);border-left:2px solid var(--ca-accent);padding-left:9px;margin:9px 0;max-height:70px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
  .ca-actions{display:flex;gap:8px;align-items:center;justify-content:flex-end}
  .ca-actions button,.ca-menu button{padding:6px 10px;border-radius:7px;background:transparent}
  .ca-actions .ca-primary{background:var(--ca-accent)!important;color:white!important;border-radius:8px;padding:7px 13px}
  .ca-menu{padding:5px;width:150px}.ca-menu button{width:100%;text-align:left}.ca-menu button:hover{background:#8882}
  .ca-error{color:#d26655;font-size:12px;margin-top:6px;white-space:pre-wrap}
  .ca-toast{position:fixed;pointer-events:auto;bottom:20px;left:50%;transform:translateX(-50%);padding:10px 16px;border-radius:9px;background:var(--ca-bg);color:var(--ca-fg);border:1px solid var(--ca-line);box-shadow:0 4px 20px #0002;max-width:min(600px,90vw)}
  .ca-marker:focus-visible{outline:2px solid var(--ca-accent);outline-offset:2px}
  `;
  document.head.append(style); document.body.append(layer);
  let popup: HTMLElement | undefined, toast: HTMLElement | undefined, toastTimer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0, marksSignature = '';

  function owned(tag: string, className: string): HTMLElement {
    const el = document.createElement(tag); el.className = className; el.dataset.caOwned = ''; return el;
  }
  function button(label: string, action: () => void, className = ''): HTMLButtonElement {
    const el = document.createElement('button'); el.type = 'button'; el.className = className; el.textContent = label;
    el.addEventListener('click', () => { try { action(); } catch (e) { notify(e); } }); return el;
  }
  function annotationIcon(): SVGSVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(key, value);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z M8 7h8 M8 11h6');
    svg.append(path); return svg;
  }
  function notify(error: unknown): void {
    if (disposed) return;
    toast?.remove(); if (toastTimer) clearTimeout(toastTimer);
    toast = owned('div', 'ca-toast'); toast.setAttribute('role', 'status'); toast.textContent = error instanceof Error ? error.message : String(error);
    layer.append(toast); toastTimer = setTimeout(() => toast?.remove(), 6500);
  }
  function push(scope: Scope): void {
    const session = runtime.registry.get(scope);
    const composer = runtime.client.composers({ agentId: scope.agentId })[0];
    if (composer) runtime.sync.push(composer, session.store, scope);
  }
  function closePopup(): void { popup?.remove(); popup = undefined; }
  function place(el: HTMLElement, rect: { left: number; bottom: number }): void {
    el.style.left = `${Math.max(12, Math.min(rect.left, innerWidth - el.offsetWidth - 12))}px`;
    el.style.top = `${Math.max(12, Math.min(rect.bottom + 8, innerHeight - el.offsetHeight - 12))}px`;
  }
  function editor(scope: Scope, anchor: Anchor, rect: { left: number; bottom: number }, note?: Annotation): void {
    closePopup(); const box = popup = owned('div', 'ca-popup'); box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', '聊天批注');
    const title = document.createElement('strong'); title.textContent = '批注';
    const quote = document.createElement('div'); quote.className = 'ca-quote'; quote.textContent = anchor.quote;
    const input = document.createElement('textarea'); input.setAttribute('aria-label', '批注问题'); input.placeholder = '针对这段内容，你想问什么？'; input.value = note?.question ?? '';
    const actions = document.createElement('div'); actions.className = 'ca-actions';
    const error = document.createElement('div'); error.className = 'ca-error'; error.setAttribute('role', 'alert');
    const save = () => {
      const session = runtime.registry.get(scope);
      const work = note ? session.update(note.id, note.revision, input.value) : session.add(anchor, input.value);
      void work.then(() => { push(scope); closePopup(); getSelection()?.removeAllRanges(); refresh(); }, e => { error.textContent = e instanceof Error ? e.message : String(e); });
    };
    if (note) actions.append(button('删除', () => {
      const session = runtime.registry.get(scope);
      void session.remove(note.id, note.revision).then(() => { push(scope); closePopup(); refresh(); }, e => { error.textContent = e instanceof Error ? e.message : String(e); });
    }));
    actions.append(button('取消', closePopup), button('保存批注', save, 'ca-primary'));
    box.append(title, quote, input, actions, error); layer.append(box); place(box, rect); input.focus();
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); save(); } });
  }
  function contextMenu(e: MouseEvent): void {
    if ((e.target as Element)?.closest(OWN)) return;
    const current = selection();
    // Only own selections: another host's pane (or an untagged one) must reach
    // its own instance / the host menu untouched — never intercept globally.
    if (!current || current.owner !== runtime.instanceId) return;
    e.preventDefault(); e.stopImmediatePropagation(); closePopup();
    const menu = popup = owned('div', 'ca-popup ca-menu'); menu.setAttribute('role', 'menu');
    const item = button('批注', () => editor(current.scope, current.anchor, current.rect)); item.setAttribute('role', 'menuitem');
    const copy = button('复制', () => { void copyText(current.anchor.quote).then(closePopup, notify); }); copy.setAttribute('role', 'menuitem');
    menu.append(copy, item); layer.append(menu); place(menu, { left: e.clientX, bottom: e.clientY }); item.focus();
  }
  function visibleRects(message: HTMLElement, range: Range): { left: number; top: number; right: number; bottom: number }[] {
    let left = 0, top = 0, right = innerWidth, bottom = innerHeight;
    for (let el: HTMLElement | null = message; el; el = el.parentElement) {
      const css = getComputedStyle(el), rect = el.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(css.overflowY)) { top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom); }
      if (/(auto|scroll|hidden|clip)/.test(css.overflowX)) { left = Math.max(left, rect.left); right = Math.min(right, rect.right); }
    }
    return Array.from(range.getClientRects()).map(r => ({ left: Math.max(left, r.left), top: Math.max(top, r.top), right: Math.min(right, r.right), bottom: Math.min(bottom, r.bottom) })).filter(r => r.right > r.left && r.bottom > r.top);
  }
  type MarkPlan = { note: Annotation; message: HTMLElement; range: Range; rects: ReturnType<typeof visibleRects> };
  /** Anchors of the last pass, reused while their message keeps the same text. */
  let plans: MarkPlan[] = [];
  /**
   * Messages mutated since the last pass. Their text may have changed, so only
   * they are re-anchored (two full text walks each); every other draft keeps its
   * Range. `null` forces a complete pass (drafts or storage changed). Rectangle
   * positions are always measured again, so a message moved by surrounding
   * changes still gets correct highlights without the text walk.
   */
  let touched: Set<HTMLElement> | null = null;
  function touch(mutations: MutationRecord[]): void {
    if (!touched) return;
    for (const m of mutations) {
      // A re-inserted element keeps its identity but was unobservable while detached.
      for (const node of [...Array.from(m.addedNodes), ...Array.from(m.removedNodes)]) {
        if (node instanceof Element) {
          if (node.matches('[data-message-id]')) touched.add(node as HTMLElement);
          for (const el of Array.from(node.querySelectorAll<HTMLElement>('[data-message-id]'))) touched.add(el);
        }
      }
      const target = m.target instanceof Element ? m.target : m.target.parentElement;
      const message = target?.closest<HTMLElement>('[data-message-id]');
      if (message) touched.add(message);
    }
  }
  function renderMarks(): void {
    const affected = touched ?? undefined; touched = new Set();
    const previous = new Map(plans.map(plan => [plan.note.id, plan]));
    const next: MarkPlan[] = [];
    // Only panes owned by this instance: never draw into (or clear) another
    // host's selection surface.
    for (const pane of Array.from(document.querySelectorAll<HTMLElement>('[data-ca-scope]'))) {
      if (pane.dataset.caOwner !== runtime.instanceId) continue;
      const tagged = taggedScope(pane); if (!tagged) continue;
      const scope = tagged.scope, notes = runtime.registry.get(scope).store.drafts(scope);
      if (!notes.length) continue;
      const messages = pane.querySelectorAll<HTMLElement>('[data-message-id]');
      for (const note of notes) {
        const candidates = Array.from(messages).filter(el => el.dataset.messageId === note.anchor.messageId &&
          (!note.anchor.rowId || el.closest<HTMLElement>('[data-history-row-id]')?.dataset.historyRowId === note.anchor.rowId));
        if (candidates.length !== 1) continue;
        const message = candidates[0];
        const kept = affected && !affected.has(message) ? previous.get(note.id) : undefined;
        let plan = kept?.message === message ? kept : undefined;
        if (!plan) {
          const range = anchoredRange(message, note.anchor); if (!range) continue;
          plan = { note, message, range, rects: [] };
        }
        plan.note = note; plan.rects = visibleRects(message, plan.range);
        if (!plan.rects.length) continue;
        next.push(plan);
      }
    }
    plans = next;
    const signature = JSON.stringify(next.map(({ note, rects }) => ({ note, rects })));
    if (signature === marksSignature) return; marksSignature = signature; marks.replaceChildren();
    const placed: { x: number; y: number }[] = [];
    for (const { note, rects } of next) {
      for (const r of rects) { const h = document.createElement('span'); h.className = 'ca-highlight'; Object.assign(h.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.right - r.left}px`, height: `${r.bottom - r.top}px` }); marks.append(h); }
      const last = rects.at(-1)!;
      const marker = button('', () => editor(note, note.anchor, { left: last.left, bottom: last.bottom }, note), 'ca-marker'); marker.append(annotationIcon());
      marker.dataset.caMarker = note.id; marker.setAttribute('aria-label', `打开批注：${note.question}`); marker.title = note.question;
      let x = Math.min(innerWidth - 28, last.right + 4), y = last.top;
      while (placed.some(p => Math.abs(x - p.x) < 28 && Math.abs(y - p.y) < 26)) {
        if (x + 56 < innerWidth) x += 28; else y += 26;
      }
      placed.push({ x, y }); marker.style.left = `${x}px`; marker.style.top = `${y}px`; marks.append(marker);
    }
  }
  function refresh(): void { if (!disposed) renderMarks(); }
  function schedule(): void { if (!frame && !disposed) frame = requestAnimationFrame(() => { frame = 0; refresh(); }); }
  /** Drafts or shared storage changed: rebuild every anchor on the next frame. */
  function rescheduleAll(): void { if (!disposed) { touched = null; schedule(); } }
  function outside(e: PointerEvent): void { if (popup && e.target instanceof Node && !popup.contains(e.target)) closePopup(); }
  function escape(e: KeyboardEvent): void { if (e.key === 'Escape' && popup) { e.stopPropagation(); closePopup(); } }
  function externalStorageChange(): void {
    runtime.registry.reloadWebStorage(); closePopup();
    if (!disposed) { touched = null; refresh(); }
  }
  function storage(e: StorageEvent): void {
    if (e.key !== STORAGE) return;
    externalStorageChange();
  }
  function sameWindowStorage(e: Event): void {
    // Another instance in this same window wrote storage; ignore our own echo.
    if ((e as CustomEvent<{ owner?: string }>).detail?.owner === runtime.instanceId) return;
    externalStorageChange();
  }
  const observer = new MutationObserver(mutations => {
    if (mutations.every(m => m.target instanceof Element && m.target.closest(OWN))) return;
    touch(mutations);
    schedule();
  });
  // characterData: a text node rewritten in place (instead of nodes being added or removed)
  // changes the text of its message. `touch` attributes such a mutation to the message of the
  // text node's parent, so only that message is anchored again.
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-ca-scope', 'data-ca-owner'] });
  const unsubscribe = runtime.registry.subscribe(rescheduleAll);
  document.addEventListener('contextmenu', contextMenu, true);
  document.addEventListener('keydown', escape, true);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule); window.addEventListener('storage', storage);
  window.addEventListener(STORAGE_EVENT, sameWindowStorage);
  refresh();
  return () => {
    if (disposed) return; disposed = true;
    observer.disconnect(); unsubscribe();
    if (toastTimer) clearTimeout(toastTimer); cancelAnimationFrame(frame);
    document.removeEventListener('contextmenu', contextMenu, true);
    document.removeEventListener('keydown', escape, true);
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', schedule); window.removeEventListener('storage', storage);
    window.removeEventListener(STORAGE_EVENT, sameWindowStorage);
    // Only untag this instance's panes; other hosts keep their own tags.
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-ca-scope]'))) {
      if (el.dataset.caOwner !== runtime.instanceId) continue;
      delete el.dataset.caScope; delete el.dataset.caOwner;
    }
    layer.remove(); style.remove();
  };
}
