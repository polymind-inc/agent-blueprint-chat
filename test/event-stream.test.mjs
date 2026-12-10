import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readEventData } from '../app/event-stream.js';

function eventStream() {
  let controller;
  const body = new ReadableStream({
    start(stream) { controller = stream; },
  });
  const encoder = new TextEncoder();
  return {
    events: readEventData(body),
    send: text => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
  };
}

test('a CR-only SSE frame is available while the connection is open', { timeout: 2000 }, async () => {
  const { events, send } = eventStream();
  send('data: hello\r\r');
  assert.deepEqual(await events.next(), { value: 'hello', done: false });
  await events.return();
});

test('an SSE CRLF split across chunks counts as one newline', async () => {
  const { events, send, close } = eventStream();
  send('data: first\r');
  send('\ndata: second\r\n\r');
  send('\ndata: third\n\ndata: incomplete\r');
  close();
  assert.deepEqual(await Array.fromAsync(events), ['first\nsecond', 'third']);
});
