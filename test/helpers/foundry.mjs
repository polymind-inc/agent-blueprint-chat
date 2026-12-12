import { eventStreamType } from '../../app/event-stream.js';

export function frame(event) {
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
}

export function foundryResponse(result, { stream, events = [], sessionId } = {}) {
  const headers = new Headers();
  if (sessionId) headers.set('x-agent-session-id', sessionId);
  if (!stream) return Response.json(result, { headers });
  headers.set('content-type', eventStreamType);
  return new Response(new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(frame(event));
      if (result) controller.enqueue(frame({ type: `response.${result.status}`, response: result }));
      controller.close();
    },
  }), { headers });
}
