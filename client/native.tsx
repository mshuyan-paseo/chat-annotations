import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from 'react';
import { Alert, AppState, Platform, Pressable, Text, View } from 'react-native';
import type { PluginClientContext, PluginButtonRegistration, PluginTimelineItemProps, PluginButtonContentProps, PluginButtonIconProps, PluginScreenProps } from '@getpaseo/plugin/client';
import { useAgent } from '@getpaseo/plugin/client';
import * as UI from '@getpaseo/plugin/client/ui';
import { Icon, Modal, TextInput, ScrollView, useToast } from '@getpaseo/plugin/client/react-native';
import { z } from 'zod';
import { mobileStateRpc, mobileStatusRpc } from '../shared/mobile-rpc.ts';
import { scopeKey, type Scope, type Anchor, type Annotation } from '../shared/model.ts';
import { NativeSession } from './native-session.ts';
import {
  createSelectionHostPatch,
  findNativeHost,
  messageNativeFibers,
  originalNativeMessages,
  patchNativeSend,
  nativeSendInstances,
  selectionMenuHost,
  setNativeAnnotationPresence,
  setNativePillVisible,
  type NativeFiber,
  type SelectionHostPatch,
} from './native-adapter.ts';

const messageSchema = z.object({ messageId: z.string(), text: z.string() });
type MessageData = z.infer<typeof messageSchema>;
const Markdown = (UI as unknown as { Markdown?: ComponentType<{ children: string }> }).Markdown;
export function reportAnnotationClient(client: PluginClientContext, stage = 'loaded', menus?: number, sendBound?: boolean, scope?: Pick<Scope, 'agentId' | 'workspaceId'>) {
  void client.rpc(mobileStatusRpc, { platform: Platform.OS, osVersion: String(Platform.Version), markdown: !!Markdown, stage, menus, sendBound, ...scope }).catch(() => {});
}

