import { AnnotationStore, type Persistence } from '../shared/store.ts';
import { scopeKey, type Anchor, type Scope } from '../shared/model.ts';
import type { MobileRequest } from '../shared/mobile-rpc.ts';

/**
 * One annotation session per host/workspace/agent scope. Web sessions share a
 * browser-local-storage-backed store; native sessions mirror drafts persisted
 * on the connected host through the mobile state RPC. Sending is not part of a
 * session: the official composer attachment carries the drafts.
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

abstract class BaseSession implements AnnotationSession {
  abstract readonly scope: Scope;
  abstract store: AnnotationStore;
  ready = false;
  error = '';
  revision = 0;
  protected disposed = false;
  private listeners = new Set<() => void>();
  /** Arrow property: safe to pass unbound to useSyncExternalStore. */
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  protected emit(): void { if (this.disposed) return; this.revision++; for (const listener of [...this.listeners]) listener(); }
  dispose(): void { this.disposed = true; this.listeners.clear(); }
  abstract load(): Promise<void>;
  abstract add(anchor: Anchor, question: string): Promise<void>;
  abstract update(id: string, revision: number, question: string): Promise<void>;
  abstract remove(id: string, revision: number): Promise<void>;
  abstract clear(): Promise<void>;
}

const emptyRaw = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
function readOnlyStore(raw: string): AnnotationStore {
  return new AnnotationStore({ read: () => raw, write: () => { throw new Error('批注存储不可写。'); } });
}

class WebSession extends BaseSession {
  readonly scope: Scope;
  store: AnnotationStore;
  constructor(scope: Scope, shared: AnnotationStore | null, storageError: string) {
    super();
    this.scope = scope;
    this.store = shared ?? readOnlyStore(emptyRaw);
    this.error = storageError;
    this.ready = true;
  }
  private guard(): void { if (this.error) throw new Error(this.error); }
  async load(): Promise<void> { /* web storage is read synchronously at construction. */ }
  async add(anchor: Anchor, question: string): Promise<void> { this.guard(); this.store.add(this.scope, anchor, question); this.emit(); }
  async update(id: string, revision: number, question: string): Promise<void> { this.guard(); this.store.update(this.scope, id, revision, question); this.emit(); }
  async remove(id: string, revision: number): Promise<void> { this.guard(); this.store.remove(this.scope, id, revision); this.emit(); }
  async clear(): Promise<void> { this.guard(); this.store.clear(this.scope); this.emit(); }
  adopt(store: AnnotationStore | null, storageError: string): void {
    this.store = store ?? readOnlyStore(emptyRaw);
    this.error = storageError;
    this.emit();
  }
}

type StateCall = (request: MobileRequest) => Promise<{ raw: string }>;

class NativeSession extends BaseSession {
  readonly scope: Scope;
  store: AnnotationStore = readOnlyStore(emptyRaw);
  private call: StateCall;
  private queue: Promise<unknown> = Promise.resolve();
  private loading?: Promise<void>;
  constructor(scope: Scope, call: StateCall) { super(); this.scope = scope; this.call = call; }
  private request(request: MobileRequest): Promise<void> {
    if (scopeKey(request.scope) !== scopeKey(this.scope)) return Promise.reject(new Error('批注不属于当前会话。'));
    const work = async () => {
      const response = await this.call(request);
      if (this.disposed) return;
      this.store = readOnlyStore(response.raw);
      this.ready = true; this.error = ''; this.emit();
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(error => { this.error = error instanceof Error ? error.message : String(error); this.emit(); });
    return result;
  }
  load(): Promise<void> {
    if (!this.loading) this.loading = this.request({ op: 'read', scope: this.scope }).catch(error => { this.loading = undefined; throw error; });
    return this.loading;
  }
  add(anchor: Anchor, question: string): Promise<void> { return this.request({ op: 'add', scope: this.scope, anchor, question }); }
  update(id: string, revision: number, question: string): Promise<void> { return this.request({ op: 'update', scope: this.scope, id, revision, question }); }
  remove(id: string, revision: number): Promise<void> { return this.request({ op: 'remove', scope: this.scope, id, revision }); }
  clear(): Promise<void> { return this.request({ op: 'clear', scope: this.scope }); }
}

export class SessionRegistry {
  private sessions = new Map<string, AnnotationSession>();
  private sharedStore: AnnotationStore | null = null;
  private storageError = '';
  private globalListeners = new Set<() => void>();
  constructor(private mode: 'web' | 'native', private call?: StateCall, private persistence?: Persistence) {
    if (mode === 'web') this.reloadWebStorage();
  }
  /** Fires whenever any session's drafts change, including post-send cleanup. */
  subscribe(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => { this.globalListeners.delete(listener); };
  }
  /** Re-read shared web storage, e.g. after another window wrote it. */
  reloadWebStorage(): void {
    if (this.mode !== 'web' || !this.persistence) return;
    try { this.sharedStore = new AnnotationStore(this.persistence); this.storageError = ''; }
    catch (error) { this.sharedStore = null; this.storageError = error instanceof Error ? error.message : String(error); }
    for (const session of this.sessions.values()) if (session instanceof WebSession) session.adopt(this.sharedStore, this.storageError);
  }
  /** Scopes this client has opened sessions for, e.g. for the manual entry screen. */
  knownScopes(): Scope[] { return [...this.sessions.values()].map(session => session.scope); }
  /** Stop all notifications so late async results never re-render unmounted UI. */
  dispose(): void {
    for (const session of this.sessions.values()) (session as BaseSession).dispose();
    this.sessions.clear();
    this.globalListeners.clear();
  }
  get(scope: Scope): AnnotationSession {
    const key = scopeKey(scope);
    let session = this.sessions.get(key);
    if (!session) {
      session = this.mode === 'web'
        ? new WebSession(scope, this.sharedStore, this.storageError)
        : new NativeSession(scope, this.call!);
      session.subscribe(() => { for (const listener of [...this.globalListeners]) listener(); });
      this.sessions.set(key, session);
    }
    return session;
  }
}
