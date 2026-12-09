import { defineRpc, PluginAttachmentItemSchema, PluginAttachmentSearchPayloadSchema, type PluginAttachmentItem } from '@getpaseo/plugin';
import { z } from 'zod';
import { formatSubmission, scopeKey, type Annotation, type Scope } from './model.ts';
import type { AnnotationStore } from './store.ts';

/** Fixed attachment source id registered with `client.addAttachmentSource`. */
export const ANNOTATION_SOURCE_ID = 'chat-annotations';
export const ANNOTATION_RESOURCE_TYPE = 'chat-annotations';
/** Real, stable project page; the fragment only correlates the draft session. */
const ATTACHMENT_URL_BASE = 'https://github.com/mshuyan-paseo/chat-annotations';

/** The picker search is intentionally empty: annotations are created from chat selections, not searched. */
export const annotationSearchRpc = defineRpc({
  name: 'chat-annotations.search',
  input: z.object({ query: z.string() }),
  output: PluginAttachmentSearchPayloadSchema,
});

export function aggregateItemId(scope: Scope, revision: number): string {
  return `${ANNOTATION_SOURCE_ID}:${scopeKey(scope)}:r${revision}`;
}

export function buildAggregateItem(scope: Scope, notes: Annotation[], batchId: string, revision: number): PluginAttachmentItem {
  const ordered = [...notes].sort((left, right) => left.order - right.order);
  return {
    id: aggregateItemId(scope, revision),
    identifier: `批注 · ${ordered.length}`,
    title: `聊天批注（${ordered.length} 条）`,
    subtitle: `batch ${batchId}`,
    url: `${ATTACHMENT_URL_BASE}#${encodeURIComponent(batchId)}`,
    text: formatSubmission('', ordered, batchId),
    resourceType: ANNOTATION_RESOURCE_TYPE,
  };
}

/** The slice of `PluginComposer` the sync needs; keeps the logic testable without a host. */
export interface ComposerAttachmentPort {
  readonly attachments: readonly { readonly sourceId: string; readonly item: PluginAttachmentItem }[];
  addAttachment(input: { sourceId: string; item: PluginAttachmentItem }): void;
  removeAttachment(input: { sourceId: string; itemId: string }): void;
}

export function expectedItem(store: AnnotationStore, scope: Scope): PluginAttachmentItem | null {
  const notes = store.drafts(scope), batchId = store.batchId(scope);
  if (!notes.length || !batchId) return null;
  return buildAggregateItem(scope, notes, batchId, store.attachmentRevision(scope));
}

function ownAttachments(port: ComposerAttachmentPort) {
  return port.attachments.filter(attachment => attachment.sourceId === ANNOTATION_SOURCE_ID);
}

/**
 * One aggregate attachment per scope. Updates add the new revision before
 * removing older ones, so the composer never passes through an empty state
 * that the reconciler could mistake for an external removal.
 */
export function pushAggregate(port: ComposerAttachmentPort, store: AnnotationStore, scope: Scope): void {
  const expected = expectedItem(store, scope);
  const current = ownAttachments(port);
  if (!expected) {
    for (const attachment of current) port.removeAttachment({ sourceId: ANNOTATION_SOURCE_ID, itemId: attachment.item.id });
    return;
  }
  const fresh = current.some(attachment => attachment.item.id === expected.id && attachment.item.text === expected.text);
  if (!fresh) port.addAttachment({ sourceId: ANNOTATION_SOURCE_ID, item: expected });
  for (const attachment of current) {
    if (attachment.item.id !== expected.id) port.removeAttachment({ sourceId: ANNOTATION_SOURCE_ID, itemId: attachment.item.id });
  }
}

export type ReconcileResult = 'noop' | 'cleared-drafts' | 'removed-stale' | 'pushed';

/**
 * Keeps plugin drafts and the official composer attachment consistent in both
 * directions. `pushedScopes` remembers which scopes this app session already
 * pushed: only after a push may an absent attachment mean "the user removed it
 * or Paseo cleared it after sending"; before any push it means "restore drafts
 * into the fresh composer" (app reload / first mount).
 *
 * The reconciler only decides: a `cleared-drafts` result must be applied by the
 * caller through its annotation session (web store emit / native host RPC),
 * because the native mirror store is read-only.
 */
export class AttachmentSync {
  private pushedScopes = new Set<string>();
  push(port: ComposerAttachmentPort, store: AnnotationStore, scope: Scope): void {
    pushAggregate(port, store, scope);
    const key = scopeKey(scope);
    if (expectedItem(store, scope)) this.pushedScopes.add(key); else this.pushedScopes.delete(key);
  }
  reconcile(port: ComposerAttachmentPort, store: AnnotationStore, scope: Scope): ReconcileResult {
    const key = scopeKey(scope);
    const current = ownAttachments(port);
    const notes = store.drafts(scope);
    if (notes.length && !current.length) {
      if (this.pushedScopes.has(key)) {
        this.pushedScopes.delete(key);
        return 'cleared-drafts';
      }
      this.push(port, store, scope);
      return 'pushed';
    }
    if (!notes.length && current.length) {
      for (const attachment of current) port.removeAttachment({ sourceId: ANNOTATION_SOURCE_ID, itemId: attachment.item.id });
      this.pushedScopes.delete(key);
      return 'removed-stale';
    }
    if (notes.length && current.length) {
      const expected = expectedItem(store, scope);
      const fresh = expected && current.some(attachment => attachment.item.id === expected.id && attachment.item.text === expected.text);
      if (!fresh) {
        this.push(port, store, scope);
        return 'pushed';
      }
    }
    return 'noop';
  }
}
