import { defineConfig, loadEnv } from 'vite';
import { reactRouter } from '@react-router/dev/vite';

export default defineConfig(({ command, mode }) => {
  if (command === 'serve') {
    const names = ['ENTRA_CLIENT_ID', 'ENTRA_TENANT_ID', 'ENTRA_CLIENT_SECRET', 'AGENT_REGISTRY_DIR'];
    const env = loadEnv(mode, process.cwd(), names);
    for (const name of names) {
      if (env[name] !== undefined) process.env[name] ??= env[name];
    }
  }

  return {
    plugins: [reactRouter()],
    publicDir: false,
    server: {
      host: '127.0.0.1',
      port: Number(process.env.PORT ?? 4317),
      strictPort: true,
      cors: false,
      fs: {
        deny: [
          '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**',
          '**/.server/**', '**/agents.registered.json', '**/agents.registered.json.*.tmp',
        ],
      },
    },
  };
});
