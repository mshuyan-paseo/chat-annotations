import { finishBatch, formatSubmission, scopeKey, type Anchor, type Annotation, type Batch, type Scope } from './model.ts';

export interface Persistence { read(): string | null; write(value: string): void }
type State = { version: 1; notes: Annotation[]; batches: Batch[] };
const unresolved = (b: Batch) => ['sending', 'queued', 'unknown'].includes(b.state);
function clone<T>(value: T): T { return value === undefined ? value : JSON.parse(JSON.stringify(value)); }

/** Commit storage before changing live state, so a quota failure never loses drafts. */
export class AnnotationStore {
  private state: State;
  private disk: Persistence;
  private id: () => string;
  private now: () => number;
  private lastRaw: string | null;
  constructor(disk: Persistence, id: () => string = () => crypto.randomUUID(), now = () => Date.now(), recoverPending = true) {
    this.disk = disk; this.id = id; this.now = now;
    try {
      const raw = disk.read(); this.lastRaw = raw;
      this.state = raw ? JSON.parse(raw) : { version: 1, notes: [], batches: [] };
      if (this.state.version !== 1 || !Array.isArray(this.state.notes) || !Array.isArray(this.state.batches)) throw new Error();
      for (const n of this.state.notes) {
        if (!n.id || !n.serverId || !n.workspaceId || !n.agentId || !Number.isInteger(n.revision) || !Number.isFinite(n.order) ||
          !['draft', 'sent'].includes(n.state) || typeof n.question !== 'string' || typeof n.anchor?.quote !== 'string' ||
          !Number.isInteger(n.anchor.start) || n.anchor.end <= n.anchor.start) throw new Error();
      }
      for (const b of this.state.batches) if (!b.id || !b.agentId || !b.serverId || !b.workspaceId || !Array.isArray(b.revisions) || typeof b.body !== 'string' ||
        !['sending', 'queued', 'unknown', 'failed', 'accepted'].includes(b.state)) throw new Error();
      if (recoverPending) this.state.batches = this.state.batches.map(b => b.state === 'sending' ? { ...b, state: 'unknown' } : b);
    } catch { throw new Error('批注数据损坏或暂时无法读取。原数据已保留，请恢复存储后重新加载插件。'); }
  }
  list(scope: Scope): Annotation[] {
    return clone(this.state.notes.filter(n => scopeKey(n) === scopeKey(scope)).sort((a, b) => a.order - b.order));
  }
  drafts(scope: Scope): Annotation[] { return this.list(scope).filter(n => n.state === 'draft'); }
  pending(scope: Scope): Batch | undefined {
    return clone(this.state.batches.find(b => scopeKey(b) === scopeKey(scope) && unresolved(b)));
  }
  add(scope: Scope, anchor: Anchor, question: string): Annotation {
    if (!question.trim()) throw new Error('请输入批注问题。');
    const note: Annotation = { ...scope, anchor: clone(anchor), question: question.trim(), id: this.id(),
      order: this.list(scope).reduce((n, a) => Math.max(n, a.order), 0) + 1, revision: 1, state: 'draft', createdAt: this.now(), updatedAt: this.now() };
    this.commit({ ...this.state, notes: [...this.state.notes, note] }); return clone(note);
  }
  update(scope: Scope, id: string, revision: number, question: string): Annotation {
    const note = this.require(scope, id, revision);
    if (!question.trim()) throw new Error('请输入批注问题。');
    const next: Annotation = { ...note, revision: revision + 1, question: question.trim(), state: 'draft', updatedAt: this.now() };
    this.commit({ ...this.state, notes: this.state.notes.map(n => n.id === id ? next : n) }); return clone(next);
  }
  remove(scope: Scope, id: string, revision: number): void {
    this.require(scope, id, revision); this.commit({ ...this.state, notes: this.state.notes.filter(n => n.id !== id) });
  }
  begin(scope: Scope, text: string): Batch {
    if (this.pending(scope)) throw new Error('请先核实上一次提交，或等待队列发送完成。');
    const notes = this.drafts(scope), id = this.id();
    const batch: Batch = { ...scope, id, text, body: formatSubmission(text, notes, id), revisions: notes.map(n => ({ id: n.id, revision: n.revision })), state: 'sending', createdAt: this.now() };
    this.commit({ ...this.state, batches: [...this.state.batches, batch] }); return clone(batch);
  }
  finish(id: string, state: Batch['state']): void {
    const batch = this.state.batches.find(b => b.id === id);
    if (!batch || batch.state === 'accepted') return;
    this.commit({ ...this.state, notes: finishBatch(this.state.notes, batch, state === 'accepted' ? 'accepted' : state === 'failed' ? 'failed' : 'unknown'),
      batches: this.state.batches.map(b => b.id === id ? { ...b, state } : b) });
  }
  private require(scope: Scope, id: string, revision: number): Annotation {
    const note = this.list(scope).find(n => n.id === id);
    if (!note || note.revision !== revision) throw new Error('批注已改变，请重新打开后调整。'); return note;
  }
  private commit(state: State): void {
    if (this.disk.read() !== this.lastRaw) throw new Error('另一个窗口已更新批注，请稍后重新打开后调整。');
    const raw = JSON.stringify(state); this.disk.write(raw); this.lastRaw = raw; this.state = state;
  }
}
