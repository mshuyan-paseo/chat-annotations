import type { PluginHandlerContext, PluginServerContext } from '@getpaseo/plugin/server';
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc, webDiagnosticRpc } from './shared/mobile-rpc.ts';
import { annotationSearchRpc } from './shared/attachment.ts';
import { MobileStorage } from './server/mobile-storage.ts';

export default function contribute(server: PluginServerContext, log: { warn(message: string): void } = console, storage = new MobileStorage()) {
  // Drafts of archived/deleted sessions are never sent: drop them on archive, and once per plugin
  // run sweep the drafts of sessions that no longer exist (archived before this version, or
  // hard-deleted). The sweep needs the host API, which only handler/hook contexts carry.
  let swept = false;
  const sweepOnce = (paseo: PluginHandlerContext['paseo']) => {
    if (swept) return;
    swept = true;
    void (async () => {
      const live = new Set<string>();
      let cursor: string | undefined;
      let complete = false;
      // Archived sessions are expected to be hidden by default; the live set here relies
      // primarily on the paginated list walking together with the `agent.archive.after`
      // hook, not on an absolute host guarantee. An incomplete walk removes nothing:
      // either the 50-page cap was hit, or the host said there is another page but
      // supplied no cursor to reach it.
      for (let page = 0; page < 50; page++) {
        const result = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) }, filter: { includeBackground: true } });
        for (const { agent } of result.entries) live.add(agent.id);
        if (!result.pageInfo.hasMore) { complete = true; break; }
        if (!result.pageInfo.nextCursor) return;
        cursor = result.pageInfo.nextCursor;
      }
      if (!complete) return;
      const removed = await storage.forgetAgents(agentId => !live.has(agentId));
      if (removed > 0) console.log(`[chat-annotations] 已清理 ${removed} 个已归档或已删除会话的批注草稿`);
    })().catch(error => {
      swept = false;
      log.warn(`[chat-annotations] 清理已结束会话的批注草稿失败：${error instanceof Error ? error.message : String(error)}`);
    });
  };
  server.addHook('agent.archive.after', async ({ agent }) => {
    await storage.forgetAgent(agent.id).catch(error => log.warn(`[chat-annotations] 清理已归档会话的批注草稿失败：${error instanceof Error ? error.message : String(error)}`));
  });
  server.handle(mobileStateRpc, async (request, context: PluginHandlerContext | undefined) => {
    if (context?.paseo?.agents?.list) sweepOnce(context.paseo);
    return storage.action(request);
  });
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
  // Web/desktop DOM-anchor degradation: the renderer console never reaches
  // `paseo plugin logs`, so the selection layer forwards a structural report
  // (reason + match count + fixed detail, never any user text).
  server.handle(webDiagnosticRpc, async report => {
    const reasonText = report.reason === 'chat-scroll-missing'
      ? '未找到聊天滚动区锚点，选区批注已降级为手动引用'
      : '聊天滚动区锚点不唯一，无法安全归属窗格，选区批注已降级为手动引用';
    log.warn(`[chat-annotations] Web 端诊断（${report.reason}，锚点匹配数 ${report.selectorCount}）：${reasonText}；${report.detail}`);
    return { ok: true as const };
  });
  // The attachment picker stays empty: annotations are created from chat selections.
  server.handle(annotationSearchRpc, async () => ({ items: [] }));
  return () => {};
}
