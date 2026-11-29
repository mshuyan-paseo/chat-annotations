import type { PluginServerContext } from '@getpaseo/plugin/server';
import { mobileStateRpc, mobileStatusRpc } from './shared/mobile-rpc.ts';
import { MobileStorage } from './server/mobile-storage.ts';

export default function contribute(server: PluginServerContext) {
  const storage = new MobileStorage();
  server.handle(mobileStateRpc, async request => ({ raw: await storage.action(request) }));
  server.handle(mobileStatusRpc, request => { console.info('annotation-client', JSON.stringify(request)); return {}; });
  return () => {};
}
