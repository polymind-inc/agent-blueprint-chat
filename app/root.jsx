import { Links, Meta, Outlet, Scripts, isRouteErrorResponse } from 'react-router';
import { appName } from './name.js';
import stylesHref from './styles.css?url';

export function links() {
  return [{ rel: 'stylesheet', href: stylesHref }];
}

export function Layout({ children }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{appName}</title>
        <Meta />
        <Links />
      </head>
      <body>
        <div id="root">{children}</div>
        <Scripts />
      </body>
    </html>
  );
}

export default function Root() {
  return <Outlet />;
}

export function ErrorBoundary({ error }) {
  const message = isRouteErrorResponse(error) && typeof error.data?.error === 'string'
    ? error.data.error
    : `Could not load ${appName}. Reload the page to try again.`;
  return <main className="app-error"><p className="error" role="alert">{message}</p></main>;
}
