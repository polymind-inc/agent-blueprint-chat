export class RequestError extends Error {
  constructor(status, message, requestId, options) {
    super(message, options);
    this.status = status;
    this.requestId = requestId;
  }
}

function describeError(error) {
  // JSON parse errors can quote part of the upstream response body, so omit their messages.
  if (error?.name === 'SyntaxError') return 'SyntaxError: The response was not valid JSON.';
  return error?.stack ?? `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`;
}

// Logs an unexpected server error without request URLs, response bodies or the supplied secrets.
export function logServerError(logger, context, error, privateValues = []) {
  let text = describeError(error);
  for (let cause = error?.cause, depth = 0; cause && depth < 4; cause = cause.cause, depth++) {
    text += `\nCaused by: ${describeError(cause)}`;
  }
  for (const secret of privateValues) {
    if (typeof secret === 'string' && secret) text = text.replaceAll(secret, '[redacted]');
  }
  logger.error(`${context}: ${text}`);
}

export function privateHeaders() {
  return new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
}

export async function readJson(req) {
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'Send the request as JSON.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.body?.values({ preventCancel: true }) ?? []) {
    size += chunk.byteLength;
    if (size > 32_768) {
      throw new RequestError(413, 'The request is too large.');
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error();
    return body;
  } catch {
    throw new RequestError(400, 'The request does not contain a valid JSON object.');
  }
}
