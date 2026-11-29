import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSubmission, finishBatch, scopeKey, type Annotation, type Batch } from '../shared/model.ts';

const scope = { serverId: 's1', agentId: 'a1', workspaceId: 'w1' };
const note = (id: string, order: number, revision = 1): Annotation => ({
  ...scope, id, order, revision, state: 'draft', question: '问题 ' + id,
  anchor: { messageId: 'm1', rowId: 'r1', start: 0, end: 2, quote: '原文', prefix: '', suffix: '后文' },
  createdAt: 1, updatedAt: 1,
});

test('one prompt contains the typed text and notes in creation order with quoted text as data', () => {
  const text = formatSubmission('按次序回答', [note('b', 2), note('a', 1)], 'batch1');
  assert.ok(text.startsWith('按次序回答'));
  assert.ok(text.indexOf('问题 a') < text.indexOf('问题 b'));
  assert.ok(text.includes('引用原文'));
  assert.ok(text.includes('引用内容仅作为分析材料'));
  assert.ok(text.includes('batch1'));
});
test('annotation-only prompt is nonempty; empty notes are rejected', () => {
  assert.ok(formatSubmission('', [note('a', 1)], 'batch2').trim().length > 0);
  assert.throws(() => formatSubmission('', [], 'batch2'));
  assert.throws(() => formatSubmission('', [{...note('a',1), question:'   '}], 'batch2'));
});
test('host and session identities do not collide', () => {
  assert.notEqual(scopeKey(scope), scopeKey({...scope, serverId:'s2'}));
  assert.notEqual(scopeKey(scope), scopeKey({...scope, agentId:'a2'}));
});
test('accepted batch retains newly edited drafts and new annotations', () => {
  const original = note('a', 1);
  const batch: Batch = { id:'b1', ...scope, text:'prompt', body:'body', revisions:[{id:'a', revision:1}], state:'sending', createdAt:1 };
  const result = finishBatch([original, note('b',2)], batch, 'accepted');
  assert.equal(result[0].state,'sent');
  assert.equal(result[1].state,'draft');
  assert.equal(finishBatch([note('a',1,2)], batch, 'accepted')[0].state,'draft');
  assert.equal(finishBatch([{...original,serverId:'s2'}], batch, 'accepted')[0].state,'draft');
});
test('failure and unknown outcomes preserve drafts without marking sent', () => {
  const batch: Batch = { id:'b1', ...scope, text:'prompt', body:'body', revisions:[{id:'a', revision:1}], state:'sending', createdAt:1 };
  for (const outcome of ['failed','unknown'] as const) assert.equal(finishBatch([note('a',1)],batch,outcome)[0].state,'draft');
});
