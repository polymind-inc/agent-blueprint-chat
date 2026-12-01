import { randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { renderToPipeableStream } from 'react-dom/server';
import { isRouteErrorResponse, ServerRouter } from 'react-router';
import { privateHeaders } from './.server/http.js';
import { appOrigin } from './.server/runtime.js';

export const streamTimeout = 5_000;

export function handleError(error, { request }) {
  if (!request.signal.aborted && (!isRouteErrorResponse(error) || error.status >= 500)) console.error(error);
}

export default function handleRequest(request, status, headers, context) {
  const nonce = randomBytes(16).toString('base64');
  for (const [name, value] of privateHeaders()) headers.set(name, value);
  const connect = import.meta.env.DEV ? `; connect-src 'self' ${appOrigin.replace(/^http/, 'ws')}` : '';
  const policy = headers.get('Content-Security-Policy');
  headers.set('Content-Security-Policy', `${policy}; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'${connect}`);

  return new Promise((resolve, reject) => {
    const { pipe, abort } = renderToPipeableStream(<ServerRouter context={context} url={request.url} nonce={nonce} />, {
      nonce,
      onShellReady() {
        const body = new PassThrough();
        body.once('close', () => clearTimeout(timeout));
        headers.set('Content-Type', 'text/html; charset=utf-8');
        resolve(new Response(Readable.toWeb(body), { headers, status }));
        pipe(body);
      },
      onShellError(error) {
        clearTimeout(timeout);
        reject(error);
      },
      onError(error) {
        status = 500;
        console.error(error);
      },
    });
    const timeout = setTimeout(abort, streamTimeout + 1_000).unref();
  });
}
