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
const hasCommittedTurn = (agent, turnId) => agent?.messages.some(message => message.turnId === turnId);

function readState(signal) {
  const timeout = AbortSignal.timeout(3_000);
  return requestApi('state', undefined, undefined, signal ? AbortSignal.any([signal, timeout]) : timeout)
    .catch(() => null);
}

export function App({ initialState, initialSearch }) {
  const initialParams = new URLSearchParams(initialSearch);
  const initialAgent = initialState.agents.find(item => item.id === initialParams.get('agent')) ?? initialState.agents[0];
  const [searchParams, setSearchParams] = useSearchParams();
  const [state, setState] = useState(initialState);
  const [selected, setSelected] = useState(initialAgent?.id ?? null);
  const [draft, setDraft] = useState(initialAgent?.draft ?? '');
  const [pending, setPending] = useState(null);
  const [partialReply, setPartialReply] = useState('');
  const [error, setError] = useState(() => authError(initialParams, Boolean(initialState.account)));
  const [actionBusy, setActionBusy] = useState(false);
  const [editor, setEditor] = useState(null);
  const [debugOpen, setDebugOpen] = useState(Boolean(initialAgent?.debugEnabled));
  const [chatAttempts, setChatAttempts] = useState(() => new Map());
  const messageInput = useRef(null);
  const navigating = useRef(false);
  const focusComposer = useRef(false);
  const drafts = useRef(new Map());
  const agent = state.agents.find(item => item.id === selected);
  const pendingTurnId = agent?.pendingTurnId;
  const chatAttempt = chatAttempts.get(selected);
  const checkingTurn = chatAttempt?.checking;
  const recoveringTurnId = checkingTurn ? chatAttempt.turnId : pendingTurnId;
  const busy = actionBusy || Boolean(pending);
  const canInteract = Boolean(agent?.connected) && !busy && !pendingTurnId && agent.approval?.status !== 'submitting';
  const canSend = canInteract && !agent.approval;
  const draftMessage = draft.trim();
  const canSubmit = canSend && Boolean(draftMessage) && (!checkingTurn || chatAttempt.message === draftMessage);
  const messages = agent?.messages ?? noMessages;
  const home = !messages.length && !pending && !pendingTurnId;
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
    if (!agent?.connected || busy || (!recoveringTurnId && agent.approval?.status !== 'submitting')) return;
    const controller = new AbortController();
    async function refresh() {
      const current = await readState(controller.signal);
      if (controller.signal.aborted) return;
      if (!current) {
        timer = setTimeout(refresh, 1000);
        return;
      }
      setState(current);
      if (!recoveringTurnId) return;
      const refreshed = current.agents.find(item => item.id === agent.id);
      if (refreshed?.pendingTurnId === recoveringTurnId) return;
      focusComposer.current = true;
      const attempt = chatAttempt?.turnId === recoveringTurnId ? chatAttempt : undefined;
      if (hasCommittedTurn(refreshed, recoveringTurnId)) {
        if (attempt) saveChatAttempt(agent.id);
        setDraft(previous => previous.trim() === (attempt?.message ?? agent.draft) ? '' : previous);
        setError('');
      } else {
        if (attempt?.checking) saveChatAttempt(agent.id, { ...attempt, checking: false });
        setError(previous => previous || 'The chat request ended without a saved reply. Check the conversation before retrying.');
      }
    }
    let timer = setTimeout(refresh, 1000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [agent, busy, chatAttempt, recoveringTurnId]);

  useLayoutEffect(() => {
    if (canSend && focusComposer.current) {
      focusComposer.current = false;
      messageInput.current?.focus();
    }
  }, [canSend]);

  function select(item) {
    // Keep unsent text per agent so switching agents does not discard it.
    if (selected && (!pendingTurnId || draftMessage !== agent.draft)) drafts.current.set(selected, draft);
    setSelected(item?.id ?? null);
    setSearchParams(item ? { agent: item.id } : {}, { replace: true, preventScrollReset: true });
    setDraft(item ? drafts.current.get(item.id) ?? item.draft ?? '' : '');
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

  function saveChatAttempt(id, attempt) {
    setChatAttempts(previous => {
      const next = new Map(previous);
      if (attempt) next.set(id, attempt);
      else next.delete(id);
      return next;
    });
  }

  function navigate(url) {
    location.assign(url);
    navigating.current = true;
  }

  async function runAction(action) {
    setActionBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(failure.message);
    } finally {
      if (!navigating.current) setActionBusy(false);
    }
  }

  function handleAccount() {
    return runAction(async () => {
      if (!state.account) {
        const { authorizeUrl } = await requestApi('login', { agentId: selected });
        navigate(authorizeUrl);
      } else {
        const signedOut = await requestApi('logout', {});
        setChatAttempts(new Map());
        setState(signedOut);
        select(signedOut.agents.find(item => item.id === selected) ?? signedOut.agents[0]);
      }
    });
  }

  async function saveRegistration(payload, editing) {
    const data = editing ? { ...payload, agentId: editing.id } : payload;
    const { agent: saved } = await requestApi(editing ? 'agents/update' : 'agents', data);
    if (editing) updateAgent(saved.id, saved);
    else setState(previous => ({ ...previous, agents: [...previous.agents, saved] }));
    setError('');
    if (!editing || !sameAgentConnection(editing, saved)) {
      saveChatAttempt(saved.id);
      select(saved);
    }
  }

  async function deleteRegistration(editing) {
    const index = state.agents.findIndex(item => item.id === editing.id);
    const next = await requestApi('agents/delete', { agentId: editing.id });
    setState(next);
    select(next.agents[Math.min(index, next.agents.length - 1)]);
    drafts.current.delete(editing.id);
    saveChatAttempt(editing.id);
  }

  function resetConversation() {
    focusComposer.current = true;
    return runAction(async () => {
      const result = await requestApi('reset', { agentId: agent.id });
      saveChatAttempt(agent.id);
      updateAgent(agent.id, { ...result, draft: undefined });
      setDraft('');
    });
  }

  function toggleDebugRecording(enabled) {
    return runAction(async () => {
      updateAgent(agent.id, await requestApi('debug', { agentId: agent.id, enabled }));
    });
  }

  function send(event) {
    event.preventDefault();
    if (!canSubmit) return;
    const message = draftMessage;
    const retry = chatAttempt?.message === message && !hasCommittedTurn(agent, chatAttempt.turnId);
    const turnId = retry ? chatAttempt.turnId : crypto.randomUUID();
    drafts.current.delete(agent.id);
    return runTurn('chat', { message, turnId });
  }

  async function runTurn(operation, payload) {
    const deciding = operation === 'approval';
    setPending(payload);
    setError('');
    try {
      const result = await requestApi(operation, { agentId: agent.id, ...payload },
        agent.protocol === 'responses' ? setPartialReply : undefined);
      if (result.authorizeUrl) {
        navigate(result.authorizeUrl);
        return;
      }
      if (!deciding) {
        saveChatAttempt(agent.id);
        setDraft('');
      }
      updateAgent(agent.id, {
        messages: result.messages, singleTurn: result.singleTurn, approval: result.approval,
        draft: result.draft, pendingTurnId: result.pendingTurnId,
        debugRuns: result.debugRuns ?? agent.debugRuns,
      });
    } catch (failure) {
      if (failure.debugRuns) updateAgent(agent.id, { debugRuns: failure.debugRuns });
      let checking = false;
      const ambiguous = failure.status === undefined || failure.status === 408 || failure.status >= 500;
      if (deciding || ambiguous || failure.status === 401 || failure.status === 409) {
        const current = await readState();
        if (current) {
          setState(current);
          const refreshedAgent = current.agents.find(item => item.id === selected);
          if (!refreshedAgent) select(current.agents[0]);
          if (!deciding && hasCommittedTurn(refreshedAgent, payload.turnId)) {
            saveChatAttempt(agent.id);
            setDraft('');
            return;
          }
          if (!deciding && refreshedAgent?.pendingTurnId === payload.turnId) {
            saveChatAttempt(agent.id, payload);
            return;
          }
          const approval = refreshedAgent?.approval;
          if (deciding && current.account && refreshedAgent &&
              (approval?.status !== 'pending' || approval.id !== payload.approvalId || approval.failure)) return;
        } else if (deciding) {
          updateAgent(agent.id, { approval: { ...agent.approval, status: 'submitting' } });
          return;
        } else {
          checking = ambiguous || failure.status === 409;
        }
      }
      if (!deciding) saveChatAttempt(agent.id, { ...payload, checking });
      setError(failure.message);
    } finally {
      if (!navigating.current) {
        focusComposer.current = true;
        setPending(null);
        setPartialReply('');
      }
    }
  }

  function handleComposerKey(event) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
      event.preventDefault();
      if (canSubmit) event.currentTarget.form.requestSubmit();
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
          signInAvailable={state.signInAvailable} busy={busy}
          onAdd={state.registrationLocked ? undefined : add} onSignIn={handleAccount} />
        <footer className="composer-area">
          <div className="content">
            {error && <p className="error" role="alert">{error}</p>}
            {agent?.connected && <form id="composer" onSubmit={send} noValidate>
              <label className="visually-hidden" htmlFor="message">Message</label>
              <textarea id="message" ref={messageInput} rows={2} maxLength={4000} placeholder="Type a message" required disabled={!canSend}
                value={pending?.message || pendingTurnId ? '' : draft}
                onChange={event => setDraft(event.target.value)} onKeyDown={handleComposerKey} />
              <div className="composer-actions">
                <p className="hint">{agent.approval?.status === 'uncertain' ? 'Start a new chat to continue.'
                  : agent.approval ? 'Resolve the tool approval to continue.'
                  : checkingTurn ? 'Checking your last message. You can retry the same message.' : 'Enter to send · Shift + Enter for a new line'}</p>
                <button type="submit" id="send" className="primary" aria-label="Send" disabled={!canSubmit}>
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
