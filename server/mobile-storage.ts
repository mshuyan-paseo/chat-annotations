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
    const file = join(this.folder, `${key}.json`);
    let raw: string | null = null;
    try { raw = await readFile(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    const previous = raw;
    const store = new AnnotationStore({ read: () => raw, write: value => { raw = value; } }, randomUUID, Date.now, false);
    if (request.op === 'add') store.add(request.scope, request.anchor, request.question);
    else if (request.op === 'update') store.update(request.scope, request.id, request.revision, request.question);
    else if (request.op === 'remove') store.remove(request.scope, request.id, request.revision);
    else if (request.op === 'begin') store.begin(request.scope, request.text);
    else if (request.op === 'finish') store.finish(request.id, request.state);
    if (raw !== previous) {
      await mkdir(this.folder, { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, raw!, 'utf8'); await rename(temporary, file); }
      catch (error) { await unlink(temporary).catch(() => {}); throw error; }
    }
    return raw ?? JSON.stringify({ version: 1, notes: [], batches: [] });
  }
}
