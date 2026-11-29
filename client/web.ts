/// <reference lib="dom" />
import { AnnotationStore } from './store.ts';
import { inspectHost, inspectScope, isNativeSendTarget, setComposerAnnotationPresence, type Host, type NativeClient } from './host.ts';
import { scopeKey, type Annotation, type Anchor, type Scope, type Batch } from '../shared/model.ts';

const STORAGE = 'paseo.chat-annotations.v1';
const INPUT = 'textarea[data-composer-input]';
const ROOT = '[data-testid="message-input-root"]';
const OWN = '[data-ca-owned]';
type Composer = { input: HTMLTextAreaElement; root: HTMLElement; host: Host };
type SelectionAnchor = { anchor: Anchor; scope: Scope; rect: DOMRect };
type DesktopWindow = Window & { paseoDesktop?: unknown; __chatAnnotationsCleanup?: () => void };

function textNodes(element: Element): Text[] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, { acceptNode(node) {
    return node.parentElement?.closest(`button,[role="button"],${OWN},script,style,[aria-hidden="true"]`) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
  } });
  const result: Text[] = [];
  for (let n; (n = walker.nextNode());) result.push(n as Text);
  return result;
}
function textOf(element: Element): string { return textNodes(element).map(n => n.data).join(''); }
function messageElement(element: Element): HTMLElement | null {
  return element.closest<HTMLElement>('[data-message-id]');
}
function rangeAt(element: Element, start: number, end: number): Range | undefined {
  const range = document.createRange(); let offset = 0, started = false;
  for (const node of textNodes(element)) {
    const next = offset + node.length;
    if (!started && start >= offset && start < next) { range.setStart(node, start - offset); started = true; }
    if (started && end > offset && end <= next) { range.setEnd(node, end - offset); return range; }
    offset = next;
  }
}
function anchoredRange(element: Element, a: Anchor): Range | undefined {
  const text = textOf(element);
  const matches = (start: number) => text.slice(start, start + a.quote.length) === a.quote &&
    text.slice(Math.max(0, start - a.prefix.length), start) === a.prefix && text.slice(start + a.quote.length, start + a.quote.length + a.suffix.length) === a.suffix;
  if (matches(a.start)) return rangeAt(element, a.start, a.start + a.quote.length);
  const found: number[] = [];
  for (let i = text.indexOf(a.quote); i >= 0; i = text.indexOf(a.quote, i + 1)) if (matches(i)) found.push(i);
  if (found.length === 1) return rangeAt(element, found[0], found[0] + a.quote.length);
}
function pointOffset(root: Element, node: Node, offset: number): number | undefined {
  if (node.nodeType === Node.TEXT_NODE) {
    let total = 0;
    for (const current of textNodes(root)) { if (current === node) return total + offset; total += current.length; }
  } else {
    const prefix = document.createRange(); prefix.selectNodeContents(root);
    try { prefix.setEnd(node, offset); } catch { return; }
    // Count only accepted text nodes before the range end.
    let total = 0;
    for (const current of textNodes(root)) {
      if (prefix.comparePoint(current, current.length) <= 0) total += current.length;
    }
    return total;
  }
}

