import type { Scope } from '../shared/model.ts';

type Props = Record<string, any>;
type Fiber = { return?: Fiber; child?: Fiber; sibling?: Fiber; alternate?: Fiber; memoizedProps?: Props; memoizedState?: any; stateNode?: any };
export type NativeClient = {
  sendAgentMessage: (agentId: string, text: string, ...args: any[]) => Promise<any>;
  fetchAgentTimeline?: (agentId: string, options?: any) => Promise<any>;
};
export type Host = { scope: Scope; props: Props; client: NativeClient; node: object };

function currentFiber(node: object): Fiber | undefined {
  const key = Object.keys(node).find(k => k.startsWith('__reactFiber$'));
  let fiber = key ? (node as Props)[key] as Fiber : undefined;
  if (!fiber) return;
  let root = fiber;
  while (root.return) root = root.return;
  const current = root.stateNode?.current as Fiber | undefined;
  // The host-node pointer can still point into the previous branch even when its
  // return chain reaches the current root. Confirm membership in current.child.
  if (current) {
    const stack = [current];
    while (stack.length) {
      const f = stack.pop()!;
      if (f.stateNode === node) return f;
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    return;
  }
  return fiber;
}

/** Resolve identities and submit closure from the current React tree, never URL/title guesses. */
export function inspectHost(node: object): Host | undefined {
  let f = currentFiber(node), input: Props | undefined;
  const scope: Partial<Scope> = {};
  let client: NativeClient | undefined;
  for (let depth = 0; f && depth < 160; depth++, f = f.return) {
    const p = f.memoizedProps;
    if (!p) continue;
    if (!input && typeof p.onSubmit === 'function' && typeof p.onChangeText === 'function' && typeof p.value === 'string') input = p;
    for (const k of ['serverId', 'agentId', 'workspaceId'] as const) if (!scope[k] && typeof p[k] === 'string') scope[k] = p[k];
    if (!client && typeof p.client?.sendAgentMessage === 'function') client = p.client;
  }
  if (!input || !client || !scope.serverId || !scope.agentId || !scope.workspaceId) return;
  return { scope: scope as Scope, props: input, client, node };
}

export function inspectScope(node: object): Partial<Scope> {
  const scope: Partial<Scope> = {};
  for (let f = currentFiber(node), depth = 0; f && depth < 160; f = f.return, depth++) {
    for (const k of ['serverId', 'agentId', 'workspaceId'] as const) if (!scope[k] && typeof f.memoizedProps?.[k] === 'string') scope[k] = f.memoizedProps[k];
  }
  return scope;
}

/** Include annotations in the existing send/voice presentation without changing text. */
export function setComposerAnnotationPresence(input: { value: string }, root: object, hasAnnotations: boolean): boolean {
  const desired = hasAnnotations || !!input.value.trim();
  for (let fiber = currentFiber(input), depth = 0; fiber && depth < 160; fiber = fiber.return, depth++) {
    for (let hook = fiber.memoizedState; hook; hook = hook.next) {
      const presence = hook.next?.memoizedState;
      if (typeof hook.memoizedState !== 'boolean' || typeof hook.queue?.dispatch !== 'function' || typeof presence?.current !== 'boolean' || hook.next?.next?.memoizedState?.current !== root) continue;
      if (presence.current !== desired) { presence.current = desired; hook.queue.dispatch(desired); }
      return true;
    }
  }
  return false;
}

export function isNativeSendTarget(node: object): boolean {
  for (let f = currentFiber(node), depth = 0; f && depth < 30; f = f.return, depth++) {
    const p = f.memoizedProps;
    if (typeof p?.onDefaultSendAction === 'function') return !p.isSubmitLoading && (p.kind === undefined || p.kind === 'send');
    if (typeof p?.onChangeText === 'function' && typeof p.onSubmit === 'function') break;
  }
  return false;
}
