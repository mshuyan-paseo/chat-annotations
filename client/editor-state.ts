import { scopeKey, type Anchor, type Annotation, type Scope } from '../shared/model.ts';

/** Which scope's editor modal is open, shared by pill, message rows and manual fallback. */
export type EditingState = { key: string; token: number; anchor: Anchor; note?: Annotation };

/**
 * Per-instance editor modal state. Every contribute(client) creates its own
 * controller, so parallel host instances sharing one window never overwrite
 * each other's open modal.
 */
export interface EditorController {
  openEditor(scope: Scope, anchor: Anchor, note?: Annotation): void;
  closeEditor(): void;
  getEditing(): EditingState | undefined;
  subscribeEditor(listener: () => void): () => void;
}

export function createEditorController(): EditorController {
  let editing: EditingState | undefined;
  let token = 0;
  const listeners = new Set<() => void>();
  const emit = (): void => { for (const listener of [...listeners]) listener(); };
  return {
    openEditor(scope, anchor, note) { editing = { key: scopeKey(scope), token: ++token, anchor, note }; emit(); },
    closeEditor() { editing = undefined; emit(); },
    getEditing() { return editing; },
    subscribeEditor(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
