import { startAnnotations } from './client/web.ts';
import { startNativeAnnotations, reportAnnotationClient } from './client/native.tsx';
import { Platform } from 'react-native';
import type { PluginClientContext } from '@getpaseo/plugin/client';

export default function contribute(client: PluginClientContext) {
  if (Platform.OS === 'web') reportAnnotationClient(client);
  return Platform.OS === 'web' ? startAnnotations() : startNativeAnnotations(client);
}