/** Desktop-only module. Native clients load the entry safely and receive a no-op. */
export function startAnnotations(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !(window as DesktopWindow).paseoDesktop) return () => {};
  const win = window as DesktopWindow;
  win.__chatAnnotationsCleanup?.();
  let disposed = false, store: AnnotationStore;
  try { store = new AnnotationStore({ read: () => localStorage.getItem(STORAGE), write: value => localStorage.setItem(STORAGE, value) }); }
  catch (error) { console.error('[chat-annotations]', error); return () => {}; }

  const layer = document.createElement('div'); layer.dataset.caOwned = ''; layer.className = 'ca-layer';
  const marks = document.createElement('div'); layer.append(marks);
  const style = document.createElement('style'); style.dataset.caOwned = '';
  style.textContent = `
  .ca-layer,.ca-tray{--ca-bg:var(--colors-popover,#fff);--ca-fg:var(--colors-foreground,#252529);--ca-muted:var(--colors-foreground-muted,#71717a);--ca-line:var(--colors-border,#8884);--ca-accent:var(--colors-accent,#7562ef);font:13px/1.5 system-ui,sans-serif;color:var(--ca-fg)}
  .ca-layer{position:fixed;inset:0;z-index:10000;pointer-events:none}
  .ca-layer button,.ca-layer textarea,.ca-tray button{font:inherit}
  .ca-layer button,.ca-tray button{cursor:pointer;border:0;color:inherit}
  .ca-highlight{position:fixed;background:color-mix(in srgb,var(--ca-accent) 20%,transparent);border-bottom:2px solid color-mix(in srgb,var(--ca-accent) 65%,transparent);pointer-events:none;border-radius:2px}
  .ca-marker{position:fixed;pointer-events:auto;display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:24px;height:24px;border-radius:6px;background:var(--ca-bg);box-shadow:0 1px 5px #0003;padding:3px;color:var(--ca-accent)!important}
  .ca-popup{position:fixed;box-sizing:border-box;pointer-events:auto;background:var(--ca-bg);color:var(--ca-fg);border:1px solid var(--ca-line);border-radius:12px;box-shadow:0 12px 40px #0003;padding:14px;width:min(350px,calc(100vw - 24px))}
  .ca-popup textarea{box-sizing:border-box;width:100%;min-height:86px;max-height:220px;resize:vertical;background:transparent;color:inherit;border:1px solid var(--ca-line);border-radius:8px;padding:9px;margin:10px 0;outline-color:var(--ca-accent)}
  .ca-quote{font-size:12px;color:var(--ca-muted);border-left:2px solid var(--ca-accent);padding-left:9px;margin:9px 0;max-height:70px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
  .ca-actions{display:flex;gap:8px;align-items:center;justify-content:flex-end}
  .ca-actions button,.ca-menu button,.ca-status button{padding:6px 10px;border-radius:7px;background:transparent}
  .ca-actions .ca-primary{background:var(--ca-accent)!important;color:white!important;border-radius:8px;padding:7px 13px}
  .ca-menu{padding:5px;width:150px}.ca-menu button{width:100%;text-align:left}.ca-menu button:hover,.ca-status button:hover{background:#8882}
  .ca-tray{box-sizing:border-box;display:flex;flex-direction:column;gap:6px;padding:5px 4px 7px;border-bottom:1px solid var(--ca-line);margin-bottom:8px;flex-shrink:0;width:100%;min-width:0}
  .ca-row{display:flex;align-items:center;gap:9px;min-width:0}
  .ca-count{flex-shrink:0;color:var(--ca-muted);font-size:12px;white-space:nowrap}
  .ca-items{display:flex;align-items:center;gap:6px;flex:1;min-width:0;overflow-x:auto;padding:3px}
  .ca-tray .ca-chip{display:flex;align-items:center;justify-content:center;flex-shrink:0;box-sizing:border-box;width:30px;height:30px;padding:6px;border:1px solid var(--ca-line);border-radius:8px;background:transparent;color:var(--ca-accent)}
  .ca-tray .ca-chip:hover{background:color-mix(in srgb,var(--ca-accent) 12%,transparent)}
  .ca-status{display:flex;flex-wrap:wrap;align-items:center;gap:5px;color:var(--ca-fg);font-size:12px}.ca-error{color:#d26655;font-size:12px;margin-top:6px;white-space:pre-wrap}
  .ca-toast{position:fixed;pointer-events:auto;bottom:20px;left:50%;transform:translateX(-50%);padding:10px 16px;border-radius:9px;background:var(--ca-bg);color:var(--ca-fg);border:1px solid var(--ca-line);box-shadow:0 4px 20px #0002;max-width:min(600px,90vw)}
  .ca-tray button:disabled{opacity:.5;cursor:default}.ca-marker:focus-visible,.ca-tray button:focus-visible{outline:2px solid var(--ca-accent);outline-offset:2px}
  `;
  document.head.append(style); document.body.append(layer);
  const trays = new Map<HTMLElement, { element: HTMLElement; signature: string }>();
  const clients = new Map<NativeClient, { original: NativeClient['sendAgentMessage']; wrapper: NativeClient['sendAgentMessage'] }>();
  const hosts = new Map<string, Host>();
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
  function colors(target: HTMLElement, input: HTMLElement): void {
    const fg = getComputedStyle(input).color;
    let background = 'rgb(255,255,255)';
    for (let el: HTMLElement | null = input; el; el = el.parentElement) {
      const bg = getComputedStyle(el).backgroundColor;
      if (bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') { background = bg; break; }
    }
    target.style.setProperty('--ca-bg', background); target.style.setProperty('--ca-fg', fg);
    target.style.setProperty('--ca-muted', fg.replace('rgb(', 'rgba(').replace(')', ',0.65)'));
  }
  function composers(): Composer[] {
    const result: Composer[] = [];
    for (const input of Array.from(document.querySelectorAll<HTMLTextAreaElement>(INPUT))) {
      const root = input.closest<HTMLElement>(ROOT), host = inspectHost(input);
      if (root && host && input.getClientRects().length) { result.push({ root, host, input }); hosts.set(scopeKey(host.scope), host); observe(host.client); }
    }
    return result;
  }
  function sameContext(element: Element, composer: Composer): boolean {
    const s = inspectScope(element), own = composer.host.scope;
    if (s.agentId && s.agentId !== own.agentId || s.serverId && s.serverId !== own.serverId || s.workspaceId && s.workspaceId !== own.workspaceId) return false;
    // Require an exact agent-bearing ancestor, not the active URL or a unique text match.
    return s.agentId === own.agentId && s.serverId === own.serverId;
  }
  function selection(): SelectionAnchor | undefined {
    const selected = getSelection(); if (!selected || selected.isCollapsed || selected.rangeCount !== 1) return;
    const r = selected.getRangeAt(0), startEl = r.startContainer.parentElement, endEl = r.endContainer.parentElement;
    if (!startEl || !endEl || startEl.closest(OWN) || startEl.closest(ROOT)) return;
    const message = messageElement(startEl); if (!message || message !== messageElement(endEl)) return;
    const candidates = composers().filter(c => sameContext(message, c)); if (candidates.length !== 1) return;
    const start = pointOffset(message, r.startContainer, r.startOffset), end = pointOffset(message, r.endContainer, r.endOffset);
    if (start === undefined || end === undefined || end <= start) return;
    const all = textOf(message), quote = all.slice(start, end); if (!quote.trim()) return;
    return { scope: candidates[0].host.scope, rect: r.getBoundingClientRect(), anchor: { messageId: message.dataset.messageId!,
      rowId: message.closest<HTMLElement>('[data-history-row-id]')?.dataset.historyRowId ?? '', start, end, quote,
      prefix: all.slice(Math.max(0, start - 32), start), suffix: all.slice(end, end + 32) } };
  }
  function closePopup(): void { popup?.remove(); popup = undefined; }
  function place(el: HTMLElement, rect: { left: number; bottom: number }): void {
    el.style.left = `${Math.max(12, Math.min(rect.left, innerWidth - el.offsetWidth - 12))}px`;
    el.style.top = `${Math.max(12, Math.min(rect.bottom + 8, innerHeight - el.offsetHeight - 12))}px`;
  }
  function editor(scope: Scope, anchor: Anchor, rect: { left: number; bottom: number }, note?: Annotation): void {
    closePopup(); const box = popup = owned('div', 'ca-popup'); box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', '聊天批注');
    const title = document.createElement('strong'); title.textContent = note?.state === 'sent' ? '调整批注，再次提问' : '批注';
    const quote = document.createElement('div'); quote.className = 'ca-quote'; quote.textContent = anchor.quote;
    const input = document.createElement('textarea'); input.setAttribute('aria-label', '批注问题'); input.placeholder = '针对这段内容，你想问什么？'; input.value = note?.question ?? '';
    const actions = document.createElement('div'); actions.className = 'ca-actions';
    const error = document.createElement('div'); error.className = 'ca-error'; error.setAttribute('role', 'alert');
    const save = () => {
      try {
        const current = composers().some(c => scopeKey(c.host.scope) === scopeKey(scope));
        if (!current) throw new Error('会话已切换，请返回原会话保存。');
        if (note) store.update(scope, note.id, note.revision, input.value); else store.add(scope, anchor, input.value);
        closePopup(); getSelection()?.removeAllRanges(); refresh();
      } catch (e) { error.textContent = e instanceof Error ? e.message : String(e); }
    };
    if (note) actions.append(button('删除', () => { store.remove(scope, note.id, note.revision); closePopup(); refresh(); }));
    actions.append(button('取消', closePopup), button('保存批注', save, 'ca-primary'));
    box.append(title, quote, input, actions, error); layer.append(box); place(box, rect); input.focus();
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); save(); } });
  }
  function contextMenu(e: MouseEvent): void {
    if ((e.target as Element)?.closest(OWN)) return;
    const current = selection(); if (!current) return;
    e.preventDefault(); e.stopImmediatePropagation(); closePopup();
    const menu = popup = owned('div', 'ca-popup ca-menu'); menu.setAttribute('role', 'menu');
    const item = button('批注', () => editor(current.scope, current.anchor, current.rect)); item.setAttribute('role', 'menuitem');
    const copy = button('复制', () => { void navigator.clipboard.writeText(current.anchor.quote).then(closePopup, notify); }); copy.setAttribute('role', 'menuitem');
    menu.append(copy, item); layer.append(menu); place(menu, { left: e.clientX, bottom: e.clientY }); item.focus();
  }

  function observe(client: NativeClient): void {
    if (clients.has(client)) return;
    const original = client.sendAgentMessage;
    const wrapper: NativeClient['sendAgentMessage'] = function(this: NativeClient, agentId, text, ...args) {
      const host = [...hosts.values()].find(h => { const pending = store.pending(h.scope); return h.client === client && h.scope.agentId === agentId && pending && text.includes(pending.body); });
      const batch = host && store.pending(host.scope);
      let result: Promise<any>;
      try { result = original.call(this, agentId, text, ...args); }
      catch (error) { if (batch) finish(batch, 'unknown'); throw error; }
      if (batch) void Promise.resolve(result).then(() => finish(batch, 'accepted'), () => {
        finish(batch, 'unknown');
        // The host may restore the combined prompt on failure. Restore only that exact text,
        // leaving any newly typed content and all host-owned attachments untouched.
        setTimeout(() => {
          if (disposed) return;
          for (const c of composers()) if (scopeKey(c.host.scope) === scopeKey(batch) && c.input.value === batch.body) c.host.props.onChangeText(batch.text);
        }, 0);
      });
      return result;
    };
    client.sendAgentMessage = wrapper; clients.set(client, { original, wrapper });
  }
  function finish(batch: Batch, state: Batch['state']): void {
    try { store.finish(batch.id, state); if (!disposed) refresh(); } catch (e) { notify(e); }
  }
  function submit(c: Composer, alternate = false): void {
    const host = inspectHost(c.input); if (!host || scopeKey(host.scope) !== scopeKey(c.host.scope)) throw new Error('输入框上下文已改变，请重试。');
    const p = host.props;
    if (p.disabled || p.readOnly || p.isSubmitDisabled || p.isSubmitLoading) throw new Error('输入框暂时不可发送，请稍后再试。');
    const batch = store.begin(host.scope, c.input.value); observe(host.client);
    const defaultQueue = p.defaultSendBehavior === 'queue';
    const queue = p.isAgentRunning && typeof p.onQueue === 'function' && (alternate ? !defaultQueue : defaultQueue);
    const payload = { text: batch.body, attachments: p.attachments ?? [], cwd: p.cwd, forceSend: p.isAgentRunning || undefined };
    try {
      if (queue) { p.onQueue(payload); p.onChangeText(''); finish(batch, 'queued'); }
      else p.onSubmit(payload);
    } catch (e) { finish(batch, 'unknown'); throw e; }
    refresh();
  }
  function interceptClick(e: MouseEvent): void {
    const target = e.target as Element; if (!target?.closest || target.closest(OWN)) return;
    const c = composers().find(c => c.root.contains(target));
    if (!c || !store.drafts(c.host.scope).length || !isNativeSendTarget(target)) return;
    e.preventDefault(); e.stopImmediatePropagation(); try { submit(c); } catch (e) { notify(e); }
  }
  function interceptKey(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || !(e.target instanceof HTMLTextAreaElement) || !e.target.matches(INPUT)) return;
    const c = composers().find(c => c.input === e.target);
    if (!c || !store.drafts(c.host.scope).length) return;
    // Let the host's autocomplete consume Enter before a submission is attempted.
    if (Array.from(document.querySelectorAll('[role="listbox"],[role="menu"]')).some(el => !el.closest(OWN) && el.getClientRects().length)) return;
    if (c.host.props.submitOnEnter === false) return;
    e.preventDefault(); e.stopImmediatePropagation(); try { submit(c, e.ctrlKey || e.metaKey); } catch (e) { notify(e); }
  }
  async function recover(c: Composer, batch: Batch): Promise<void> {
    const host = inspectHost(c.input);
    if (!host || scopeKey(host.scope) !== scopeKey(batch) || !host.client.fetchAgentTimeline) throw new Error('当前会话无法读取历史记录，请连接后重试。');
    let cursor: unknown;
    for (let i = 0; i < 50; i++) {
      const response = await host.client.fetchAgentTimeline(batch.agentId, { limit: 100, projection: 'projected', ...(cursor ? { direction: 'before', cursor } : { direction: 'tail' }) });
      if (response.error) throw new Error(String(response.error));
      if (response.entries?.some((entry: any) => entry.item?.type === 'user_message' && typeof entry.item.text === 'string' && entry.item.text.includes(batch.body))) { finish(batch, 'accepted'); notify('已从服务端历史记录确认收到批注。'); return; }
      if (!response.hasOlder || !response.startCursor || response.startCursor === cursor) break;
      cursor = response.startCursor;
    }
    notify('暂未在服务端历史记录中找到这次批注。已保留草稿，不会自动重复发送。');
  }
  function renderTray(c: Composer): void {
    const notes = store.drafts(c.host.scope), pending = store.pending(c.host.scope);
    let current = trays.get(c.root);
    if (!notes.length && !pending) { current?.element.remove(); trays.delete(c.root); return; }
    if (!current || !current.element.isConnected) {
      const element = owned('div', 'ca-tray'); c.root.prepend(element); current = { element, signature: '' }; trays.set(c.root, current);
    }
    const tray = current.element; colors(tray, c.input); colors(layer, c.input);
    const signature = JSON.stringify([c.host.scope, notes, pending, !!c.input.value.trim(), !!c.host.props.disabled, !!c.host.props.isSubmitLoading]);
    if (signature === current.signature) return; current.signature = signature; tray.replaceChildren();
    const row = document.createElement('div'); row.className = 'ca-row';
    const count = document.createElement('span'); count.className = 'ca-count'; count.textContent = `${notes.length} 条批注`;
    const items = document.createElement('div'); items.className = 'ca-items'; items.setAttribute('role', 'group'); items.setAttribute('aria-label', '待发送批注');
    for (const note of notes) {
      const open = button('', () => editor(note, note.anchor, open.getBoundingClientRect(), note), 'ca-chip');
      open.dataset.caCard = note.id; open.setAttribute('aria-label', `调整批注：${note.question}`); open.title = note.question; open.append(annotationIcon()); items.append(open);
    }
    row.append(count, items);
    if (notes.length) tray.append(row);
    if (pending) {
      const status = document.createElement('div'); status.className = 'ca-status'; status.setAttribute('role', 'status');
      const label = document.createElement('span'); label.textContent = pending.state === 'queued' ? '已进入队列，等待发送确认' : pending.state === 'sending' ? '正在等待发送确认' : '发送结果待核实，批注已保留';
      const check = button('核实发送结果', () => { void recover(c, pending).catch(notify); });
      const release = button('恢复待发送', () => {
        editorRelease(c, pending, status.getBoundingClientRect());
      }); status.append(label, check, release); tray.append(status);
    }
  }
  function editorRelease(c: Composer, batch: Batch, rect: DOMRect): void {
    closePopup(); const box = popup = owned('div', 'ca-popup'); box.setAttribute('role', 'dialog');
    const text = document.createElement('p'); text.textContent = '请先检查聊天记录和消息队列。只有确认本次消息未发送且不在队列中时，才恢复待发送；否则可能重复提交。';
    box.append(text, button('取消', closePopup), button('确认未发送并恢复', () => { store.finish(batch.id, 'failed'); closePopup(); refresh(); }));
    layer.append(box); place(box, rect);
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
  function renderMarks(cs: Composer[]): void {
    const plans: { note: Annotation; rects: ReturnType<typeof visibleRects> }[] = [];
    for (const c of cs) for (const note of store.list(c.host.scope)) {
      const candidates = Array.from(document.querySelectorAll<HTMLElement>('[data-message-id]')).filter(el => el.dataset.messageId === note.anchor.messageId &&
        (!note.anchor.rowId || el.closest<HTMLElement>('[data-history-row-id]')?.dataset.historyRowId === note.anchor.rowId) && sameContext(el, c));
      if (candidates.length !== 1) continue;
      const message = candidates[0], range = anchoredRange(message, note.anchor); if (!range) continue;
      const rects = visibleRects(message, range); if (!rects.length) continue;
      plans.push({ note, rects });
    }
    const signature = JSON.stringify(plans);
    if (signature === marksSignature) return; marksSignature = signature; marks.replaceChildren();
    const placed: { x: number; y: number }[] = [];
    for (const { note, rects } of plans) {
      for (const r of rects) { const h = document.createElement('span'); h.className = 'ca-highlight'; Object.assign(h.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.right - r.left}px`, height: `${r.bottom - r.top}px` }); marks.append(h); }
      const last = rects.at(-1)!;
      const marker = button('', () => editor(note, note.anchor, { left: last.left, bottom: last.bottom }, note), 'ca-marker'); marker.append(annotationIcon());
      marker.dataset.caMarker = note.id; marker.setAttribute('aria-label', `打开批注${note.state === 'sent' ? '（已发送）' : ''}：${note.question}`); marker.title = note.question;
      let x = Math.min(innerWidth - 28, last.right + 4), y = last.top;
      while (placed.some(p => Math.abs(x - p.x) < 28 && Math.abs(y - p.y) < 26)) {
        if (x + 56 < innerWidth) x += 28; else y += 26;
      }
      placed.push({ x, y }); marker.style.left = `${x}px`; marker.style.top = `${y}px`; marks.append(marker);
    }
  }
  function refresh(): void {
    if (disposed) return;
    const cs = composers();
    for (const [root, current] of trays) if (!cs.some(c => c.root === root)) { current.element.remove(); trays.delete(root); }
    for (const c of cs) {
      setComposerAnnotationPresence(c.input, c.root, store.drafts(c.host.scope).length > 0);
      const pending = store.pending(c.host.scope);
      if (pending?.state === 'sending' && Date.now() - pending.createdAt > 20000) store.finish(pending.id, 'unknown');
      renderTray(c);
    }
    renderMarks(cs);
  }
  function schedule(): void { if (!frame && !disposed) frame = requestAnimationFrame(() => { frame = 0; refresh(); }); }
  function outside(e: PointerEvent): void { if (popup && e.target instanceof Node && !popup.contains(e.target)) closePopup(); }
  function escape(e: KeyboardEvent): void { if (e.key === 'Escape' && popup) { e.stopPropagation(); closePopup(); } }
  function storage(e: StorageEvent): void {
    if (e.key !== STORAGE) return;
    try { store = new AnnotationStore({ read: () => localStorage.getItem(STORAGE), write: v => localStorage.setItem(STORAGE, v) }); closePopup(); refresh(); } catch (e) { notify(e); }
  }
  document.addEventListener('contextmenu', contextMenu, true); document.addEventListener('click', interceptClick, true);
  document.addEventListener('keydown', interceptKey, true); document.addEventListener('keydown', escape, true);
  document.addEventListener('pointerdown', outside, true); document.addEventListener('scroll', schedule, true);
  document.addEventListener('input', schedule, true); window.addEventListener('resize', schedule); window.addEventListener('storage', storage);
  const timer = setInterval(() => { try { refresh(); } catch (e) { notify(e); } }, 400);
  refresh();
  const cleanup = () => {
    if (disposed) return; disposed = true; clearInterval(timer); if (toastTimer) clearTimeout(toastTimer); cancelAnimationFrame(frame);
    for (const c of composers()) setComposerAnnotationPresence(c.input, c.root, false);
    document.removeEventListener('contextmenu', contextMenu, true); document.removeEventListener('click', interceptClick, true);
    document.removeEventListener('keydown', interceptKey, true); document.removeEventListener('keydown', escape, true);
    document.removeEventListener('pointerdown', outside, true); document.removeEventListener('scroll', schedule, true); document.removeEventListener('input', schedule, true);
    window.removeEventListener('resize', schedule); window.removeEventListener('storage', storage);
    for (const [client, { original, wrapper }] of clients) if (client.sendAgentMessage === wrapper) client.sendAgentMessage = original;
    for (const { element } of trays.values()) element.remove(); layer.remove(); style.remove();
    if (win.__chatAnnotationsCleanup === cleanup) delete win.__chatAnnotationsCleanup;
  };
  win.__chatAnnotationsCleanup = cleanup; return cleanup;
}
