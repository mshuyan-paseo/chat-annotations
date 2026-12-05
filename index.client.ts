import { startAnnotations } from './client/web.ts';
import { startNativeAnnotations } from './client/native.tsx';
import { Platform } from 'react-native';
import type { PluginClientContext } from '@getpaseo/plugin/client';

export default function contribute(client: PluginClientContext) {
  return Platform.OS === 'web' ? startAnnotations() : startNativeAnnotations(client);
}
