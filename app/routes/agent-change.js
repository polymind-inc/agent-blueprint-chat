import { chat } from '../.server/runtime.js';

export function action({ request, params }) {
  return chat(request, `agents/${params.operation}`);
}
