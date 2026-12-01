import { randomUUID } from 'node:crypto';

const historyLimit = 20;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const errorCode = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;

export function startDebugRun(thread, protocol, privateValues) {
  if (!thread.debugEnabled) return;

  const started = performance.now();
  const run = { id: randomUUID(), protocol, startedAt: new Date().toISOString(), outcome: 'running', steps: [] };
  thread.debugRuns = [run, ...(thread.debugRuns ?? [])].slice(0, historyLimit);

  function step(stage, outcome, { startedAt, httpStatus, requestId, code, rpcCode,
    responseId, responseStatus, usage, taskId, contextId, taskState, tools } = {}) {
    const entry = { stage, outcome };
    const addText = (key, value, pattern) => {
      if (typeof value === 'string' && pattern.test(value) && !privateValues.some(secret => secret && value.includes(secret))) {
        entry[key] = value;
      }
    };
    addText('requestId', requestId, identifier);
    addText('code', code, errorCode);
    addText('responseId', responseId, identifier);
    addText('responseStatus', responseStatus, /^(?:queued|in_progress|completed|failed|cancelled|incomplete)$/);
    addText('taskId', taskId, identifier);
    addText('contextId', contextId, identifier);
    addText('taskState', taskState, /^TASK_STATE_[A-Z_]{1,40}$/);
    if (Number.isInteger(httpStatus)) entry.httpStatus = httpStatus;
    if (Number.isInteger(rpcCode)) entry.rpcCode = rpcCode;
    for (const [key, value] of [['inputTokens', usage?.input_tokens], ['outputTokens', usage?.output_tokens], ['totalTokens', usage?.total_tokens]]) {
      if (Number.isSafeInteger(value) && value >= 0) entry[key] = value;
    }
    if (startedAt !== undefined) entry.durationMs = Math.round(performance.now() - startedAt);
    if (tools?.length) entry.tools = tools;
    run.steps.push(entry);
  }

  return {
    step,
    finish(outcome) {
      run.outcome = outcome;
      run.durationMs = Math.round(performance.now() - started);
    },
  };
}
