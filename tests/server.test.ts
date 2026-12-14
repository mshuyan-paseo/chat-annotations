import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import contribute from '../index.server.ts';
import { annotationSearchRpc } from '../shared/attachment.ts';
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc, type MobileStateSnapshot } from '../shared/mobile-rpc.ts';
import { MobileStorage } from '../server/mobile-storage.ts';
import { scopeKey } from '../shared/model.ts';

const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
const anchor = { messageId: 'm1', rowId: '', start: 0, end: 2, quote: '原文', prefix: '', suffix: '' };

type Handler = (input: any, context?: any) => any;
function setup(storage?: MobileStorage) {
  const handlers = new Map<string, Handler>(), warnings: string[] = [];
  contribute({ handle(contract: { name: string }, handler: Handler) { handlers.set(contract.name, handler); } } as unknown as Parameters<typeof contribute>[0],
    { warn: message => warnings.push(message) }, storage);
  return { handlers, warnings };
}
async function withFolder(run: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-server-'));
  try { await run(folder); } finally { await rm(folder, { recursive: true, force: true }); }
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('the host registers mobile state, the state watch, attachment search and diagnostics', () => {
  const { handlers } = setup();
  assert.deepEqual([...handlers.keys()].sort(), [annotationSearchRpc.name, annotationsStateSubscription.name, mobileDiagnosticRpc.name, mobileStateRpc.name].sort());
});
test('a degradation report from the phone is written to the host log as-is', async () => {
  const { handlers, warnings } = setup();
  assert.deepEqual(await handlers.get(mobileDiagnosticRpc.name)!({ reason: 'selection-menu-unavailable', detail: 'native props rejected' }), { ok: true });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].startsWith('[chat-annotations]'), warnings[0]);
  assert.ok(warnings[0].includes('native props rejected'), 'the failure text is what makes the report useful');
  assert.ok(!warnings[0].includes('\n'), 'one log line per report');
});
test('the state RPC returns raw, epoch and seq', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const handler = handlers.get(mobileStateRpc.name)!;
  const added = await handler({ op: 'add', scope, anchor, question: '问题' }) as MobileStateSnapshot;
  assert.equal(added.seq, 1);
  assert.equal(added.epoch, storage.epoch);
  assert.ok(added.raw.includes('问题'));
  const read = await handler({ op: 'read', scope }) as MobileStateSnapshot;
  assert.equal(read.seq, 1, 'a read does not advance seq');
  assert.equal(read.raw, added.raw);
}));
test('the state subscription pushes an initial snapshot and every later change until abort', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  await storage.action({ op: 'add', scope, anchor, question: '订阅前草稿' });
  const { handlers } = setup(storage);
  const events: MobileStateSnapshot[] = [];
  const controller = new AbortController();
  const cleanup = await handlers.get(annotationsStateSubscription.name)!({ scope }, {
    push: async (event: MobileStateSnapshot) => { events.push(event); },
    signal: controller.signal,
  });
  assert.equal(typeof cleanup, 'function', 'an async subscription must return its cleanup to stay open');
  assert.equal(events.length, 1, 'exactly one initial push');
  assert.ok(events[0].raw.includes('订阅前草稿'), 'the initial push contains writes from before the subscribe');
  assert.equal(events[0].seq, 1);
  assert.equal(events[0].epoch, storage.epoch);
  await storage.action({ op: 'add', scope, anchor, question: '第二条' });
  await flush();
  assert.equal(events.length, 2);
  assert.equal(events[1].seq, 2);
  assert.ok(events[1].raw.includes('第二条'));
  await storage.action({ op: 'clear', scope });
  await flush();
  assert.equal(events.length, 3);
  assert.deepEqual(JSON.parse(events[2].raw).notes, []);
  controller.abort();
  cleanup(); // idempotent: both the abort listener and the host may invoke it
  cleanup();
  await storage.action({ op: 'add', scope, anchor, question: '退订后' });
  await flush();
  assert.equal(events.length, 3, 'no pushes after abort');
}));
test('a subscription whose signal already aborted closes without pushing', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const controller = new AbortController();
  controller.abort();
  const events: MobileStateSnapshot[] = [];
  const result = await handlers.get(annotationsStateSubscription.name)!({ scope }, {
    push: async (event: MobileStateSnapshot) => { events.push(event); },
    signal: controller.signal,
  });
  assert.equal(result, undefined, 'resolving to undefined closes the subscription cleanly');
  assert.equal(events.length, 0);
}));
test('abort during async setup delivers nothing and cleanup stays idempotent', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const controller = new AbortController();
  const events: MobileStateSnapshot[] = [];
  const pending = handlers.get(annotationsStateSubscription.name)!({ scope }, {
    push: async (event: MobileStateSnapshot) => { events.push(event); },
    signal: controller.signal,
  });
  controller.abort();
  const cleanup = await pending;
  assert.equal(events.length, 0, 'the cancelled registration never delivers its initial snapshot');
  assert.equal(typeof cleanup, 'function');
  cleanup(); cleanup();
  await storage.action({ op: 'add', scope, anchor, question: '草稿' });
  await flush();
  assert.equal(events.length, 0);
}));
test('a corrupt draft refuses the subscription with the storage error', async () => withFolder(async folder => {
  const key = createHash('sha256').update(scopeKey(scope)).digest('hex');
  await writeFile(join(folder, `${key}.v2.json`), '{broken', 'utf8');
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const events: MobileStateSnapshot[] = [];
  const controller = new AbortController();
  await assert.rejects(handlers.get(annotationsStateSubscription.name)!({ scope }, {
    push: async (event: MobileStateSnapshot) => { events.push(event); },
    signal: controller.signal,
  }), (error: Error) => /恢复|损坏/.test(error.message));
  assert.equal(events.length, 0);
}));
