import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MobileStorage } from '../server/mobile-storage.ts';
const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
const anchor = { messageId: 'm1', rowId: '', start: 0, end: 2, quote: '原文', prefix: '', suffix: '' };
test('mobile writes are serialized, persisted, scoped and snapshots preserve later edits', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-mobile-'));
  try {
    const store = new MobileStorage(folder);
    await Promise.all(['第一问', '第二问'].map(question => store.action({ op: 'add', scope, anchor, question })));
    const firstRead = JSON.parse(await new MobileStorage(folder).action({ op: 'read', scope }));
    assert.equal(firstRead.notes.length, 2);
    assert.equal(JSON.parse(await store.action({ op: 'read', scope: { ...scope, serverId: 'other' } })).notes.length, 0);
    const submitted = JSON.parse(await store.action({ op: 'begin', scope, text: '正文' })); const batch = submitted.batches[0];
    await store.action({ op: 'update', scope, id: firstRead.notes[0].id, revision: 1, question: '新问题' });
    const accepted = JSON.parse(await store.action({ op: 'finish', scope, id: batch.id, state: 'accepted' }));
    assert.deepEqual(accepted.notes.map((n: any) => n.state), ['draft', 'sent']);
    assert.ok(batch.body.indexOf('第一问') < batch.body.indexOf('第二问'));
    await assert.rejects(store.action({ op: 'update', scope, id: firstRead.notes[0].id, revision: 1, question: '冲突' }));
  } finally { await rm(folder, { recursive: true, force: true }); }
});
