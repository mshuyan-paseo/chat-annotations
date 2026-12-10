import type { PluginClientContext } from '@getpaseo/plugin/client';
import type { AttachmentSync } from '../shared/attachment.ts';
import type { EditorController } from './editor-state.ts';
import type { SessionRegistry } from './sessions.ts';

/**
 * One runtime per contribute(client) instance. The desktop app connects several
 * hosts in the same window/DOM, so no module-global mutable state may exist:
 * every surface (pill, native registrations, web selection layer) receives its
 * own runtime by closure or parameter injection.
 */
export interface PluginRuntime {
  /** Unique id of this instance; doubles as the DOM ownership mark (data-ca-owner). */
  instanceId: string;
  client: PluginClientContext;
  registry: SessionRegistry;
  sync: AttachmentSync;
  editor: EditorController;
}

let sequence = 0;
/** Counter plus random suffix: unique even if several bundle copies share one DOM. */
export function createInstanceId(): string {
  return `ca-${++sequence}-${Math.random().toString(36).slice(2, 10)}`;
}
