import { Platform } from 'react-native';
import type { PluginClientContext } from '@getpaseo/plugin/client';
import { ANNOTATION_SOURCE_ID, annotationSearchRpc, AttachmentSync } from './shared/attachment.ts';
import { mobileStateRpc } from './shared/mobile-rpc.ts';
import { SessionRegistry } from './client/sessions.ts';
import { setRuntime } from './client/runtime.ts';
import { AnnotationPillItem } from './client/annotations.tsx';
import { registerNativeSurfaces } from './client/native.tsx';
import { createWebPersistence, startWebAnnotations } from './client/web.ts';

export default function contribute(client: PluginClientContext) {
  const sync = new AttachmentSync();
  const registry = Platform.OS === 'web'
    ? new SessionRegistry('web', undefined, createWebPersistence())
    : new SessionRegistry('native', request => client.rpc(mobileStateRpc, request));
  setRuntime({ client, registry, sync });
  const removers = [
    client.addAttachmentSource({
      id: ANNOTATION_SOURCE_ID,
      title: '聊天批注',
      icon: 'MessageSquareText',
      pickerTitle: '聊天批注',
      searchPlaceholder: '批注从聊天选区创建',
      search: annotationSearchRpc,
    }),
    client.addComposerPillItem({ id: 'annotations', title: '聊天批注', Component: AnnotationPillItem }),
  ];
  if (Platform.OS !== 'web') removers.push(registerNativeSurfaces(client));
  const stopWeb = startWebAnnotations();
  return () => {
    stopWeb();
    for (const remove of removers) remove();
    registry.dispose();
    setRuntime(undefined);
  };
}
