import React, { forwardRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

// ---- fixture state: models the official composer attachment contract ----
export const controls = window.fixture = {
  calls: [], running: false,
  composers: new Map(), // agentId -> { attachments: raw composer attachments }
  listeners: new Set(),
  revision: 0,
};
window.__toastErrors = [];
window.__copied = null;
const emit = () => { controls.revision++; controls.listeners.forEach(listener => listener()); };
const useFixtureRevision = () => useSyncExternalStore(
  listener => { controls.listeners.add(listener); return () => controls.listeners.delete(listener); },
  () => controls.revision,
);
function composerState(agentId) {
  let state = controls.composers.get(agentId);
  if (!state) { state = { attachments: [] }; controls.composers.set(agentId, state); }
  return state;
}
const PLUGIN_ID = 'chat-annotations';
export function composerFor(agentId) {
  const state = composerState(agentId);
  return {
    context: 'agent',
    prompt: '',
    get attachments() {
      return state.attachments
        .filter(a => a.kind === 'plugin_resource' && a.pluginId === PLUGIN_ID)
        .map(a => ({ sourceId: a.sourceId, item: a.item }));
    },
    addAttachment({ sourceId, item }) {
      // Official semantics: an existing (pluginId, sourceId, item.id) is kept, not replaced.
      if (state.attachments.some(a => a.kind === 'plugin_resource' && a.pluginId === PLUGIN_ID && a.sourceId === sourceId && a.item.id === item.id)) return;
      state.attachments = [...state.attachments, { kind: 'plugin_resource', pluginId: PLUGIN_ID, sourceId, sourceTitle: '聊天批注', sourceIcon: 'MessageSquareText', item }];
      emit();
    },
    removeAttachment({ sourceId, itemId }) {
      state.attachments = state.attachments.filter(a => !(a.kind === 'plugin_resource' && a.pluginId === PLUGIN_ID && a.sourceId === sourceId && a.item.id === itemId));
      emit();
    },
  };
}
controls.attachmentCount = agentId => composerState(agentId).attachments.filter(a => a.kind === 'plugin_resource').length;
controls.attachmentItems = agentId => composerState(agentId).attachments.filter(a => a.kind === 'plugin_resource').map(a => a.item);
// Simulates the user removing the attachment pill from the composer.
controls.removePluginAttachment = agentId => {
  const state = composerState(agentId);
  const item = state.attachments.find(a => a.kind === 'plugin_resource');
  if (item) { state.attachments = state.attachments.filter(a => a !== item); emit(); }
};

// ---- SDK doubles (aliased over @getpaseo/plugin, /client, /client/ui, react-native) ----
export const Platform = { OS: 'web', Version: 'test' };
export const useComposers = selector => { useFixtureRevision(); return [composerFor(selector.agentId ?? 'a1')]; };
export const useAgent = (id, selector) => selector({ workspaceId: 'w1' });
const flat = style => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : typeof style === 'function' ? flat(style({ pressed: false })) : typeof style === 'object' ? style : {};
export const View = forwardRef(function View({ children, style, ...rest }, ref) {
  return <div ref={ref} style={flat(style)} aria-label={rest.accessibilityLabel} role={rest.accessibilityRole}>{children}</div>;
});
export const Text = ({ children, style }) => <span style={flat(style)}>{children}</span>;
export const Pressable = ({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole }) => (
  <div role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} onClick={disabled ? undefined : onPress} style={flat(style)}>{children}</div>
);
export const ComposerPill = ({ label, title, onPress }) => <button aria-label={title ?? label} onClick={onPress}>{label}</button>;
export const Icon = ({ name }) => <span data-icon={name} />;
export const Markdown = ({ children }) => <div data-markdown="true">{children}</div>;
export const ScrollView = ({ children }) => <div style={{ display: 'flex', overflowX: 'auto' }}>{children}</div>;
export const useToast = () => ({ show() {}, error(message) { window.__toastErrors.push(message); } });
export const copyText = async text => { window.__copied = text; };
export const Modal = ({ open, title, children }) => open ? createPortal(<div role="dialog" aria-label={title}>{children}</div>, document.body) : null;
Modal.Content = ({ children }) => <div>{children}</div>;
export const TextInput = ({ accessibilityLabel, defaultValue, value, onChangeText, placeholder, editable }) => (
  <textarea aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false}
    {...(value !== undefined ? { value } : { defaultValue })}
    onChange={event => onChangeText(event.target.value)} />
);
export const defineRpc = contract => contract;
export const PluginAttachmentSearchPayloadSchema = { safeParse: value => ({ success: true, data: value }) };

// ---- host double: registrations + pill rendering ----
const pillItems = [];
const attachmentSources = [];
export const theme = { colors: Object.fromEntries(['foreground', 'foregroundMuted', 'border', 'accent', 'accentForeground', 'surface0', 'surface1', 'surface2'].map(key => [key, '#444'])) };
export const layout = { compact: false, platform: 'web' };
export const client = {
  rpc: async contract => { if (contract.name === 'chat-annotations.search') return { items: [] }; throw new Error('unexpected rpc ' + contract.name); },
  addAttachmentSource(source) { attachmentSources.push(source); return () => { const i = attachmentSources.indexOf(source); if (i >= 0) attachmentSources.splice(i, 1); }; },
  addComposerPillItem(item) { pillItems.push(item); emit(); return () => { const i = pillItems.indexOf(item); if (i >= 0) pillItems.splice(i, 1); emit(); }; },
  composers(selector) { return [composerFor(selector.agentId ?? 'a1')]; },
};
controls.attachmentSources = attachmentSources;
export function PillHost({ agentId }) {
  useFixtureRevision();
  const [popover, setPopover] = useState(null);
  const props = { host: { id: 's1', label: 'Test host' }, workspaceId: 'w1', agentId, theme, layout, openScreen() {}, openPopover: Content => setPopover(() => Content) };
  const PopoverContent = popover;
  return <>
    {pillItems.map(item => <item.Component key={item.id} {...props} />)}
    {PopoverContent && createPortal(<div data-ca-popover="true"><PopoverContent {...props} close={() => setPopover(null)} /></div>, document.body)}
  </>;
}
