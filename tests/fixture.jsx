import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { startAnnotations } from '../client/web.ts';
const controls = window.fixture = { calls: [], queue: [], history: [], mode: 'accept', running: false, behavior: 'queue' };
const client = {
  async sendAgentMessage(agentId, text, options) {
    controls.calls.push({ agentId, text, options });
    if (controls.mode === 'reject') throw new Error('Connection closed before acknowledgment');
    if (controls.mode === 'defer') await new Promise(resolve => { controls.ack = resolve; });
    controls.history.push({ item: { type: 'user_message', text } });
    return { accepted: true };
  },
  async fetchAgentTimeline(agentId, options) {
    if (options.projection !== 'projected' || !['tail', 'before'].includes(options.direction)) throw Error('invalid timeline request');
    if (options.direction === 'tail' && controls.paginate) return { entries: [], hasOlder: true, startCursor: { epoch: 'e1', seq: 101 } };
    if (options.direction === 'before' && options.cursor?.seq !== 101) throw Error('invalid cursor');
    return { entries: controls.history, hasOlder: false };
  },
};
window.fixtureClient = client;
window.fixtureOriginalSend = client.sendAgentMessage;
window.paseoDesktop = {};
function SubmitButtonRenderer({ kind, onDefaultSendAction }) {
  if (kind === 'voice') return <button aria-label="Start voice" onClick={() => { controls.voiceClicks = (controls.voiceClicks ?? 0) + 1; }}>◉</button>;
  return <button aria-label="Send message" onClick={onDefaultSendAction}>↑</button>;
}
function VoiceAction({ kind, onDefaultSendAction }) { return <button aria-label="Voice input" onClick={() => { controls.voiceClicks = (controls.voiceClicks ?? 0) + 1; }}>◉</button>; }
function MessageInput(props) {
  const [hasLiveText, setHasLiveText] = useState(!!props.value.trim());
  const presence = useRef(hasLiveText), root = useRef(null);
  useEffect(() => {
    const next = !!props.value.trim();
    if (presence.current !== next) { presence.current = next; setHasLiveText(next); }
  }, [props.value]);
  const send = () => props.onSubmit({ text: props.value, attachments: props.attachments, forceSend: controls.running || undefined });
  return <div ref={root} data-testid="message-input-root" className="composer">
    <textarea data-composer-input="true" value={props.value} onChange={e => props.onChangeText(e.target.value)} onKeyDown={e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
    }} />
    <div className="actions"><span>附件：example.png</span><VoiceAction kind="voice" onDefaultSendAction={send} /><SubmitButtonRenderer kind={hasLiveText || props.attachments.length ? 'send' : 'voice'} onDefaultSendAction={send} /></div>
  </div>;
}
function Composer({ serverId, workspaceId, agentId, client }) {
  const [value, change] = useState(''); const [busy, setBusy] = useState(false);
  const attachments = controls.includeAttachment === false ? [] : [{ type: 'image', data: 'original-image', mimeType: 'image/png' }];
  const onSubmit = payload => {
    change(''); setBusy(true);
    void client.sendAgentMessage(agentId, payload.text, { attachments, activeTurnBehavior: 'steer' }).catch(() => change(payload.text)).finally(() => setBusy(false));
  };
  const onQueue = payload => { controls.queue.push({ agentId, payload }); change(''); };
  return <MessageInput value={value} onChangeText={change} onSubmit={onSubmit} client={client} attachments={attachments} cwd="C:/test"
    isSubmitLoading={busy} isAgentRunning={controls.running} defaultSendBehavior={controls.behavior} onQueue={onQueue} />;
}
function AgentPanel({ serverId, workspaceId, agentId }) {
  const [mounted, setMounted] = useState(true); controls.toggleMessage = () => setMounted(v => !v);
  return <main><h1>聊天批注测试会话</h1>
    {mounted && <div data-history-row-id="r1"><article data-message-id="m1" data-testid="assistant-message"><p>这里是第一段原文。这里有重复内容，接着还是重复内容。</p><p>第二段包含 <strong>跨格式选择</strong> 的文本。</p></article></div>}
    <div data-history-row-id="r2"><article data-message-id="m2" data-testid="assistant-message"><p>另一条消息，供第二个批注使用。</p></article></div>
    <Composer serverId={serverId} workspaceId={workspaceId} agentId={agentId} client={client} />
  </main>;
}
function App() {
  const [agent, setAgent] = useState('a1'); const [revision, update] = useState(0);
  controls.switchAgent = setAgent; controls.refresh = () => update(n => n + 1);
  return <AgentPanel serverId="s1" workspaceId="w1" agentId={agent} revision={revision} />;
}
createRoot(document.getElementById('root')).render(<App />);
window.cleanupAnnotations = startAnnotations();
