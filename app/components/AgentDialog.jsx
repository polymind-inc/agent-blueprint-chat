import { useEffect, useRef, useState } from 'react';
import { appName } from '../name.js';

export function AgentDialog({ agent, onDismiss, onSave, onDelete }) {
  const dialog = useRef(null);
  const backButton = useRef(null);
  const [protocol, setProtocol] = useState(agent?.protocol ?? 'responses');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const a2a = protocol === 'a2a';
  const title = confirmingDelete ? 'Delete agent' : agent ? 'Edit agent' : 'Add agent';

  useEffect(() => {
    const modal = dialog.current;
    modal.showModal();
    return () => modal.close();
  }, []);

  useEffect(() => {
    if (confirmingDelete) backButton.current?.focus();
  }, [confirmingDelete]);

  async function save(action) {
    setSaving(true);
    setError('');
    try {
      await action();
      onDismiss();
    } catch (failure) {
      setError(failure.message);
      setSaving(false);
    }
  }

  function submit(event) {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(event.currentTarget));
    void save(() => onSave(payload, agent));
  }

  function backToEdit() {
    setError('');
    setConfirmingDelete(false);
  }

  return (
    <dialog ref={dialog} aria-labelledby="agent-dialog-title" onCancel={event => {
      event.preventDefault();
      if (saving) return;
      if (confirmingDelete) backToEdit();
      else onDismiss();
    }}>
      <h2 id="agent-dialog-title">{title}</h2>
      <form onSubmit={submit} hidden={confirmingDelete} noValidate>
        <label>Protocol
          <select name="protocol" value={protocol} onChange={event => setProtocol(event.target.value)} disabled={saving}>
            <option value="responses">Responses API v1</option>
            <option value="a2a">A2A v1.0</option>
          </select>
        </label>
        <label>Endpoint URL
          <input name="endpointUrl" type="url" defaultValue={agent?.endpointUrl} required autoFocus disabled={saving}
            placeholder={a2a ? 'https://…/endpoint/protocols/a2a' : 'https://…/endpoint/protocols/openai/responses'}
            aria-describedby="endpoint-hint" />
        </label>
        <p className="field-hint" id="endpoint-hint">
          {a2a ? 'Paste the Foundry A2A endpoint URL or the v1.0 Agent Card URL.'
            : 'Paste the Foundry Responses API endpoint URL. If no API version is specified, v1 is used.'}
        </p>
        <label>Display name (optional)
          <input name="name" maxLength={120} placeholder="Defaults to the agent name in the URL" defaultValue={agent?.name} disabled={saving} />
        </label>
        <label>Agent Blueprint delegated scope
          <input name="scope" defaultValue={agent?.scope} required disabled={saving} spellCheck={false} autoComplete="off" aria-describedby="scope-hint" />
        </label>
        <p className="field-hint" id="scope-hint">Example: api://&lt;blueprint-client-id&gt;/access_agent</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="dialog-actions">
          {agent && <button type="button" id="delete-agent" className="secondary" disabled={saving} onClick={() => {
            setError('');
            setConfirmingDelete(true);
          }}>Delete agent</button>}
          <button type="button" className="secondary" disabled={saving} onClick={onDismiss}>Cancel</button>
          <button type="submit" disabled={saving}>{agent ? 'Save changes' : 'Add agent'}</button>
        </div>
      </form>
      {confirmingDelete && (
        <section className="delete-confirmation">
          <p>This will remove {agent.name} and its conversation from {appName}.</p>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="dialog-actions">
            <button type="button" ref={backButton} className="secondary" disabled={saving} onClick={backToEdit}>Back to editing</button>
            <button type="button" className="danger" disabled={saving} onClick={() => void save(() => onDelete(agent))}>Delete</button>
          </div>
        </section>
      )}
    </dialog>
  );
}
