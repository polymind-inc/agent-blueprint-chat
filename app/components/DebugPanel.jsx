import { useState } from 'react';
import { protocolLabel } from '../agent-settings.js';
import { ToolCallList } from './ToolCallList.jsx';

const labels = {
  'token-cache': 'Access token cache',
  'token-refresh': 'Entra token refresh',
  consent: 'Entra consent',
  'foundry-request': 'Foundry request',
  'agent-card': 'A2A Agent Card',
  'a2a-retry': 'A2A retry without continuation',
  response: 'Response processing',
  running: 'Running', succeeded: 'Succeeded', failed: 'Failed', timeout: 'Timed out',
  reused: 'Reused', 'interaction-required': 'Interaction required',
  'awaiting-consent': 'Awaiting consent', 'consent-completed': 'Consent completed',
  'awaiting-approval': 'Awaiting approval',
};

const fields = {
  httpStatus: 'HTTP status', requestId: 'Foundry request ID', code: 'Error code', rpcCode: 'JSON-RPC error code',
  responseId: 'Response ID', responseStatus: 'Response status', inputTokens: 'Input tokens',
  outputTokens: 'Output tokens', totalTokens: 'Total tokens', taskId: 'Task ID', contextId: 'Context ID', taskState: 'Task state',
};

function DebugRun({ run, latest, onCopy }) {
  return (
    <details className={`debug-run${run.outcome === 'failed' || run.outcome === 'timeout' ? ' debug-run-failed' : ''}`} open={latest}>
      <summary>
        <strong>{labels[run.outcome]}</strong>
        {' · '}{protocolLabel(run.protocol)}
        {run.durationMs !== undefined && <> · {run.durationMs} ms</>}
        <time dateTime={run.startedAt}>{run.startedAt.slice(0, 19).replace('T', ' ')} UTC</time>
      </summary>
      <ol className="debug-steps">
        {run.steps.map((step, index) => (
          <li key={index}>
            <div><strong>{labels[step.stage]}</strong> · {labels[step.outcome]}
              {step.durationMs !== undefined && <> · {step.durationMs} ms</>}
            </div>
            <dl hidden={!Object.keys(fields).some(key => step[key] !== undefined)}>
              {Object.entries(fields).map(([key, label]) => step[key] !== undefined && (
                <div key={key}><dt>{label}</dt><dd>{step[key]}</dd></div>
              ))}
            </dl>
            {step.tools?.length > 0 && <ToolCallList tools={step.tools} />}
          </li>
        ))}
      </ol>
      <button type="button" className="secondary" onClick={() => onCopy(run)}>Copy diagnostics</button>
    </details>
  );
}

export function DebugPanel({ agent, busy, onToggleRecording, onClose }) {
  const [copyStatus, setCopyStatus] = useState('');
  const runs = agent.debugRuns ?? [];

  async function copy(run) {
    try {
      await navigator.clipboard.writeText(JSON.stringify(run, null, 2));
      setCopyStatus('Diagnostics copied.');
    } catch {
      setCopyStatus('Could not copy diagnostics.');
    }
  }

  return (
    <aside id="debug-panel" className="debug-panel" aria-labelledby="debug-title">
      <header className="debug-header">
        <h2 id="debug-title">Debug</h2>
        <button type="button" className="secondary" onClick={onClose} aria-label="Close debug panel">Close</button>
      </header>
      <label className="debug-recording">
        <input type="checkbox" checked={Boolean(agent.debugEnabled)} disabled={busy}
          onChange={event => onToggleRecording(event.target.checked)} />
        Record diagnostics for {agent.name}
      </label>
      {!runs.length && <p className="debug-empty">{agent.debugEnabled
        ? 'Send a message to see its diagnostics.' : 'Enable recording to inspect future requests.'}</p>}
      <div className="debug-runs">
        {runs.map((run, index) => <DebugRun key={run.id} run={run} latest={index === 0} onCopy={copy} />)}
      </div>
      <p className="debug-copy-status" role="status">{copyStatus}</p>
    </aside>
  );
}
