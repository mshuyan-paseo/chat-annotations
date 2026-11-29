import { AnnotationStore } from '../shared/store.ts';
import { scopeKey, type Scope, type Batch } from '../shared/model.ts';
import type { MobileRequest } from '../shared/mobile-rpc.ts';
import type { Host, NativeClient } from './host.ts';
import { nativeDraft } from './native-adapter.ts';

type StateCall = (request: MobileRequest) => Promise<{ raw: string }>;
const empty = JSON.stringify({ version: 1, notes: [], batches: [] });

export class NativeSession {
  readonly scope: Scope;
  store: AnnotationStore;
  ready = false;
  busy = false;
  error = '';
  nativeSendBound = false;
  menuViews = 0;
  private call: StateCall;
  private resolve: () => Host | undefined;
  private changed: () => void;
  private notify: (message: string) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private loading?: Promise<void>;
  private observations: Promise<unknown>[] = [];
  private wrapped = new Map<NativeClient, { original: NativeClient['sendAgentMessage']; wrapper: NativeClient['sendAgentMessage'] }>();
  private disposed = false;
  private expiring = false;
  constructor(scope: Scope, call: StateCall, resolve: () => Host | undefined, changed: () => void, notify: (message: string) => void) {
    this.scope = scope; this.call = call; this.resolve = resolve; this.changed = changed; this.notify = notify;
    this.store = this.decode(empty);
  }
  private decode(raw: string): AnnotationStore {
    return new AnnotationStore({ read: () => raw, write: () => { throw new Error('手机批注需要保存到主机。'); } }, () => 'unused', Date.now, false);
  }
  request(request: MobileRequest): Promise<void> {
    if (scopeKey(request.scope) !== scopeKey(this.scope)) return Promise.reject(new Error('批注不属于当前会话。'));
    const work = async () => {
      const response = await this.call(request);
      this.store = this.decode(response.raw); this.ready = true; this.error = ''; this.changed();
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(e => { this.error = e instanceof Error ? e.message : String(e); this.changed(); });
    return result;
  }
  load(): Promise<void> {
    if (!this.loading) this.loading = this.request({ op: 'read', scope: this.scope }).catch(e => { this.loading = undefined; throw e; });
    return this.loading;
  }
  host(): Host | undefined {
    const host = this.resolve();
    if (host && scopeKey(host.scope) === scopeKey(this.scope)) { this.observe(host.client); return host; }
  }
  private observe(client: NativeClient): void {
    if (this.wrapped.has(client)) return;
    const original = client.sendAgentMessage, session = this;
    const wrapper: NativeClient['sendAgentMessage'] = function(this: NativeClient, agentId, text, ...args) {
      if (session.disposed || agentId !== session.scope.agentId) return original.call(this, agentId, text, ...args);
      const batch = session.store.pending(session.scope);
      const drafts = session.store.drafts(session.scope);
      if (drafts.length && (!batch || !text.includes(batch.body))) return Promise.reject(new Error('本次批注尚未附加，请从批注入口发送，或等待输入框适配完成。'));
      let result: Promise<any>;
      try { result = original.call(this, agentId, text, ...args); }
      catch (e) { if (batch) session.finish(batch, 'unknown'); throw e; }
      if (batch && text.includes(batch.body)) {
        const observation = Promise.resolve(result).then(() => session.finish(batch, 'accepted'), async () => {
          await session.finish(batch, 'unknown');
          const host = session.host();
          if (host && nativeDraft(host) === batch.body) host.props.onChangeText(batch.text);
        });
        session.observations.push(observation);
      }
      return result;
    };
    client.sendAgentMessage = wrapper; this.wrapped.set(client, { original, wrapper });
  }
  private finish(batch: Batch, state: 'accepted' | 'unknown' | 'failed' | 'queued'): Promise<void> {
    return this.request({ op: 'finish', scope: this.scope, id: batch.id, state }).catch(e => { this.notify(e instanceof Error ? e.message : String(e)); });
  }
  expirePending(): void {
    const batch = this.store.pending(this.scope);
    if (this.expiring || batch?.state !== 'sending' || Date.now() - batch.createdAt < 20000) return;
    this.expiring = true;
    void this.finish(batch, 'unknown').finally(() => { this.expiring = false; });
  }
  async submit(alternate = false): Promise<void> {
    if (this.busy) throw new Error('正在准备提交，请稍后。');
    this.busy = true; this.changed();
    let batch: Batch | undefined;
    try {
      await this.load();
      const host = this.host(); if (!host) throw new Error('暂未接入当前聊天输入框，请保持原会话打开后重试。');
      const p = host.props;
      if (p.disabled || p.readOnly || p.isSubmitDisabled || p.isSubmitLoading) throw new Error('输入框暂时不可发送。');
      if (this.store.pending(this.scope)) throw new Error('请先核实上一次提交，或等待队列发送完成。');
      const text = nativeDraft(host), attachments = JSON.stringify(p.attachments ?? []);
      await this.request({ op: 'begin', scope: this.scope, text }); batch = this.store.pending(this.scope);
      if (!batch) throw new Error('批注提交快照未保存。');
      const current = this.host();
      if (!current || nativeDraft(current) !== text || JSON.stringify(current.props.attachments ?? []) !== attachments || current.props.disabled || current.props.isSubmitLoading) {
        await this.finish(batch, 'failed'); throw new Error('输入框内容已改变，批注已保留，请重新发送。');
      }
      const cp = current.props;
      const defaultQueue = cp.defaultSendBehavior === 'queue';
      const queue = cp.isAgentRunning && typeof cp.onQueue === 'function' && (alternate ? !defaultQueue : defaultQueue);
      const payload = { text: batch.body, attachments: cp.attachments ?? [], cwd: cp.cwd, forceSend: cp.isAgentRunning || undefined };
      if (queue) { cp.onQueue(payload); cp.onChangeText(''); await this.finish(batch, 'queued'); }
      else cp.onSubmit(payload);
    } catch (e) {
      if (batch && this.store.pending(this.scope)?.state === 'sending') await this.finish(batch, 'unknown');
      throw e;
    } finally { this.busy = false; this.changed(); }
  }
  async recover(): Promise<void> {
    const batch = this.store.pending(this.scope), host = this.host();
    if (!batch) return;
    if (!host?.client.fetchAgentTimeline) throw new Error('当前会话暂时无法读取服务端历史记录。');
    let cursor: any;
    for (let page = 0; page < 50; page++) {
      const response = await host.client.fetchAgentTimeline(this.scope.agentId, { limit: 100, projection: 'projected', ...(cursor ? { direction: 'before', cursor } : { direction: 'tail' }) });
      if (response.error) throw new Error(String(response.error));
      if (response.entries?.some((entry: any) => entry.item?.type === 'user_message' && entry.item.text?.includes(batch.body))) { await this.finish(batch, 'accepted'); return; }
      if (!response.hasOlder || !response.startCursor || JSON.stringify(response.startCursor) === JSON.stringify(cursor)) break;
      cursor = response.startCursor;
    }
    throw new Error('暂未找到本次提交，批注已保留，不会自动重发。');
  }
  async whenIdle(): Promise<void> { await Promise.allSettled(this.observations); await this.queue; }
  dispose(): void {
    this.disposed = true;
    for (const [client, { original, wrapper }] of this.wrapped) if (client.sendAgentMessage === wrapper) client.sendAgentMessage = original;
    this.wrapped.clear();
  }
}
