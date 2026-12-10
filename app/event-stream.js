export const eventStreamType = 'text/event-stream';

export function isEventStream(response) {
  return response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === eventStreamType;
}

export async function* readEventData(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let data = [];
  let skipLeadingLf = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += skipLeadingLf && value.startsWith('\n') ? value.slice(1) : value;
      // A trailing CR ends the line immediately. Ignore its LF if it arrives in the next chunk.
      skipLeadingLf = buffer.endsWith('\r');
      const newline = /\r\n?|\n/g;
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
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
