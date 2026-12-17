import { Platform } from 'react-native';
import type { PluginClientContext } from '@getpaseo/plugin/client';
import { ANNOTATION_SOURCE_ID, annotationSearchRpc, AttachmentSync } from './shared/attachment.ts';
import { annotationsStateSubscription, mobileStateRpc, webDiagnosticRpc } from './shared/mobile-rpc.ts';
import { SessionRegistry } from './client/sessions.ts';
import { createInstanceId, type PluginRuntime } from './client/runtime.ts';
import { createEditorController } from './client/editor-state.ts';
import { createAnnotationPillItem } from './client/annotations.tsx';
import { registerNativeSurfaces } from './client/native.tsx';
import { createToastBridge } from './client/toast-bridge.ts';
import { startWebAnnotations } from './client/web.ts';

export default function contribute(client: PluginClientContext) {
  // One fully isolated runtime per contribute instance: the desktop app may
  // run several hosts side by side in the same window/DOM.
  const instanceId = createInstanceId();
  const sync = new AttachmentSync();
  const editor = createEditorController();
  const toast = createToastBridge();
  // Every platform reads and writes the host-persisted drafts through the same
  // RPC, and receives remote changes through the same host subscription.
  const registry = new SessionRegistry(
    request => client.rpc(mobileStateRpc, request),
    (scope, onEvent, onClosed) => {
      const handle = client.subscribe(annotationsStateSubscription, { scope }, onEvent, {
        onClosed: closed => onClosed?.(closed.error),
      });
      // A corrupt draft or a schema-rejected acknowledgement rejects `ready`;
      // the read RPC surfaces the same failure, so this only prevents an
      // unhandled rejection when the subscription itself is refused.
      handle.ready.catch(() => { /* surfaced through session.error / load() */ });
      return handle;
    },
  );
  // One report per reason per instance: a remounting pill must not spam the host
  // log, and a failed report never breaks the annotation flow (manual fallback).
  const reportedWebDiagnostics = new Set<string>();
  const runtime: PluginRuntime = {
    instanceId, client, registry, sync, editor, toast,
    reportWebDiagnostic: (reason, selectorCount, detail) => {
      if (reportedWebDiagnostics.has(reason)) return;
      reportedWebDiagnostics.add(reason);
      void client.rpc(webDiagnosticRpc, { reason, selectorCount, detail }).catch(() => { /* diagnostics are best-effort */ });
    },
  };
  const removers = [
    client.addAttachmentSource({
      id: ANNOTATION_SOURCE_ID,
      title: '聊天批注',
      icon: 'MessageSquareText',
      pickerTitle: '聊天批注',
      searchPlaceholder: '批注从聊天选区创建',
      search: annotationSearchRpc,
    }),
    client.addComposerPillItem({ id: 'annotations', title: '聊天批注', Component: createAnnotationPillItem(runtime) }),
  ];
  if (Platform.OS !== 'web') removers.push(registerNativeSurfaces(client, runtime));
  const stopWeb = startWebAnnotations(runtime);
  if (Platform.OS === 'web') {
    // Desktop/browser: the same annotation flow as the context menu, reachable
    // from Settings → Shortcuts and the Command Center without touching the host
    // context menu.
    removers.push(client.addAction({
      id: 'annotate-selection',
      title: '批注选中的聊天文字',
      icon: 'MessageSquarePlus',
      context: 'global',
      run: () => { runtime.annotateSelection?.(); },
    }));
    removers.push(client.addKeybinding({ action: 'annotate-selection', combo: 'Mod+Shift+A' }));
  }
  return () => {
    stopWeb();
    for (const remove of removers) remove();
    registry.dispose();
  };
}
