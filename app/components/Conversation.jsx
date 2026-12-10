import { useLayoutEffect, useRef } from 'react';
import { AgentReply } from './AgentReply.jsx';
import { ToolCallList } from './ToolCallList.jsx';

export function Conversation({ agent, messages, pending, partialReply, signInAvailable, busy, onAdd, onSignIn }) {
  const container = useRef(null);
  const followingBottom = useRef(true);
  const showAdd = !agent && onAdd;
  const visibleMessages = pending ? [...messages, { role: 'user', text: pending }] : messages;
  if (pending && partialReply) visibleMessages.push({ role: 'assistant', text: partialReply, streaming: true });
  useLayoutEffect(() => {
    followingBottom.current = true;
  }, [agent?.id]);
  useLayoutEffect(() => {
    if (pending) followingBottom.current = true;
  }, [pending]);
  useLayoutEffect(() => {
    if (followingBottom.current) container.current.scrollTop = container.current.scrollHeight;
  }, [agent?.id, messages, pending, partialReply]);

  function handleScroll(event) {
    const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
    followingBottom.current = scrollHeight - clientHeight - scrollTop <= 24;
  }

  return (
    <div ref={container} className="conversation" onScroll={handleScroll}>
      <div className="content">
        {visibleMessages.length === 0 && (
          <section className="empty">
            <span className="empty-mark" aria-hidden="true">A</span>
            <h2>{showAdd ? 'Add your first agent'
              : agent?.connected ? 'What would you like to ask?' : 'Sign in to start chatting'}</h2>
            {showAdd && <>
              <p>Add a Microsoft Foundry Responses API or A2A endpoint to start a conversation.</p>
              <button type="button" className="primary empty-action" disabled={busy} aria-haspopup="dialog" onClick={onAdd}>Add agent</button>
            </>}
            {!showAdd && !agent?.connected && (signInAvailable
              ? <button type="button" className="primary empty-action" disabled={busy} onClick={onSignIn}>Sign in with Entra ID</button>
              : <p>Set <code>ENTRA_CLIENT_ID</code> in <code>.env.local</code> and restart the app.</p>)}
          </section>
        )}
        <div className="messages" role="log" aria-label="Conversation">
          {visibleMessages.map(({ role, text, tools, consentLinks, streaming }, index) => (
            <article key={`${index}-${role}`} className={`message ${role}`} aria-busy={streaming}
              aria-label={role === 'user' ? 'You' : 'Agent reply'}>
              {role !== 'user' && <span className="reply-mark" aria-hidden="true">A</span>}
              <div className="message-content">
                {role === 'user' ? <p>{text}</p> : text && <AgentReply text={text} />}
                {role === 'assistant' && consentLinks?.length > 0 && (
                  <div className="reply-consent">
                    <p>Authorize access, then resend your message to continue.</p>
                    <ul>
                      {consentLinks.map((link, linkIndex) => (
                        <li key={link}>
                          <a href={link} target="_blank" rel="noopener noreferrer">
                            Authorize access{consentLinks.length > 1 && ` (${linkIndex + 1})`} (opens in a new tab)
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {role === 'assistant' && tools?.length > 0 && (
                  <details className="reply-tools">
                    <summary>Tool activity ({tools.length})</summary>
                    <ToolCallList tools={tools} />
                  </details>
                )}
              </div>
            </article>
          ))}
        </div>
        {pending && <p className="pending" role="status">The agent is responding…</p>}
      </div>
    </div>
  );
}
