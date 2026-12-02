import { protocolLabel } from '../agent-settings.js';
import { appName } from '../name.js';

const nameSegments = new Intl.Segmenter('en', { granularity: 'grapheme' });

function AccountProfile({ name }) {
  const displayName = name.trim() || 'Entra ID';
  const words = displayName.split(/\s+/u);
  const initials = (words.length > 1 ? [words[0], words.at(-1)] : words)
    .map(word => nameSegments.segment(word).containing(0).segment).join('').toUpperCase();

  return (
    <div className="account-profile">
      <span className="account-avatar" aria-hidden="true">{initials}</span>
      <div className="account-details">
        <span className="account-name">{displayName}</span>
        <span className="account-status">Signed in with Entra ID</span>
      </div>
    </div>
  );
}

export function Sidebar({ state, selectedAgentId, busy, onSelect, onAdd, onEdit, onAccount }) {
  return (
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark" aria-hidden="true">A</span><span>{appName}</span></div>
      {onAdd && <button type="button" className="add-agent secondary" aria-haspopup="dialog" disabled={busy} onClick={onAdd}>
        <span className="add-icon" aria-hidden="true">+</span> Add agent
      </button>}
      {state.agents.length > 0 && <nav className="agent-navigation" aria-label="Agents">
        <h2>Agents</h2>
        <div className="agents">
          {state.agents.map(item => (
            <div className="agent-row" key={item.id}>
              <button type="button" className="agent" aria-pressed={item.id === selectedAgentId} disabled={busy} onClick={() => onSelect(item)}>
                <span className={`agent-mark ${item.protocol}`} aria-hidden="true">{item.protocol === 'a2a' ? 'A' : 'R'}</span>
                <span>{item.name}<small>{protocolLabel(item.protocol)}</small></span>
              </button>
              <button type="button" className="agent-edit secondary" aria-label={`Edit ${item.name}`}
                aria-haspopup="dialog" disabled={busy} onClick={() => onEdit(item)}>Edit</button>
            </div>
          ))}
        </div>
      </nav>}
      {state.signInAvailable ? (
        <div className="account">
          {state.account && <AccountProfile name={state.account.name} />}
          <button type="button" id="account-action" className="secondary" disabled={busy} onClick={onAccount}>
            {state.account ? 'Sign out' : 'Sign in with Entra ID'}
          </button>
        </div>
      ) : <p className="account account-hint">Set <code>ENTRA_CLIENT_ID</code> in <code>.env.local</code> and restart to enable sign-in.</p>}
    </aside>
  );
}
