import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnnotationStore, type Persistence } from '../client/store.ts';
const scope = { serverId: 's1', agentId: 'a1', workspaceId: 'w1' };
const anchor = { messageId: 'm1', rowId: 'r1', start: 0, end: 2, quote: '原文', prefix: '', suffix: '后文' };
function setup() {
  let data: string | null = null, sequence = 0;
  const disk: Persistence = { read: () => data, write: value => { data = value; } };
  return { disk, store: new AnnotationStore(disk, () => `id-${++sequence}`, () => sequence) };
}
test('persists order and isolates the complete host/workspace/agent scope', () => {
  const { store, disk } = setup();
  store.add(scope, anchor, '第一问'); store.add(scope, anchor, '第二问');
  store.add({ ...scope, serverId: 'other' }, anchor, '其他主机');
  assert.deepEqual(new AnnotationStore(disk).list(scope).map(n => n.question), ['第一问', '第二问']);
});
test('acceptance consumes only the snapshot revision; sent notes can be edited again', () => {
  const { store } = setup();
  const first = store.add(scope, anchor, '第一问'); const second = store.add(scope, anchor, '第二问');
  const batch = store.begin(scope, '继续');
  store.update(scope, first.id, first.revision, '新问题'); store.finish(batch.id, 'accepted');
  assert.deepEqual(store.drafts(scope).map(n => n.question), ['新问题']);
  store.update(scope, second.id, second.revision, '再问一次');
  assert.deepEqual(store.drafts(scope).map(n => n.question), ['新问题', '再问一次']);
});
test('unknown and queued batches survive reload and block duplicate submission', () => {
  for (const state of ['unknown', 'queued'] as const) {
    const { store, disk } = setup(); store.add(scope, anchor, '问题');
    const batch = store.begin(scope, ''); store.finish(batch.id, state);
    const restored = new AnnotationStore(disk);
    assert.equal(restored.pending(scope)?.state, state);
    assert.throws(() => restored.begin(scope, ''), /核实|等待/);
    assert.equal(restored.drafts(scope).length, 1);
    restored.finish(batch.id, 'accepted'); assert.equal(restored.drafts(scope).length, 0);
    assert.equal(restored.pending(scope), undefined);
  }
});
test('persistence failure rolls back; corrupt data is never overwritten', () => {
  const { store, disk } = setup(); store.add(scope, anchor, '问题');
  disk.write = () => { throw new Error('磁盘已满'); };
  assert.throws(() => store.add(scope, anchor, '丢失的修改'), /磁盘已满/);
  assert.equal(store.list(scope).length, 1);
  let written = false;
  assert.throws(() => new AnnotationStore({ read: () => '{broken', write: () => { written = true; } }), /恢复|损坏/);
  assert.equal(written, false);
});
test('a stale window cannot overwrite changes made by another window', () => {
  const { store, disk } = setup();
  const stale = new AnnotationStore(disk);
  store.add(scope, anchor, '另一个窗口的批注');
  assert.throws(() => stale.add(scope, anchor, '旧窗口的修改'), /另一个窗口/);
  assert.equal(new AnnotationStore(disk).list(scope)[0].question, '另一个窗口的批注');
});
