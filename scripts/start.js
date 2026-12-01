import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'production';

const [{ createRequestHandler }, { default: express }, build] = await Promise.all([
  import('@react-router/express'),
  import('express'),
  import('../build/server/index.js'),
]);

const app = express();
app.disable('x-powered-by');
const client = new URL('../build/client/', import.meta.url);
app.use('/assets', express.static(fileURLToPath(new URL('assets/', client)), { immutable: true, maxAge: '1y' }));
app.use(express.static(fileURLToPath(client), { index: false, redirect: false }));
// OAuth callback query strings contain short-lived authorization codes. Do not log request URLs.
app.use(createRequestHandler({ build, mode: process.env.NODE_ENV }));

const port = Number(process.env.PORT ?? 4317);
app.listen(port, '127.0.0.1', error => {
  if (error) throw error;
  console.log(`http://localhost:${port}`);
});
