import { scopeKey, type Anchor, type Annotation, type Scope } from '../shared/model.ts';

/** Which scope's editor modal is open, shared by pill, message rows and manual fallback. */
export type EditingState = { key: string; token: number; anchor: Anchor; note?: Annotation };

let editing: EditingState | undefined;
let token = 0;
const listeners = new Set<() => void>();
function emit(): void { for (const listener of [...listeners]) listener(); }

export function openEditor(scope: Scope, anchor: Anchor, note?: Annotation): void {
  editing = { key: scopeKey(scope), token: ++token, anchor, note };
  emit();
}
export function closeEditor(): void { editing = undefined; emit(); }
export function getEditing(): EditingState | undefined { return editing; }
export function subscribeEditor(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
