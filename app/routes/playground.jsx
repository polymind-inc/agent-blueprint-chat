import { data, redirect, useLoaderData } from 'react-router';
import { App } from '../components/App.jsx';
import { appOrigin, chat } from '../.server/runtime.js';

export async function loader({ request }) {
  const url = new URL(request.url);
  const canonical = new URL(appOrigin);
  // Keep the browser session and the registered Entra callback on localhost.
  if (canonical.hostname === 'localhost' && url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === canonical.port) {
    canonical.search = url.search;
    return redirect(canonical.href, { status: 302, headers: { 'Cache-Control': 'no-store' } });
  }
  const response = await chat(request, 'state');
  if (!response.ok) throw response;
  const state = await response.json();
  return data({ state, search: url.search }, { headers: response.headers });
}

export function headers({ loaderHeaders }) {
  return loaderHeaders;
}

export function shouldRevalidate({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }) {
  // Agent selection is local UI state. A full document request after OAuth runs the loader normally.
  if (!formMethod && currentUrl.pathname === nextUrl.pathname && currentUrl.search !== nextUrl.search) return false;
  return defaultShouldRevalidate;
}

export default function Playground() {
  const { state, search } = useLoaderData();
  return <App initialState={state} initialSearch={search} />;
}
