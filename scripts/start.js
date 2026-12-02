import { fileURLToPath } from 'node:url';
import { containerAppHostname, port } from '../app/.server/config.js';

process.env.NODE_ENV = 'production';

const [{ createRequestHandler }, { default: express }, build] = await Promise.all([
  import('@react-router/express'),
  import('express'),
  import('../build/server/index.js'),
]);

const app = express();
app.disable('x-powered-by');
if (containerAppHostname) {
  // Container Apps ingress enforces HTTPS and terminates TLS for this listener.
  app.set('trust proxy', 1);
  app.use((req, _res, next) => {
    delete req.headers['x-forwarded-host'];
    req.headers['x-forwarded-proto'] = 'https';
    next();
  });
}
const client = new URL('../build/client/', import.meta.url);
app.use('/assets', express.static(fileURLToPath(new URL('assets/', client)), { immutable: true, maxAge: '1y' }));
app.use(express.static(fileURLToPath(client), { index: false, redirect: false }));
// OAuth callback query strings contain short-lived authorization codes. Do not log request URLs.
app.use(createRequestHandler({ build, mode: process.env.NODE_ENV }));

app.listen(port, containerAppHostname ? '0.0.0.0' : '127.0.0.1', error => {
  if (error) throw error;
  console.log(containerAppHostname ? `Listening on port ${port}` : `http://localhost:${port}`);
});
