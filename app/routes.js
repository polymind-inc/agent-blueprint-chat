import { index, route } from '@react-router/dev/routes';

export default [
  index('routes/playground.jsx'),
  route('api/state', 'routes/state.js'),
  route('api/:operation', 'routes/api.js'),
  route('api/agents/:operation', 'routes/agent-change.js'),
  route('auth/callback', 'routes/auth-callback.js'),
];
