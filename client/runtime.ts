import type { PluginClientContext } from '@getpaseo/plugin/client';
import type { AttachmentSync } from '../shared/attachment.ts';
import type { SessionRegistry } from './sessions.ts';

export interface PluginRuntime {
  client: PluginClientContext;
  registry: SessionRegistry;
  sync: AttachmentSync;
}

let current: PluginRuntime | undefined;
export function setRuntime(runtime: PluginRuntime | undefined): void { current = runtime; }
export function getRuntime(): PluginRuntime {
  if (!current) throw new Error('chat-annotations 运行时未激活。');
  return current;
}
