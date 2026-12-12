import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { protocolLabel, sameAgentConnection } from '../agent-settings.js';
import { authError, requestApi } from '../client.js';
import { appName } from '../name.js';
import { AgentDialog } from './AgentDialog.jsx';
import { Conversation } from './Conversation.jsx';
import { DebugPanel } from './DebugPanel.jsx';
import { Sidebar } from './Sidebar.jsx';

const noMessages = [];
const suggestions = ['What can you do?', 'Please remember the context of this conversation.'];

export function App({ initialState, initialSearch }) {
  const initialParams = new URLSearchParams(initialSearch);
  const initialAgent = initialState.agents.find(item => item.id === initialParams.get('agent')) ?? initialState.agents[0];
  const [searchParams, setSearchParams] = useSearchParams();
  const [state, setState] = useState(initialState);
  const [selected, setSelected] = useState(initialAgent?.id ?? null);
  const [draft, setDraft] = useState(initialAgent?.draft ?? '');
  const [pending, setPending] = useState(null);
  const [approvalSync, setApprovalSync] = useState(null);
  const [partialReply, setPartialReply] = useState('');
  const [error, setError] = useState(() => authError(initialParams));
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState(null);
  const [debugOpen, setDebugOpen] = useState(Boolean(initialAgent?.debugEnabled));
  const messageInput = useRef(null);
  const navigating = useRef(false);
  const focusComposer = useRef(false);
  const drafts = useRef(new Map());
  const agent = state.agents.find(item => item.id === selected);
  const reconcilingApproval = Boolean(agent && (approvalSync === agent.id || agent.approval?.status === 'submitting'));
  const canInteract = Boolean(agent?.connected) && !busy && !reconcilingApproval;
  const canSend = canInteract && !agent.approval;
  const messages = agent?.messages ?? noMessages;
  const home = !messages.length && !pending;
  const debugVisible = Boolean(debugOpen && agent?.connected);

  useEffect(() => {
    const onPageShow = event => {
      if (event.persisted && navigating.current) location.reload();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  useEffect(() => {
    if (searchParams.has('auth') || searchParams.has('code')) {
      setSearchParams(selected ? { agent: selected } : {}, { replace: true, preventScrollReset: true });
    }
  }, [searchParams, selected, setSearchParams]);

  useEffect(() => {
    if (!reconcilingApproval || busy) return;
    let active = true;
    let timer;
    async function refresh() {
      const current = await requestApi('state').catch(() => null);
      if (!active) return;
      if (current) {
        setState(current);
        setApprovalSync(null);
      }
      if (!current || current.agents.find(item => item.id === selected)?.approval?.status === 'submitting') {
        timer = setTimeout(refresh, 1000);
      }
    }
    timer = setTimeout(refresh, 1000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [reconcilingApproval, busy, selected]);

  useLayoutEffect(() => {
    if (canSend && focusComposer.current) {
      focusComposer.current = false;
      messageInput.current?.focus();
    }
  }, [canSend]);

  function select(item) {
    // Keep unsent text per agent so switching agents does not discard it.
    if (selected) drafts.current.set(selected, draft);
    setSelected(item?.id ?? null);
    setSearchParams(item ? { agent: item.id } : {}, { replace: true, preventScrollReset: true });
    setDraft((item && drafts.current.get(item.id)) || item?.draft || '');
    setError('');
  }

  function edit(item) {
    if (item.id !== selected) select(item);
    setEditor({ agent: item });
  }

  function add() {
    setEditor({});
  }

  function usePrompt(text) {
    setDraft(text);
    messageInput.current?.focus();
  }

  function updateAgent(id, data) {
    setState(previous => ({ ...previous, agents: previous.agents.map(item => item.id === id ? { ...item, ...data } : item) }));
  }

  function navigate(url) {
    location.assign(url);
    navigating.current = true;
  }

  async function handleAccount() {
    setBusy(true);
    setError('');
    try {
      if (!state.account) {
        const { authorizeUrl } = await requestApi('login', { agentId: selected });
        navigate(authorizeUrl);
      } else {
        const signedOut = await requestApi('logout', {});
        setState(signedOut);
        select(signedOut.agents.find(item => item.id === selected) ?? signedOut.agents[0]);
      }
    } catch (failure) {
      setError(failure.message);
    } finally {
      if (!navigating.current) setBusy(false);
    }
  }

  async function saveRegistration(payload, editing) {
    const data = editing ? { ...payload, agentId: editing.id } : payload;
    const { agent: saved } = await requestApi(editing ? 'agents/update' : 'agents', data);
    if (editing) updateAgent(saved.id, saved);
    else setState(previous => ({ ...previous, agents: [...previous.agents, saved] }));
    setError('');
    if (!editing || !sameAgentConnection(editing, saved)) select(saved);
  }

  async function deleteRegistration(editing) {
    const index = state.agents.findIndex(item => item.id === editing.id);
    const next = await requestApi('agents/delete', { agentId: editing.id });
    setState(next);
    select(next.agents[Math.min(index, next.agents.length - 1)]);
    drafts.current.delete(editing.id);
  }

  async function resetConversation() {
    setBusy(true);
    setError('');
    try {
      const result = await requestApi('reset', { agentId: agent.id });
      updateAgent(agent.id, { messages: result.messages, approval: result.approval, draft: undefined });
      setDraft('');
    } catch (failure) {
      setError(failure.message);
    } finally {
      focusComposer.current = true;
      setBusy(false);
    }
  }

  async function toggleDebugRecording(enabled) {
    setBusy(true);
    setError('');
    try {
      updateAgent(agent.id, await requestApi('debug', { agentId: agent.id, enabled }));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  function send(event) {
    event.preventDefault();
    const submittedDraft = draft;
    const message = submittedDraft.trim();
    if (!canSend || !message) return;
    setDraft('');
    return runTurn('chat', { message }, submittedDraft);
  }

  async function runTurn(operation, payload, submittedDraft) {
    setBusy(true);
    setPending({ message: payload.message });
    setError('');
    try {
      const result = await requestApi(operation, { agentId: agent.id, ...payload },
        agent.protocol === 'responses' ? setPartialReply : undefined);
      if (result.authorizeUrl) {
        navigate(result.authorizeUrl);
        return;
      }
      updateAgent(agent.id, {
        messages: result.messages, singleTurn: result.singleTurn, approval: result.approval, draft: undefined,
        debugRuns: result.debugRuns ?? agent.debugRuns,
      });
    } catch (failure) {
      if (submittedDraft !== undefined) setDraft(submittedDraft);
      if (failure.debugRuns) updateAgent(agent.id, { debugRuns: failure.debugRuns });
      const deciding = operation === 'approval';
      if (deciding || failure.status === 401 || failure.status === 409) {
        const current = await requestApi('state').catch(() => null);
        if (current) {
          setState(current);
          const refreshedAgent = current.agents.find(item => item.id === selected);
          if (!refreshedAgent) select(current.agents[0]);
          const approval = refreshedAgent?.approval;
          if (deciding && current.account && refreshedAgent &&
              (approval?.status !== 'pending' || approval.id !== payload.approvalId || approval.failure)) return;
        } else if (deciding) {
          setApprovalSync(agent.id);
          return;
        }
      }
      setError(failure.message);
    } finally {
      if (!navigating.current) {
        focusComposer.current = true;
        setPending(null);
        setPartialReply('');
        setBusy(false);
      }
    }
  }

  function handleComposerKey(event) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
      event.preventDefault();
      if (canSend && draft.trim()) event.currentTarget.form.requestSubmit();
    }
  }

  return (
    <>
      <Sidebar state={state} selectedAgentId={selected} busy={busy} onSelect={item => { if (item.id !== selected) select(item); }}
        onAdd={state.registrationLocked ? undefined : add} onEdit={edit} onAccount={handleAccount} />
      <main className={home ? 'chat-home' : 'chat-thread'}>
        <header className="toolbar">
          <div>
            <h1 className={agent ? undefined : 'visually-hidden'}>{agent?.name ?? appName}</h1>
            {agent && <span className="kind">{protocolLabel(agent.protocol)}{agent.singleTurn && ' · Single turn'}</span>}
          </div>
          {agent && <div className="toolbar-actions">
            {agent.connected && <button type="button" className="secondary debug-toggle" aria-expanded={debugVisible}
              aria-controls={debugVisible ? 'debug-panel' : undefined} onClick={() => setDebugOpen(open => !open)}>Debug</button>}
            <button type="button" className="secondary" disabled={!canInteract || !messages.length} onClick={resetConversation}>New chat</button>
          </div>}
        </header>
        <Conversation agent={agent} messages={messages} pending={pending} partialReply={partialReply}
          onApproval={decisions => {
            if (canInteract && agent.approval?.status === 'pending') {
              runTurn('approval', { approvalId: agent.approval.id, decisions });
            }
          }}
          signInAvailable={state.signInAvailable} busy={busy || reconcilingApproval} reconcilingApproval={reconcilingApproval}
          onAdd={state.registrationLocked ? undefined : add} onSignIn={handleAccount} />
        <footer className="composer-area">
          <div className="content">
            {error && <p className="error" role="alert">{error}</p>}
            {agent?.connected && <form id="composer" onSubmit={send} noValidate>
              <label className="visually-hidden" htmlFor="message">Message</label>
              <textarea id="message" ref={messageInput} rows={2} maxLength={4000} placeholder="Type a message" required disabled={!canSend}
                value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={handleComposerKey} />
              <div className="composer-actions">
                <p className="hint">{agent.approval?.status === 'uncertain' ? 'Start a new chat to continue.'
                  : agent.approval ? 'Resolve the tool approval to continue.' : 'Enter to send · Shift + Enter for a new line'}</p>
                <button type="submit" id="send" className="primary" aria-label="Send" disabled={!canSend || !draft.trim()}>
                  <span aria-hidden="true">↑</span>
                </button>
              </div>
            </form>}
            {canSend && home && (
              <div className="suggestions">
                {suggestions.map(text => <button key={text} type="button" className="secondary" onClick={() => usePrompt(text)}>{text}</button>)}
              </div>
            )}
          </div>
        </footer>
      </main>
      {debugVisible && <DebugPanel key={agent.id} agent={agent} busy={busy}
        onToggleRecording={toggleDebugRecording} onClose={() => setDebugOpen(false)} />}
      {editor && <AgentDialog agent={editor.agent} onDismiss={() => setEditor(null)} onSave={saveRegistration} onDelete={deleteRegistration} />}
    </>
  );
}
