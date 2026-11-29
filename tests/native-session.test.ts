import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NativeSession } from '../client/native-session.ts';
import { AnnotationStore } from '../shared/store.ts';
const scope = { serverId: 's', workspaceId: 'w', agentId: 'a' };
const anchor = { messageId: 'm', rowId: '', start: 0, end: 2, quote: '原文', prefix: '', suffix: '' };
function setup(queue = false, reject = false) {
  let raw: string | null = null, id = 0;
  const disk = { read: () => raw, write: (s: string) => { raw = s; } };
  const calls: any[] = [], queued: any[] = [];
  const client = { async sendAgentMessage(agentId: string, text: string, options: any) { calls.push({ agentId, text, options }); if (reject) throw Error('Disconnected'); } };
  const original = client.sendAgentMessage;
  const props = { value: '正文', onChangeText(v: string) { props.value = v; }, attachments: [{ image: 'unchanged' }], isAgentRunning: queue, defaultSendBehavior: 'queue',
    onSubmit(payload: any) { props.onChangeText(''); void client.sendAgentMessage('a', payload.text, { attachments: props.attachments }).catch(() => props.onChangeText(payload.text)); }, onQueue(payload: any) { queued.push(payload); } };
  const host = { scope, node: {}, props, client };
  const rpc = async (input: any) => {
    const store = new AnnotationStore(disk, () => `id-${++id}`, Date.now, false);
    if (input.op === 'add') store.add(scope, input.anchor, input.question);
    if (input.op === 'begin') store.begin(scope, input.text);
    if (input.op === 'finish') store.finish(input.id, input.state);
    return { raw: raw ?? JSON.stringify({ version: 1, notes: [], batches: [] }) };
  };
  const session = new NativeSession(scope, rpc, () => host, () => {}, () => {});
  return { session, calls, queued, client, original, props };
}
test('native normal submission preserves original callback and attachments; only acknowledgment consumes notes', async () => {
  const f = setup(); await f.session.load();
  await f.session.request({ op: 'add', scope, anchor, question: '问题' });
  await f.session.submit(); await f.session.whenIdle();
  assert.equal(f.calls.length, 1); assert.ok(f.calls[0].text.startsWith('正文')); assert.ok(f.calls[0].text.includes('问题'));
  assert.deepEqual(f.calls[0].options.attachments, [{ image: 'unchanged' }]);
  assert.equal(f.session.store.drafts(scope).length, 0);
  f.session.dispose(); assert.equal(f.client.sendAgentMessage, f.original);
});
test('native queue snapshots annotations before dispatch and blocks duplicate submission until acknowledged', async () => {
  const f = setup(true); await f.session.load(); await f.session.request({ op: 'add', scope, anchor, question: '排队问题' });
  await f.session.submit(); assert.equal(f.calls.length, 0); assert.equal(f.queued.length, 1);
  assert.equal(f.session.store.pending(scope)?.state, 'queued'); await assert.rejects(f.session.submit());
  await f.client.sendAgentMessage('a', f.queued[0].text, {}); await f.session.whenIdle();
  assert.equal(f.session.store.drafts(scope).length, 0); f.session.dispose();
});
test('a rejected native send retains notes and an unresolved batch', async () => {
  const f = setup(false, true); await f.session.load(); await f.session.request({ op: 'add', scope, anchor, question: '问题' });
  await f.session.submit(); await f.session.whenIdle();
  assert.equal(f.session.store.drafts(scope).length, 1); assert.equal(f.session.store.pending(scope)?.state, 'unknown'); f.session.dispose();
  assert.equal(f.props.value, '正文');
});
