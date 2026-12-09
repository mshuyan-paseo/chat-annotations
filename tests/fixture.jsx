import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import contribute from '../index.client.ts';
import { controls, client, PillHost, composerFor } from 'browser-test-host';

function Composer({ agentId }) {
  const [value, change] = useState('');
  React.useSyncExternalStore(listener => { controls.listeners.add(listener); return () => controls.listeners.delete(listener); }, () => controls.revision);
  const composer = composerFor(agentId);
  const state = controls.composers.get(agentId);
  const sendable = !!value.trim() || state.attachments.length > 0;
  const send = () => {
    if (!sendable) return;
    controls.calls.push({ agentId, text: value.trim(), attachments: state.attachments });
    // Official post-send behavior: Paseo clears the prompt and the attachments.
    change(''); state.attachments = []; controls.revision++; controls.listeners.forEach(listener => listener());
  };
  return <div data-testid="message-input-root" className="composer">
    <textarea data-composer-input="true" aria-label="消息正文" value={value} onChange={e => change(e.target.value)} onKeyDown={e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
    }} />
    <div className="actions">
      <span>附件：{state.attachments.length}</span>
      <button aria-label="Send message" disabled={!sendable} onClick={send}>↑</button>
    </div>
    <PillHost agentId={agentId} />
  </div>;
}
function AgentPanel({ agentId }) {
  const [mounted, setMounted] = useState(true);
  controls.toggleMessage = () => setMounted(v => !v);
  return <main>
    <h1>聊天批注测试会话</h1>
    <div data-testid="agent-chat-scroll">
      {mounted && <div data-history-row-id="r1"><article data-message-id="m1" data-testid="assistant-message"><p>这里是第一段原文。这里有重复内容，接着还是重复内容。</p><p>第二段包含 <strong>跨格式选择</strong> 的文本。</p></article></div>}
      <div data-history-row-id="r2"><article data-message-id="m2" data-testid="assistant-message"><p>另一条消息，供第二个批注使用。</p></article></div>
      <div data-history-row-id="r3"><article data-message-id="m3" data-testid="assistant-message"><p>公式前的文本<span className="katex"><span className="katex-mathml">HIDDEN_MATHML</span><span className="katex-html" aria-hidden="true">VISIBLE_MATH</span></span>公式后的文本</p></article></div>
    </div>
    <Composer agentId={agentId} />
  </main>;
}
function App() {
  const [agent, setAgent] = useState('a1');
  controls.switchAgent = setAgent;
  return <AgentPanel key={agent} agentId={agent} />;
}
window.cleanupAnnotations = contribute(client);
createRoot(document.getElementById('root')).render(<App />);
