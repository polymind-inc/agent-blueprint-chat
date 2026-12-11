import { useState } from 'react';

export function ApprovalForm({ requests, busy, onSubmit }) {
  const [choices, setChoices] = useState({});
  const decisions = requests.map((_, index) => choices[index]);

  return (
    <form className="reply-approval" aria-label="MCP tool approval" onSubmit={event => {
      event.preventDefault();
      if (!busy && decisions.every(decision => decision !== undefined)) onSubmit(decisions);
    }}>
      <p><strong>Tool approval required</strong></p>
      {requests.map(({ name, serverLabel, details }, index) => (
        <fieldset key={index} disabled={busy}>
          <legend>{requests.length > 1 && `Call ${index + 1} · `}{name ?? 'MCP tool'}
            {serverLabel && <> · {serverLabel}</>}
          </legend>
          {details?.length > 0 && (
            <dl className="approval-details">
              {details.map(({ label, value }, detailIndex) => (
                <div key={detailIndex}><dt>{label}</dt><dd>{value}</dd></div>
              ))}
            </dl>
          )}
          <label>
            <input type="radio" name={`approval-${index}`} required checked={choices[index] === true}
              onChange={() => setChoices(previous => ({ ...previous, [index]: true }))} /> Approve
          </label>
          <label>
            <input type="radio" name={`approval-${index}`} required checked={choices[index] === false}
              onChange={() => setChoices(previous => ({ ...previous, [index]: false }))} /> Deny
          </label>
        </fieldset>
      ))}
      <button type="submit" className="primary" disabled={busy || decisions.includes(undefined)}>Submit decisions</button>
    </form>
  );
}
