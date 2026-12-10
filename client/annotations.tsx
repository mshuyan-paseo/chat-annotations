import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { useComposers, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps } from '@getpaseo/plugin/client';
import { ComposerPill, Icon, Modal, ScrollView, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { scopeKey, type Anchor, type Scope } from '../shared/model.ts';
import type { PluginRuntime } from './runtime.ts';
import type { AnnotationSession } from './sessions.ts';
import { tagComposerPane } from './web.ts';

function useSessionRevision(session: AnnotationSession): number {
  return useSyncExternalStore(session.subscribe, () => session.revision);
}

function manualAnchor(text: string): Anchor {
  const quote = text.trim();
  return { messageId: `manual-${Date.now()}`, rowId: '', start: 0, end: quote.length, quote, prefix: '', suffix: '' };
}

/**
 * Builds the composer pill entry bound to one runtime instance, mounted for
 * every visible agent tab of that host. Besides the entry button it keeps the
 * plugin drafts and the official aggregate attachment consistent in both
 * directions, and hosts the editor modal so the first annotation can be
 * created even while the pill itself stays hidden. The closure keeps parallel
 * host instances in one window fully isolated.
 */
export function createAnnotationPillItem(runtime: PluginRuntime) {
  const { editor } = runtime;

  function AnnotationPillItem(props: PluginComposerPillItemProps) {
    const scope: Scope = { serverId: props.host.id, agentId: props.agentId, workspaceId: props.workspaceId };
    const session = runtime.registry.get(scope);
    const revision = useSessionRevision(session);
    const composers = useComposers({ agentId: props.agentId });
    const composer = composers[0];
    const toast = useToast();
    const paneRef = useRef<any>(null);
    useEffect(() => { void session.load().catch(() => { /* surfaced through session.error */ }); }, [session]);
    useEffect(() => {
      if (!composer || !session.ready) return;
      try {
        const result = runtime.sync.reconcile(composer, session.store, scope);
        if (result === 'cleared-drafts') void session.clear().catch(error => toast.error(error instanceof Error ? error.message : String(error)));
      }
      catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [composer, composer?.attachments, revision, session.ready]);
    useLayoutEffect(() => {
      if (Platform.OS === 'web') tagComposerPane(paneRef.current, scope, runtime.instanceId);
    });
    const drafts = session.store.drafts(scope);
    return <View ref={paneRef} collapsable={false}>
      {drafts.length > 0 && <ComposerPill icon="MessageSquareText" label={`批注 · ${drafts.length}`} title="聊天批注" onPress={() => props.openPopover(Manager)} />}
      <EditorModal session={session} theme={props.theme} />
    </View>;
  }

  function Manager(props: PluginComposerPillPopoverProps) {
    const scope: Scope = { serverId: props.host.id, agentId: props.agentId, workspaceId: props.workspaceId };
    const session = runtime.registry.get(scope);
    useSessionRevision(session);
    const notes = session.store.drafts(scope);
    return <View style={{ gap: 12 }}>
      <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 13 }}>{notes.length} 条批注</Text>
      {notes.length > 0
        ? <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: 'row', gap: 10, paddingVertical: 4, paddingHorizontal: 2 }}>
          {notes.map(note => <Pressable key={note.id} accessibilityRole="button" accessibilityLabel={`调整批注：${note.question}`} onPress={() => { props.close(); editor.openEditor(scope, note.anchor, note); }} style={({ pressed }) => ({ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 12, backgroundColor: pressed ? props.theme.colors.surface2 : props.theme.colors.surface1, borderWidth: 1, borderColor: props.theme.colors.border })}>
            <Icon name="MessageSquareText" size={21} color={props.theme.colors.accent} />
          </Pressable>)}
        </ScrollView>
        : <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 13 }}>暂无待发送批注</Text>}
      <ManualFallback session={session} theme={props.theme} beforeOpen={props.close} />
      {!!session.error && <Text style={{ color: props.theme.colors.foreground }}>{session.error}</Text>}
    </View>;
  }

  function EditorModal({ session, theme }: { session: AnnotationSession; theme: PluginComposerPillItemProps['theme'] }) {
    const editing = useSyncExternalStore(editor.subscribeEditor, editor.getEditing);
    const current = editing?.key === scopeKey(session.scope) ? editing : undefined;
    const draft = useRef('');
    const [nonempty, setNonempty] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    useEffect(() => { draft.current = current?.note?.question ?? ''; setNonempty(!!draft.current.trim()); setError(''); }, [current]);
    const save = async () => {
      if (!current || saving) return;
      setSaving(true); setError('');
      try {
        const question = draft.current;
        if (current.note) await session.update(current.note.id, current.note.revision, question);
        else await session.add(current.anchor, question);
        const composer = runtime.client.composers({ agentId: session.scope.agentId })[0];
        if (composer) runtime.sync.push(composer, session.store, session.scope);
        editor.closeEditor();
      } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
      finally { setSaving(false); }
    };
    const remove = async () => {
      if (!current?.note || saving) return;
      setSaving(true); setError('');
      try {
        await session.remove(current.note.id, current.note.revision);
        const composer = runtime.client.composers({ agentId: session.scope.agentId })[0];
        if (composer) runtime.sync.push(composer, session.store, session.scope);
        editor.closeEditor();
      } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
      finally { setSaving(false); }
    };
    return <Modal title="批注" open={!!current} onOpenChange={open => { if (!open && !saving) editor.closeEditor(); }}>
      <Modal.Content>
        <Text style={{ color: theme.colors.foregroundMuted, borderLeftWidth: 2, borderLeftColor: theme.colors.accent, paddingLeft: 10 }} numberOfLines={6}>{current?.anchor.quote}</Text>
        <TextInput key={current?.token ?? 'closed'} accessibilityLabel="批注问题" multiline defaultValue={current?.note?.question ?? ''} onChangeText={text => { draft.current = text; setNonempty(!!text.trim()); }} editable={!saving} placeholder="针对这段内容，你想问什么？" placeholderTextColor={theme.colors.foregroundMuted}
          style={{ minHeight: 100, maxHeight: 220, color: theme.colors.foreground, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 12, textAlignVertical: 'top' }} />
        {!!error && <Text accessibilityRole="alert" style={{ color: theme.colors.foreground }}>{error}</Text>}
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 16, alignItems: 'center' }}>
          {current?.note && <Pressable disabled={saving} accessibilityRole="button" accessibilityLabel="删除批注" onPress={() => { void remove(); }}><Text style={{ color: theme.colors.foregroundMuted }}>删除</Text></Pressable>}
          <Pressable disabled={saving} accessibilityRole="button" onPress={editor.closeEditor}><Text style={{ color: theme.colors.foregroundMuted }}>取消</Text></Pressable>
          <Pressable disabled={saving || !nonempty} accessibilityRole="button" accessibilityLabel="保存批注" onPress={() => { void save(); }} style={{ backgroundColor: theme.colors.accent, paddingVertical: 10, paddingHorizontal: 16, borderRadius: 9, opacity: saving || !nonempty ? 0.5 : 1 }}>
            <Text style={{ color: theme.colors.accentForeground }}>{saving ? '保存中…' : '保存批注'}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>;
  }

  function ManualFallback({ session, theme, beforeOpen }: { session: AnnotationSession; theme: PluginComposerPillPopoverProps['theme']; beforeOpen?: () => void }) {
    const [open, setOpen] = useState(false);
    const [quote, setQuote] = useState('');
    const add = () => {
      const text = quote.trim();
      if (!text) return;
      setQuote(''); setOpen(false); beforeOpen?.();
      editor.openEditor(session.scope, manualAnchor(text));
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

  return AnnotationPillItem;
}
