import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { AnnotationStore } from '../shared/store.ts';
import { scopeKey } from '../shared/model.ts';
import type { MobileRequest } from '../shared/mobile-rpc.ts';

export class MobileStorage {
  private queue: Promise<unknown> = Promise.resolve();
  private folder: string;
  constructor(folder = join(process.env.PASEO_HOME ?? join(homedir(), '.paseo'), 'plugin-data', 'chat-annotations-mobile')) { this.folder = folder; }
  action(request: MobileRequest): Promise<string> {
    const work = () => this.run(request);
    const result = this.queue.then(work, work); this.queue = result.catch(() => {}); return result;
  }
  private async run(request: MobileRequest): Promise<string> {
    const key = createHash('sha256').update(scopeKey(request.scope)).digest('hex');
    // version 2 drafts live in `${key}.v2.json`, isolated from the v0.1.x `${key}.json`
    // ledger the way the web client isolates `paseo.chat-annotations.v2`. The legacy file is
    // only read (never modified or removed): a valid version 2 draft written by v0.2.0 before
    // this split is adopted as the starting state, while version 1 or unparseable files keep
    // their bytes and start an empty v2 store.
    const file = join(this.folder, `${key}.v2.json`);
    const legacy = join(this.folder, `${key}.json`);
    let raw: string | null = await this.readIfExists(file);
    if (raw === null) {
      const legacyRaw = await this.readIfExists(legacy);
      if (legacyRaw !== null && this.isVersion2(legacyRaw)) raw = legacyRaw;
    }
    const previous = raw;
    const store = new AnnotationStore({ read: () => raw, write: value => { raw = value; } }, randomUUID, Date.now);
    if (request.op === 'add') store.add(request.scope, request.anchor, request.question);
    else if (request.op === 'update') store.update(request.scope, request.id, request.revision, request.question);
    else if (request.op === 'remove') store.remove(request.scope, request.id, request.revision);
    else if (request.op === 'clear') store.clear(request.scope);
    if (raw !== previous) {
      await mkdir(this.folder, { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, raw!, 'utf8'); await rename(temporary, file); }
      catch (error) { await unlink(temporary).catch(() => {}); throw error; }
    }
    return raw ?? JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
  }
  private async readIfExists(file: string): Promise<string | null> {
    try { return await readFile(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return null; }
  }
  /** Structural pre-check only; AnnotationStore still validates every field of the adopted draft. */
  private isVersion2(raw: string): boolean {
    try { const parsed: unknown = JSON.parse(raw); return typeof parsed === 'object' && parsed !== null && (parsed as { version?: unknown }).version === 2; } catch { return false; }
  }
}
