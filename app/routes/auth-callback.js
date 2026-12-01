import { chat } from '../.server/runtime.js';

export function loader({ request }) {
  return chat(request, 'callback');
}
