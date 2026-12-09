import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MobileStorage } from '../server/mobile-storage.ts';
const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
const anchor = { messageId: 'm1', rowId: '', start: 0, end: 2, quote: '原文', prefix: '', suffix: '' };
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