/** Runtime-only native adaptation, activated exclusively in the official native client. */
export function startNativeAnnotations(client: PluginClientContext): () => void {
  if (Platform.OS === 'web') return () => {};
  reportAnnotationClient(client);
  const sessions = new Map<string, NativeSession>(), probes = new Map<string, Set<any>>();
  const pills = new Map<string, PluginButtonRegistration>(), sends = new Map<any, () => void>();
  const pillVisibility = new Map<string, boolean>();
  const pillLabels = new Map<string, string>();
  const bootstraps = new Map<string, PluginButtonRegistration>();
  const removers: (() => void | Promise<void>)[] = [], listeners = new Set<() => void>();
  let revision = 0, disposed = false, active = AppState.currentState !== 'background';
  let timelineReported = false, messageReported = false;
  let editorToken = 0;
  let editing: { key: string; token: number; anchor: Anchor; note?: Annotation } | undefined;
  let notify = (message: string) => { console.warn('[chat-annotations mobile]', message); };
  function emit() {
    if (disposed) return;
    revision++;
    for (const [key, registration] of pills) {
      const session = sessions.get(key)!;
      const label = `批注 · ${session.store.drafts(session.scope).length}`;
      const visible = session.store.drafts(session.scope).length > 0 || editing?.key === key;
      if (pillLabels.get(key) !== label) { pillLabels.set(key, label); registration.update({ label }); }
      if (visible && pillVisibility.get(key) === false) { pillVisibility.set(key, true); registration.update({ visible: true }); }
    }
    listeners.forEach(listener => listener());
  }
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  function useRevision() { useSyncExternalStore(subscribe, () => revision); }
  function report(error: unknown) { notify(error instanceof Error ? error.message : String(error)); }
  function openEditor(session: NativeSession, anchor: Anchor, note?: Annotation) {
    const key = scopeKey(session.scope), registration = pills.get(key);
    if (registration) setPublicPillVisibility(key, registration, true);
    editing = { key, token: ++editorToken, anchor, note };
    emit();
  }
  function closeEditor() { editing = undefined; emit(); }
  function setPublicPillVisibility(key: string, registration: PluginButtonRegistration, visible: boolean) {
    if (pillVisibility.get(key) === visible) return;
    pillVisibility.set(key, visible);
    registration.update({ visible });
  }
  function manualAnchor(text: string): Anchor {
    const quote = text.trim();
    return { messageId: `manual-${Date.now()}-${editorToken}`, rowId: '', start: 0, end: quote.length, quote, prefix: '', suffix: '' };
  }

  type SessionCoordinator = {
    scope: Scope;
    session: NativeSession;
    pillProbes: Set<any>;
    messageProbes: Map<any, string>;
    patchedHosts: Map<object, SelectionHostPatch>;
    timer?: ReturnType<typeof setInterval>;
    ensureTimer: () => void;
    reconcileEmpty: () => void;
    scan: () => void;
    dispose: () => void;
  };
  const coordinators = new Map<string, SessionCoordinator>();

  function coordinatorFor(scope: Scope, session: NativeSession): SessionCoordinator {
    const key = scopeKey(scope);
    let coordinator = coordinators.get(key);
    if (coordinator) return coordinator;
    const pillProbes = new Set<any>();
    const messageProbes = new Map<any, string>();
    const patchedHosts = new Map<object, SelectionHostPatch>();

    const syncPillVisibility = () => {
      const registration = pills.get(key);
      if (!registration) return;
      const hasDrafts = session.store.drafts(scope).length > 0;
      for (const view of pillProbes) {
        if (hasDrafts) {
          setPublicPillVisibility(key, registration, true);
          setNativePillVisible(view, true);
        } else if (!setNativePillVisible(view, false)) {
          setPublicPillVisibility(key, registration, false);
        }
      }
    };

    const cleanupAllPatches = (silent: boolean) => {
      patchedHosts.forEach(patch => patch.cleanup());
      patchedHosts.clear();
      if (!silent && session.menuViews !== 0) {
        session.menuViews = 0;
        emit();
      }
    };

    const scan = () => {
      if (disposed || !active) return;
      const desired = new Map<object, { fiber: NativeFiber; messageId: string }>();
      for (const [view, messageId] of messageProbes) {
        for (const fiber of messageNativeFibers(view)) {
          const host = selectionMenuHost(fiber);
          if (host && !desired.has(host.key)) desired.set(host.key, { fiber, messageId });
        }
      }
      const rootProbe = pillProbes.values().next().value ?? messageProbes.keys().next().value;
      if (rootProbe) {
        for (const { fiber, messageId } of originalNativeMessages(rootProbe, scope)) {
          const host = selectionMenuHost(fiber);
          if (host && !desired.has(host.key)) desired.set(host.key, { fiber, messageId });
        }
      }

      for (const [hostKey, patch] of patchedHosts) {
        if (!desired.has(hostKey)) {
          patch.cleanup();
          patchedHosts.delete(hostKey);
        }
      }

      for (const [hostKey, { fiber, messageId }] of desired) {
        const onSelect = (selected: Omit<Anchor, 'messageId' | 'rowId'>) => {
          reportAnnotationClient(client, 'selection-item-pressed', patchedHosts.size, session.nativeSendBound, scope);
          openEditor(session, { ...selected, messageId, rowId: '' });
        };
        const existing = patchedHosts.get(hostKey);
        if (existing) {
          if (!existing.sync(fiber, onSelect)) {
            existing.cleanup();
            patchedHosts.delete(hostKey);
            const replacement = createSelectionHostPatch(fiber, onSelect);
            if (replacement) patchedHosts.set(hostKey, replacement);
          }
        } else {
          const created = createSelectionHostPatch(fiber, onSelect);
          if (created) patchedHosts.set(hostKey, created);
        }
      }

      const count = patchedHosts.size;
      if (session.menuViews !== count) {
        session.menuViews = count;
        emit();
        reportAnnotationClient(client, 'selection-adapter', count, session.nativeSendBound, scope);
      }
      syncPillVisibility();
    };

    const ensureTimer = () => {
      if (disposed || coordinator!.timer || (!pillProbes.size && !messageProbes.size)) return;
      coordinator!.timer = setInterval(scan, 1000);
    };

    const reconcileEmpty = () => {
      if (pillProbes.size || messageProbes.size) {
        scan();
        return;
      }
      if (coordinator!.timer) {
        clearInterval(coordinator!.timer);
        coordinator!.timer = undefined;
      }
      cleanupAllPatches(false);
    };

    const disposeCoordinator = () => {
      if (coordinator!.timer) {
        clearInterval(coordinator!.timer);
        coordinator!.timer = undefined;
      }
      cleanupAllPatches(true);
      pillProbes.clear();
      messageProbes.clear();
    };

    coordinator = {
      scope,
      session,
      pillProbes,
      messageProbes,
      patchedHosts,
      ensureTimer,
      reconcileEmpty,
      scan,
      dispose: disposeCoordinator,
    };
    coordinators.set(key, coordinator);
    return coordinator;
  }

  function sessionFor(scope: Scope): NativeSession {
    const key = scopeKey(scope);
    let session = sessions.get(key);
    if (!session) {
      session = new NativeSession(scope, input => client.rpc(mobileStateRpc, input), () => {
        for (const probe of probes.get(key) ?? []) { const host = findNativeHost(probe, scope); if (host) return host; }
      }, emit, message => notify(message));
      sessions.set(key, session);
      const captured = session;
      const coordinator = coordinatorFor(scope, captured);
      let registration!: PluginButtonRegistration;
      function PillIcon(props: PluginButtonIconProps) {
        useRevision(); const ref = useRef<any>(null), adapterReady = useRef(false);
        // visible:false unmounts this probe and the editor. Collapse the native
        // trigger instead so the first annotation can still be created from text.
        useLayoutEffect(() => {
          if (!adapterReady.current) return;
          if (captured.store.drafts(scope).length > 0) {
            setPublicPillVisibility(key, registration, true);
            setNativePillVisible(ref.current, true);
          } else if (!setNativePillVisible(ref.current, false)) {
            setPublicPillVisibility(key, registration, false);
          }
        });
        useEffect(() => {
          const view = ref.current;
          reportAnnotationClient(client, view ? 'pill-probe-mounted' : 'pill-probe-missing', undefined, undefined, scope);
          if (!view) return;
          adapterReady.current = true;
          const set = probes.get(key) ?? new Set(); set.add(view); probes.set(key, set);
          coordinator.pillProbes.add(view);
          void captured.load().catch(report);
          coordinator.ensureTimer();
          coordinator.scan();
          return () => {
            adapterReady.current = false;
            coordinator.pillProbes.delete(view);
            set.delete(view);
            coordinator.reconcileEmpty();
          };
        }, []);
        return <View ref={ref} collapsable={false}><Icon name="MessageSquareText" size={props.size} color={props.color} /><Editor session={captured} theme={props.theme} /></View>;
      }
      function Content(props: PluginButtonContentProps) { return <Manager session={captured} {...props} />; }
      registration = client.addComposerPill({ id: 'annotations', workspaceId: scope.workspaceId, agentId: scope.agentId,
        button: { title: '聊天批注', label: '批注 · 0', icon: PillIcon, behavior: { kind: 'popover', Content } } });
      pills.set(key, registration);
      pillVisibility.set(key, true);
      pillLabels.set(key, '批注 · 0');
    }
    const target = `${scope.workspaceId}:${scope.agentId}`;
    bootstraps.get(target)?.remove(); bootstraps.delete(target);
    return session;
  }
  function bindSend(session: NativeSession) {
    const host = session.host(), candidates = host ? nativeSendInstances(host, new Set(sends.keys())) : [];
    if (host) setNativeAnnotationPresence(host, !!session.store.drafts(session.scope).length);
    for (const instance of candidates) if (!sends.has(instance)) {
      const cleanup = patchNativeSend(instance, () => {
        const currentHost = session.host();
        if (!currentHost || !nativeSendInstances(currentHost, new Set(sends.keys())).includes(instance)) return false;
        if (!session.ready) { notify('批注正在加载，请稍后。'); return true; }
        if (!session.store.drafts(session.scope).length && !session.store.pending(session.scope)) return false;
        void session.submit().catch(report); return true;
      }); sends.set(instance, cleanup);
    }
    if (session.nativeSendBound !== !!candidates.length) { session.nativeSendBound = !!candidates.length; emit(); reportAnnotationClient(client, 'send-adapter', session.menuViews, !!candidates.length, session.scope); }
  }
  function Editor({ session, theme }: { session: NativeSession; theme: PluginScreenProps['theme'] }) {
    useRevision();
    const current = editing?.key === scopeKey(session.scope) ? editing : undefined;
    const draft = useRef('');
    const [nonempty, setNonempty] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('');
    const toast = useToast();
    useEffect(() => { notify = message => toast.show(message); }, [toast]);
    useEffect(() => { draft.current = current?.note?.question ?? ''; setNonempty(!!draft.current.trim()); setError(''); }, [current]);
    const save = async () => {
      if (!current || saving) return;
      setSaving(true); setError('');
      try {
        const question = draft.current;
        if (current.note) await session.request({ op: 'update', scope: session.scope, id: current.note.id, revision: current.note.revision, question });
        else await session.request({ op: 'add', scope: session.scope, anchor: current.anchor, question });
        closeEditor();
      } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
      finally { setSaving(false); }
    };
    return <Modal title="批注" open={!!current} onOpenChange={open => { if (!open && !saving) closeEditor(); }}>
      <Modal.Content>
        <Text style={{ color: theme.colors.foregroundMuted, borderLeftWidth: 2, borderLeftColor: theme.colors.accent, paddingLeft: 10 }} numberOfLines={5}>{current?.anchor.quote}</Text>
        <TextInput key={current?.token ?? 'closed'} accessibilityLabel="批注问题" multiline defaultValue={current?.note?.question ?? ''} onChangeText={text => { draft.current = text; setNonempty(!!text.trim()); }} editable={!saving} placeholder="针对这段内容，你想问什么？" placeholderTextColor={theme.colors.foregroundMuted}
          style={{ minHeight: 100, maxHeight: 220, color: theme.colors.foreground, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 12, textAlignVertical: 'top' }} />
        {!!error && <Text accessibilityRole="alert" style={{ color: theme.colors.foreground }}>{error}</Text>}
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 16, alignItems: 'center' }}>
          {current?.note && <Pressable disabled={saving} accessibilityRole="button" accessibilityLabel="删除批注" onPress={() => {
            if (!current.note) return;
            setSaving(true); void session.request({ op: 'remove', scope: session.scope, id: current.note.id, revision: current.note.revision }).then(closeEditor, report).finally(() => setSaving(false));
          }}><Text style={{ color: theme.colors.foregroundMuted }}>删除</Text></Pressable>}
          <Pressable disabled={saving} accessibilityRole="button" onPress={closeEditor}><Text style={{ color: theme.colors.foregroundMuted }}>取消</Text></Pressable>
          <Pressable disabled={saving || !nonempty} accessibilityRole="button" accessibilityLabel="保存批注" onPress={() => { void save(); }} style={{ backgroundColor: theme.colors.accent, paddingVertical: 10, paddingHorizontal: 16, borderRadius: 9, opacity: saving || !nonempty ? 0.5 : 1 }}>
            <Text style={{ color: theme.colors.accentForeground }}>{saving ? '保存中…' : '保存批注'}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>;
  }
  function ManualFallback({ session, theme, beforeOpen }: { session: NativeSession; theme: PluginScreenProps['theme']; beforeOpen?: () => void }) {
    const [open, setOpen] = useState(false), [quote, setQuote] = useState('');
    const add = () => {
      const text = quote.trim();
      if (!text) return;
      setQuote(''); setOpen(false); beforeOpen?.();
      openEditor(session, manualAnchor(text));
    };
    return <View style={{ gap: 8 }}>
      <Pressable accessibilityRole="button" accessibilityLabel="手动引用" onPress={() => setOpen(value => !value)} style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 8, paddingHorizontal: 10, borderRadius: 9, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border }}>
        <Icon name="ClipboardPaste" size={16} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foreground }}>手动引用</Text>
      </Pressable>
      {open && <View style={{ gap: 8 }}>
        <TextInput accessibilityLabel="手动批注引用内容" multiline value={quote} onChangeText={setQuote} placeholder="粘贴或输入要批注的内容" placeholderTextColor={theme.colors.foregroundMuted}
          style={{ minHeight: 84, maxHeight: 180, color: theme.colors.foreground, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 10, textAlignVertical: 'top' }} />
        <Pressable accessibilityRole="button" accessibilityLabel="添加手动引用的批注" disabled={!quote.trim()} onPress={add} style={{ alignSelf: 'flex-end', paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: theme.colors.accent, opacity: quote.trim() ? 1 : 0.5 }}>
          <Text style={{ color: theme.colors.accentForeground }}>添加引用</Text>
        </Pressable>
      </View>}
    </View>;
  }
  function Manager({ session, theme, close }: PluginButtonContentProps & { session: NativeSession }) {
    useRevision();
    const notes = session.store.drafts(session.scope), pending = session.store.pending(session.scope);
    return <View style={{ gap: 12 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{notes.length} 条批注</Text>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: 'row', gap: 10, paddingVertical: 4, paddingHorizontal: 2 }}>
        {notes.map(note => <Pressable key={note.id} accessibilityRole="button" accessibilityLabel={`调整批注：${note.question}`} onPress={() => { close(); openEditor(session, note.anchor, note); }} style={({ pressed }) => ({ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 12, backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border })}>
          <Icon name="MessageSquareText" size={21} color={theme.colors.accent} />
        </Pressable>)}
      </ScrollView>
      {!notes.length && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>暂无待发送批注</Text>}
      <ManualFallback session={session} theme={theme} beforeOpen={close} />
      {!!session.error && <Text style={{ color: theme.colors.foreground }}>{session.error}</Text>}
      {!!pending && <>
        <Text style={{ color: theme.colors.foregroundMuted }}>{pending.state === 'queued' ? '已加入消息队列，等待发送确认。' : pending.state === 'sending' ? '正在等待发送确认。' : '发送结果待核实，批注已保留。'}</Text>
        <Pressable accessibilityRole="button" onPress={() => { void session.recover().catch(report); }}><Text style={{ color: theme.colors.accent }}>核实发送结果</Text></Pressable>
        <Pressable accessibilityRole="button" onPress={() => Alert.alert('恢复待发送', '请先检查聊天记录和消息队列。确认本次消息未发送且不在队列中，才恢复待发送。', [
          { text: '取消', style: 'cancel' }, { text: '确认未发送并恢复', onPress: () => { void session.request({ op: 'finish', scope: session.scope, id: pending.id, state: 'failed' }).catch(report); } },
        ])}><Text style={{ color: theme.colors.foregroundMuted }}>恢复待发送</Text></Pressable>
      </>}
    </View>;
  }
  function Message(props: PluginTimelineItemProps<MessageData>) {
    const workspaceId = useAgent(props.agentId, agent => agent.workspaceId), ref = useRef<any>(null), toast = useToast();
    const scope: Scope = { serverId: props.host.id, agentId: props.agentId, workspaceId: workspaceId ?? '' }, key = scopeKey(scope);
    const noteSignature = useSyncExternalStore(subscribe, () => {
      const session = sessions.get(key);
      if (!session || !workspaceId) return '';
      return session.store
        .list(scope)
        .filter(note => note.anchor.messageId === props.item.data.messageId)
        .map(note => `${note.id}:${note.revision}:${note.state}`)
        .join(',');
    });
    const notes = useMemo(() => {
      if (!noteSignature || !workspaceId) return [];
      const session = sessions.get(key);
      return session?.store.list(scope).filter(note => note.anchor.messageId === props.item.data.messageId) ?? [];
    }, [noteSignature, key, workspaceId, props.item.data.messageId]);
    useEffect(() => {
      if (!messageReported) { messageReported = true; reportAnnotationClient(client, workspaceId ? 'message-mounted' : 'message-awaiting-workspace', undefined, undefined, scope); }
      if (!workspaceId) return;
      notify = message => toast.show(message);
      const session = sessionFor(scope), view = ref.current; if (!view) return;
      const set = probes.get(key) ?? new Set(); set.add(view); probes.set(key, set);
      const coordinator = coordinatorFor(scope, session);
      coordinator.messageProbes.set(view, props.item.data.messageId);
      void session.load().catch(report);
      coordinator.ensureTimer();
      coordinator.scan();
      return () => {
        coordinator.messageProbes.delete(view);
        set.delete(view);
        coordinator.reconcileEmpty();
      };
    }, [key, workspaceId]);
    useEffect(() => {
      if (!workspaceId || !ref.current) return;
      const coordinator = coordinators.get(key);
      if (!coordinator) return;
      coordinator.messageProbes.set(ref.current, props.item.data.messageId);
      coordinator.scan();
    }, [key, workspaceId, props.item.data.messageId, props.item.data.text]);
    const session = sessions.get(key);
    return <View ref={ref} collapsable={false} onTouchStart={() => { if (workspaceId) coordinators.get(key)?.scan(); }} style={{ gap: 6 }}>
      {Markdown ? <Markdown>{props.item.data.text}</Markdown> : <Text selectable style={{ color: props.theme.colors.foreground }}>{props.item.data.text}</Text>}
      {!!notes.length && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{notes.map(note => <Pressable key={note.id} accessibilityRole="button" accessibilityLabel={`打开批注：${note.question}`} onPress={() => { if (session) openEditor(session, note.anchor, note); }} style={{ padding: 5, borderRadius: 7, backgroundColor: props.theme.colors.surface1 }}>
        <Icon name="MessageSquareText" size={16} color={props.theme.colors.accent} />
      </Pressable>)}</View>}
    </View>;
  }
  function Status({ theme }: PluginScreenProps) {
    useRevision();
    return <View style={{ padding: 20, gap: 14 }}>
      <Text style={{ color: theme.colors.foreground }}>手机批注试用状态</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>{Markdown ? '消息组件已提供，等待原聊天消息挂载。' : '当前 App 未提供插件 Markdown 组件，原聊天保持默认显示。'}</Text>
      {[...sessions.values()].map(session => <View key={scopeKey(session.scope)} style={{ padding: 12, gap: 6, backgroundColor: theme.colors.surface1, borderRadius: 10 }}>
        <Text style={{ color: theme.colors.foreground }}>会话 {session.scope.agentId.slice(0, 8)}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>草稿：{session.store.drafts(session.scope).length}；原生选区视图：{session.menuViews}；原输入框：{session.host() ? '已连接' : '未连接'}；发送按钮：{session.nativeSendBound ? '已连接' : '等待可用按钮'}</Text>
        {!!session.error && <Text style={{ color: theme.colors.foreground }}>{session.error}</Text>}
        <Pressable accessibilityRole="button" onPress={() => { void session.request({ op: 'read', scope: session.scope }).catch(report); }}><Text style={{ color: theme.colors.accent }}>刷新批注</Text></Pressable>
      </View>)}
    </View>;
  }
  function ManualScreen({ theme }: PluginScreenProps) {
    useRevision();
    return <View style={{ padding: 20, gap: 14 }}>
      {[...sessions.values()].map(session => <View key={scopeKey(session.scope)} style={{ padding: 12, gap: 8, backgroundColor: theme.colors.surface1, borderRadius: 10 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{session.scope.agentId.slice(0, 8)}</Text>
        <ManualFallback session={session} theme={theme} />
      </View>)}
    </View>;
  }
  removers.push(client.addScreen({ id: 'mobile-status', title: '批注适配状态', Component: Status }));
  removers.push(client.addScreen({ id: 'manual-annotation', title: '手动添加批注', Component: ManualScreen }));
  removers.push(client.addCommandCenterItem({ id: 'mobile-status', title: '批注适配状态', icon: 'MessageSquareText', context: 'global', onSelect: ({ openScreen }) => openScreen({ screenId: 'mobile-status' }) }));
  removers.push(client.addCommandCenterItem({ id: 'manual-annotation', title: '手动添加批注', icon: 'MessageSquarePlus', context: 'global', onSelect: ({ openScreen }) => openScreen({ screenId: 'manual-annotation' }) }));
  // Bootstrap from the public agent directory so native probes also work on
  // historical replies that have no provider messageId and retain the host renderer.
  let refreshingAgents = false;
  const refreshAgents = async () => {
    if (disposed || !active || refreshingAgents) return;
    refreshingAgents = true;
    try {
      const response = await client.paseo.agents.list({ page: { limit: 100 } });
      if (disposed) return;
      for (const { agent } of response.entries) {
        const workspaceId = agent.workspaceId;
        const target = `${agent.workspaceId}:${agent.id}`;
        if ([...sessions.values()].some(session => session.scope.agentId === agent.id)) { bootstraps.get(target)?.remove(); bootstraps.delete(target); continue; }
        if (agent.archivedAt || !workspaceId || bootstraps.has(target)) continue;
        let registration: PluginButtonRegistration;
        function Bootstrap(props: PluginButtonIconProps) {
          useEffect(() => {
            if (disposed) return;
            sessionFor({ serverId: props.host.id, workspaceId: workspaceId!, agentId: agent.id });
            registration.remove(); bootstraps.delete(target);
          }, []);
          return <Icon name="MessageSquareText" size={props.size} color={props.color} />;
        }
        registration = client.addComposerPill({ id: 'annotations-bootstrap', workspaceId, agentId: agent.id,
          button: { title: '聊天批注', label: '批注', icon: Bootstrap, behavior: { kind: 'action', onPress: () => {} } } });
        bootstraps.set(target, registration);
      }
    } catch (e) { report(e); }
    finally { refreshingAgents = false; }
  };
  void refreshAgents(); const agentTimer = setInterval(() => { void refreshAgents(); }, 10000);
  if (Markdown) {
    removers.push(client.addTimelineRenderer({ kind: 'native-annotations', version: 1, schema: messageSchema, Component: Message }));
    removers.push(client.addTimelineTransformer({ id: 'native-annotations', query: { itemType: 'assistant_message' }, transform: ({ item }) => {
      if (!timelineReported) { timelineReported = true; reportAnnotationClient(client, item.messageId ? 'timeline-has-message-id' : 'timeline-no-message-id'); }
      if (!item.messageId) return;
      return { items: [{ type: 'plugin', kind: 'native-annotations', version: 1, data: { messageId: item.messageId, text: item.text } }] };
    } }));
  }
  const appState = AppState.addEventListener('change', state => {
    active = state !== 'background';
    if (state === 'active') coordinators.forEach(coordinator => { if (coordinator.pillProbes.size || coordinator.messageProbes.size) coordinator.scan(); });
  });
  const timer = setInterval(() => {
    if (disposed || !active) return;
    try { sessions.forEach(session => { bindSend(session); session.expirePending(); }); } catch (e) { report(e); }
  }, 400);
  return () => {
    disposed = true; editing = undefined;
    clearInterval(timer); appState.remove();
    clearInterval(agentTimer); bootstraps.forEach(pill => pill.remove());
    coordinators.forEach(coordinator => coordinator.dispose()); coordinators.clear();
    sends.forEach(remove => remove()); sessions.forEach(session => session.dispose()); pills.forEach(pill => pill.remove());
    removers.forEach(remove => { void remove(); }); pillVisibility.clear(); listeners.clear();
  };
}
