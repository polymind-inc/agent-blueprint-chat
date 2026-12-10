export const eventStreamType = 'text/event-stream';

export function isEventStream(response) {
  return response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === eventStreamType;
}

export async function* readEventData(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let data = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      // Keep a trailing CR until the next chunk so a split CRLF counts as one newline.
      const newline = /\r\n|\r(?!$)|\n/g;
      let start = 0;
      for (let match; (match = newline.exec(buffer));) {
        const line = buffer.slice(start, match.index);
        start = newline.lastIndex;
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        else if (line === 'data') data.push('');
        else if (!line && data.length) {
          yield data.join('\n');
          data = [];
        }
      }
      buffer = buffer.slice(start);
    }
    // A final CR is also a line break and can complete an event at EOF.
    if (buffer === '\r' && data.length) yield data.join('\n');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
