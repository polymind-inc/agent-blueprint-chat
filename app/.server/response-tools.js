import { toolStatusLabels, toolTypeLabels, webSearchActionLabels } from '../tool-calls.js';
import { safeIdentifier } from './debug.js';

const maxToolCalls = 40;
const clientTools = new Set(['function_call', 'custom_tool_call', 'computer_call', 'local_shell_call']);

function resultDetails(type, item, result) {
  const webAction = type === 'web_search_call' ? item.action : undefined;
  const action = webAction?.type;
  const resultCount = type === 'file_search_call' && Array.isArray(item.results) ? item.results.length : undefined;
  const sourceCount = Array.isArray(webAction?.sources) ? webAction.sources.length : undefined;
  const outputCount = type === 'code_interpreter_call' && Array.isArray(item.outputs) ? item.outputs.length : undefined;
  return {
    action: typeof action === 'string' && Object.hasOwn(webSearchActionLabels, action) ? action : undefined,
    resultCount, sourceCount, outputCount,
    resultIncluded: Boolean(result || item.output != null || resultCount !== undefined || sourceCount !== undefined || outputCount !== undefined),
  };
}

export function isApprovalRequest(item) {
  return item?.type === 'mcp_approval_request' && typeof item.id === 'string' && item.id !== '';
}

export function collectResponseTools(output, privateValues) {
  const metadata = value => safeIdentifier(value, privateValues, /^[A-Za-z0-9_.-]{1,128}$/);
  const items = [];
  const approvals = [];
  const results = new Map();

  for (const item of output) {
    if (typeof item?.type !== 'string') continue;
    const isOutput = item.type.endsWith('_output');
    const type = isOutput ? item.type.slice(0, -'_output'.length) : item.type;
    if (!Object.hasOwn(toolTypeLabels, type)) continue;

    const callId = metadata(item.call_id);
    const key = callId && `${type}:${callId}`;
    if (isOutput) {
      if (key) results.set(key, item);
      continue;
    }
    const name = metadata(item.name);
    const serverLabel = metadata(item.server_label);
    if (isApprovalRequest(item)) approvals.push({ requestId: item.id, name, serverLabel });
    if (items.length < maxToolCalls) items.push({ item, type, callId, key, name, serverLabel });
  }

  const tools = items.map(({ item, type, callId, key, name, serverLabel }) => {
    const result = results.get(key);
    const reportedStatus = metadata(item.status);
    const resultStatus = metadata(result?.status);
    let status = resultStatus ?? reportedStatus;
    if (type === 'mcp_approval_request') {
      status = 'approval-required';
    } else if (item.error || result?.error) {
      status = 'failed';
    } else if (clientTools.has(type) && !resultStatus) {
      if (result) status = 'result-returned';
      else if (!reportedStatus || reportedStatus === 'completed') status = 'requested';
    }

    return {
      type, name, status: Object.hasOwn(toolStatusLabels, status) ? status : undefined,
      reportedStatus: reportedStatus !== status ? reportedStatus : undefined,
      callId, itemId: metadata(item.id), resultItemId: metadata(result?.id), serverLabel,
      errorCode: metadata(result?.error?.code ?? item.error?.code),
      ...resultDetails(type, item, result),
    };
  });
  return { tools, approvals };
}
