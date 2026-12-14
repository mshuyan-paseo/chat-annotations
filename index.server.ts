import type { PluginServerContext } from '@getpaseo/plugin/server';
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc } from './shared/mobile-rpc.ts';
import { annotationSearchRpc } from './shared/attachment.ts';
import { MobileStorage } from './server/mobile-storage.ts';

export default function contribute(server: PluginServerContext, log: { warn(message: string): void } = console, storage = new MobileStorage()) {
  server.handle(mobileStateRpc, async request => storage.action(request));
  // Real-time draft watch: one initial snapshot, then one push per actual change.
  // The async handler must return its cleanup to stay open; the cleanup is
  // idempotent because both our abort listener and the host may invoke it.
  server.handle(annotationsStateSubscription, async ({ scope }, { push, signal }) => {
    if (signal.aborted) return;
    const watch = storage.watch(scope, snapshot => {
      if (signal.aborted) return;
      void push(snapshot).catch(() => { /* subscriber went away; abort cleanup releases the watch */ });
    });
    const cleanup = () => { watch.unsubscribe(); };
    signal.addEventListener('abort', cleanup, { once: true });
    try {
      await watch.ready;
    } catch (error) {
      cleanup();
      throw error;
    }
    return cleanup;
  });
  // Renderer-side console output never reaches `paseo plugin logs`; the native
  // client forwards this one degradation so a host upgrade that breaks the
  // private selection surface is visible on the host.
  server.handle(mobileDiagnosticRpc, async report => {
    log.warn(`[chat-annotations] 手机端原生选区菜单不可用，已降级为消息批注按钮与手动引用（${report.reason}）：${report.detail}`);
    return { ok: true as const };
  });
  // The attachment picker stays empty: annotations are created from chat selections.
  server.handle(annotationSearchRpc, async () => ({ items: [] }));
  return () => {};
}
