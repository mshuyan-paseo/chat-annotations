import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MobileStorage } from '../server/mobile-storage.ts';
import { scopeKey } from '../shared/model.ts';
const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
const anchor = { messageId: 'm1', rowId: '', start: 0, end: 2, quote: '原文', prefix: '', suffix: '' };
const key = createHash('sha256').update(scopeKey(scope)).digest('hex');
const v1State = { version: 1, sent: [{ id: 'n1', ...scope, anchor, question: '旧已发送', revision: 1, order: 1, createdAt: 1, updatedAt: 1 }], notes: [{ id: 'n2', ...scope, anchor, question: '旧草稿', revision: 1, order: 2, createdAt: 1, updatedAt: 1 }] };
const v2Draft = { version: 2, notes: [{ id: 'n3', ...scope, anchor, question: '已有草稿', revision: 1, order: 1, createdAt: 1, updatedAt: 1 }], batchIds: { [scopeKey(scope)]: 'b1' }, attachmentRevisions: { [scopeKey(scope)]: 1 } };
test('mobile writes are serialized, persisted, scoped and revisions guard conflicts', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-mobile-'));
  try {
    const store = new MobileStorage(folder);
    await Promise.all(['第一问', '第二问'].map(question => store.action({ op: 'add', scope, anchor, question })));
    const firstRead = JSON.parse(await new MobileStorage(folder).action({ op: 'read', scope }));
    assert.equal(firstRead.notes.length, 2);
    assert.ok(firstRead.batchIds && Object.values(firstRead.batchIds).length === 1);
    assert.equal(JSON.parse(await store.action({ op: 'read', scope: { ...scope, serverId: 'other' } })).notes.length, 0);
    await store.action({ op: 'update', scope, id: firstRead.notes[0].id, revision: 1, question: '新问题' });
    const updated = JSON.parse(await store.action({ op: 'read', scope }));
    assert.equal(updated.notes[0].question, '新问题');
    await assert.rejects(store.action({ op: 'update', scope, id: firstRead.notes[0].id, revision: 1, question: '冲突' }));
    const cleared = JSON.parse(await store.action({ op: 'clear', scope }));
    assert.deepEqual(cleared.notes, []);
    assert.deepEqual(cleared.batchIds, {});
  } finally { await rm(folder, { recursive: true, force: true }); }
});
test('remove keeps the batch id until the last draft and then drops it', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-mobile-'));
  try {
    const store = new MobileStorage(folder);
    await store.action({ op: 'add', scope, anchor, question: '第一问' });
    const read = JSON.parse(await store.action({ op: 'read', scope }));
    await store.action({ op: 'add', scope, anchor, question: '第二问' });
    await store.action({ op: 'remove', scope, id: read.notes[0].id, revision: 1 });
    const partial = JSON.parse(await store.action({ op: 'read', scope }));
    assert.equal(partial.notes.length, 1);
    assert.equal(Object.keys(partial.batchIds).length, 1);
    await store.action({ op: 'remove', scope, id: partial.notes[0].id, revision: 1 });
    const empty = JSON.parse(await store.action({ op: 'read', scope }));
    assert.deepEqual(empty.batchIds, {});
  } finally { await rm(folder, { recursive: true, force: true }); }
});
async function withFolder(run: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-mobile-'));
  try { await run(folder); } finally { await rm(folder, { recursive: true, force: true }); }
}
test('legacy version 1 file is kept byte-for-byte and a fresh v2 store starts beside it', async () => withFolder(async folder => {
  const legacy = join(folder, `${key}.json`), legacyRaw = JSON.stringify(v1State);
  await writeFile(legacy, legacyRaw, 'utf8');
  const store = new MobileStorage(folder);
  const read = JSON.parse(await store.action({ op: 'read', scope }));
  assert.equal(read.version, 2);
  assert.deepEqual(read.notes, []);
  assert.deepEqual(read.batchIds, {});
  assert.deepEqual(await readdir(folder), [`${key}.json`], 'a pure read must not create the v2 file');
  await store.action({ op: 'add', scope, anchor, question: '新问题' });
  const added = JSON.parse(await readFile(join(folder, `${key}.v2.json`), 'utf8'));
  assert.equal(added.version, 2);
  assert.deepEqual(added.notes.map((n: { question: string }) => n.question), ['新问题']);
  assert.equal(await readFile(legacy, 'utf8'), legacyRaw, 'legacy v1 file must stay untouched');
}));
test('a version 2 draft written by v0.2.0 to the legacy path is adopted and then migrates to the v2 file', async () => withFolder(async folder => {
  const legacy = join(folder, `${key}.json`), legacyRaw = JSON.stringify(v2Draft);
  await writeFile(legacy, legacyRaw, 'utf8');
  const store = new MobileStorage(folder);
  const read = JSON.parse(await store.action({ op: 'read', scope }));
  assert.deepEqual(read.notes.map((n: { question: string }) => n.question), ['已有草稿']);
  assert.deepEqual(read.batchIds, v2Draft.batchIds);
  assert.deepEqual(read.attachmentRevisions, v2Draft.attachmentRevisions);
  assert.deepEqual(await readdir(folder), [`${key}.json`], 'reading an adopted draft must not write the v2 file');
  await store.action({ op: 'update', scope, id: 'n3', revision: 1, question: '改后问题' });
  const updated = JSON.parse(await readFile(join(folder, `${key}.v2.json`), 'utf8'));
  assert.equal(updated.notes[0].question, '改后问题');
  assert.equal(updated.notes[0].revision, 2);
  assert.equal(await readFile(legacy, 'utf8'), legacyRaw, 'legacy file must stay untouched after the migration');
  await store.action({ op: 'remove', scope, id: 'n3', revision: 2 });
  assert.deepEqual(JSON.parse(await readFile(join(folder, `${key}.v2.json`), 'utf8')).notes, []);
  const cleared = JSON.parse(await store.action({ op: 'clear', scope }));
  assert.deepEqual(cleared.notes, []);
  const reread = JSON.parse(await new MobileStorage(folder).action({ op: 'read', scope }));
  assert.deepEqual(reread.notes, [], 'the v2 file wins over the stale legacy draft');
  assert.deepEqual(reread.batchIds, {});
  assert.equal(await readFile(legacy, 'utf8'), legacyRaw);
}));
test('corrupt files are protected: a broken v2 file throws and is never overwritten, a broken legacy file does not block v2', async () => withFolder(async folder => {
  const v2 = join(folder, `${key}.v2.json`), v2Raw = '{broken';
  await writeFile(v2, v2Raw, 'utf8');
  const store = new MobileStorage(folder);
  for (const op of ['read', 'clear'] as const) {
    await assert.rejects(store.action({ op, scope }), (error: Error) => /恢复|损坏/.test(error.message));
    assert.equal(await readFile(v2, 'utf8'), v2Raw, `op ${op} must not overwrite the corrupt v2 file`);
  }
  await assert.rejects(store.action({ op: 'add', scope, anchor, question: 'x' }), (error: Error) => /恢复|损坏/.test(error.message));
  assert.equal(await readFile(v2, 'utf8'), v2Raw);
  assert.deepEqual((await readdir(folder)).filter(name => name !== `${key}.v2.json`), [], 'no temporary files may be left behind');
  const other = { ...scope, agentId: 'a2' };
  const otherKey = createHash('sha256').update(scopeKey(other)).digest('hex');
  const legacy = join(folder, `${otherKey}.json`), legacyRaw = 'not json at all';
  await writeFile(legacy, legacyRaw, 'utf8');
  const otherStore = new MobileStorage(folder);
  const empty = JSON.parse(await otherStore.action({ op: 'read', scope: other }));
  assert.equal(empty.version, 2);
  assert.deepEqual(empty.notes, []);
  await otherStore.action({ op: 'add', scope: other, anchor, question: '隔离写入' });
  assert.deepEqual(JSON.parse(await readFile(join(folder, `${otherKey}.v2.json`), 'utf8')).notes.map((n: { question: string }) => n.question), ['隔离写入']);
  assert.equal(await readFile(legacy, 'utf8'), legacyRaw, 'corrupt legacy file must stay untouched');
}));
