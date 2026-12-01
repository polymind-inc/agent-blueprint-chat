import { toolStatusLabels, toolTypeLabels, webSearchActionLabels } from '../tool-calls.js';

const diagnosticFields = {
  action: 'Action', sourceCount: 'Sources reported', resultCount: 'Search results', outputCount: 'Outputs',
  resultIncluded: 'Result data', serverLabel: 'MCP server', errorCode: 'Error code',
  callId: 'Call ID', itemId: 'Item ID', resultItemId: 'Result item ID', reportedStatus: 'Reported call status',
};

function formatField(key, value) {
  if (key === 'action') return webSearchActionLabels[value];
  if (key === 'resultIncluded') return value ? 'Included in response' : 'Not included in response';
  return value;
}

export function ToolCallList({ tools }) {
  return (
    <ul className="tool-calls">
      {tools.map((tool, index) => (
        <li key={index}>
          <span><strong>{tool.name ?? toolTypeLabels[tool.type]}</strong>
            {tool.name && <> · {toolTypeLabels[tool.type]}</>}
            {tool.status && <span className={`tool-status${tool.status === 'failed' ? ' tool-failed' : ''}`}> · {toolStatusLabels[tool.status]}</span>}
          </span>
          {Object.keys(diagnosticFields).some(key => tool[key] !== undefined) && (
            <dl>
              {Object.entries(diagnosticFields).map(([key, label]) => tool[key] !== undefined && (
                <div key={key}><dt>{label}</dt><dd>{formatField(key, tool[key])}</dd></div>
              ))}
            </dl>
          )}
        </li>
      ))}
    </ul>
  );
}
