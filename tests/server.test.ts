import { test } from 'node:test';
import assert from 'node:assert/strict';
import contribute from '../index.server.ts';
import { annotationSearchRpc } from '../shared/attachment.ts';
import { mobileDiagnosticRpc, mobileStateRpc } from '../shared/mobile-rpc.ts';

type Handler = (input: any) => Promise<unknown>;
function setup() {
  const handlers = new Map<string, Handler>(), warnings: string[] = [];
  contribute({ handle(contract: { name: string }, handler: Handler) { handlers.set(contract.name, handler); } } as unknown as Parameters<typeof contribute>[0],
    { warn: message => warnings.push(message) });
  return { handlers, warnings };
}

test('the host registers mobile state, attachment search and diagnostics', () => {
  const { handlers } = setup();
  assert.deepEqual([...handlers.keys()].sort(), [annotationSearchRpc.name, mobileDiagnosticRpc.name, mobileStateRpc.name].sort());
});
test('a degradation report from the phone is written to the host log as-is', async () => {
  const { handlers, warnings } = setup();
  assert.deepEqual(await handlers.get(mobileDiagnosticRpc.name)!({ reason: 'selection-menu-unavailable', detail: 'native props rejected' }), { ok: true });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].startsWith('[chat-annotations]'), warnings[0]);
  assert.ok(warnings[0].includes('native props rejected'), 'the failure text is what makes the report useful');
  assert.ok(!warnings[0].includes('\n'), 'one log line per report');
});
