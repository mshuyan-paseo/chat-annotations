import { AnnotationStore } from '../shared/store.ts';
import { scopeKey, type Anchor, type Scope } from '../shared/model.ts';
import type { MobileRequest, MobileStateSnapshot } from '../shared/mobile-rpc.ts';

/**
 * One annotation session per host/workspace/agent scope. Every platform
 * (desktop, browser web, phone) mirrors the drafts persisted on the connected
 * host: reads and writes go through the mobile state RPC, and a host
 * subscription pushes every remote change, so unsent drafts stay in sync
 * across devices and windows. Sending is not part of a session: the official
 * composer attachment carries the drafts.
 */
export interface AnnotationSession {
  readonly scope: Scope;
  readonly store: AnnotationStore;
  readonly ready: boolean;
  readonly error: string;
  readonly revision: number;
  load(): Promise<void>;
  add(anchor: Anchor, question: string): Promise<void>;
  update(id: string, revision: number, question: string): Promise<void>;
  remove(id: string, revision: number): Promise<void>;
  clear(): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export type StateCall = (request: MobileRequest) => Promise<MobileStateSnapshot>;
/** Structural port of `client.subscribe`: calling the returned handle ends the subscription. */
export type StateSubscribe = (scope: Scope, onEvent: (snapshot: MobileStateSnapshot) => void) => () => void;

const emptyRaw = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
function readOnlyStore(raw: string): AnnotationStore {
  return new AnnotationStore({ read: () => raw, write: () => { throw new Error('批注存储不可写。'); } });
}

class HostSession implements AnnotationSession {
  readonly scope: Scope;
  store: AnnotationStore = readOnlyStore(emptyRaw);
  ready = false;
  error = '';
  revision = 0;
  private disposed = false;
  private listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private loading?: Promise<void>;
  private unsubscribe?: () => void;
  private lastEpoch?: string;
  private lastSeq = -1;
  private call: StateCall;
  private subscribeState: StateSubscribe;
  constructor(scope: Scope, call: StateCall, subscribeState: StateSubscribe) {
    this.scope = scope; this.call = call; this.subscribeState = subscribeState;
  }
  /** Arrow property: safe to pass unbound to useSyncExternalStore. */
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private emit(): void { if (this.disposed) return; this.revision++; for (const listener of [...this.listeners]) listener(); }
  /**
   * Apply a host snapshot unless it is stale: within one epoch only a strictly
   * newer seq may overwrite local state, because RPC responses and subscription
   * pushes interleave; a different epoch means the host restarted and its seq
   * reset must be accepted. The first snapshot always applies (seq >= 0).
   */
  private applySnapshot(snapshot: MobileStateSnapshot): void {
    if (this.disposed) return;
    if (this.lastEpoch !== undefined && snapshot.epoch === this.lastEpoch && snapshot.seq <= this.lastSeq) return;
    let store: AnnotationStore;
    try { store = readOnlyStore(snapshot.raw); }
    catch (error) { this.error = error instanceof Error ? error.message : String(error); this.emit(); return; }
    this.lastEpoch = snapshot.epoch; this.lastSeq = snapshot.seq;
    this.store = store;
    this.ready = true; this.error = ''; this.emit();
  }
  /** Idempotent: one host subscription per session, established at load(). */
  private ensureSubscription(): void {
    if (this.disposed || this.unsubscribe) return;
    this.unsubscribe = this.subscribeState(this.scope, snapshot => { this.applySnapshot(snapshot); });
  }
  private request(request: MobileRequest): Promise<void> {
    if (scopeKey(request.scope) !== scopeKey(this.scope)) return Promise.reject(new Error('批注不属于当前会话。'));
    const work = async () => { this.applySnapshot(await this.call(request)); };
    const result = this.queue.then(work, work);
    this.queue = result.catch(error => { if (this.disposed) return; this.error = error instanceof Error ? error.message : String(error); this.emit(); });
    return result;
  }
  load(): Promise<void> {
    this.ensureSubscription();
    if (!this.loading) this.loading = this.request({ op: 'read', scope: this.scope }).catch(error => { this.loading = undefined; throw error; });
    return this.loading;
  }
  add(anchor: Anchor, question: string): Promise<void> { return this.request({ op: 'add', scope: this.scope, anchor, question }); }
  update(id: string, revision: number, question: string): Promise<void> { return this.request({ op: 'update', scope: this.scope, id, revision, question }); }
  remove(id: string, revision: number): Promise<void> { return this.request({ op: 'remove', scope: this.scope, id, revision }); }
  clear(): Promise<void> { return this.request({ op: 'clear', scope: this.scope }); }
  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.(); this.unsubscribe = undefined;
    this.listeners.clear();
  }
}

export class SessionRegistry {
  private sessions = new Map<string, HostSession>();
  private globalListeners = new Set<() => void>();
  private call: StateCall;
  private subscribeState: StateSubscribe;
  constructor(call: StateCall, subscribeState: StateSubscribe) { this.call = call; this.subscribeState = subscribeState; }
  /** Fires whenever any session's drafts change, including remote pushes and post-send cleanup. */
  subscribe(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => { this.globalListeners.delete(listener); };
  }
  /** Scopes this client has opened sessions for, e.g. for the manual entry screen. */
  knownScopes(): Scope[] { return [...this.sessions.values()].map(session => session.scope); }
  /** Stop all notifications and release host subscriptions so late async results never re-render unmounted UI. */
  dispose(): void {
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
    this.globalListeners.clear();
  }
  get(scope: Scope): AnnotationSession {
    const key = scopeKey(scope);
    let session = this.sessions.get(key);
    if (!session) {
      session = new HostSession(scope, this.call, this.subscribeState);
      session.subscribe(() => { for (const listener of [...this.globalListeners]) listener(); });
      this.sessions.set(key, session);
    }
    return session;
  }
}
