# Agent Blueprint Chat

The React Router loader in `app/routes/playground.jsx` supplies the initial view. The
browser keeps unsent drafts per agent in `App.jsx`. The client in `app/client.js`
reads JSON or the app's text and result events. The server translates upstream
events before they reach the browser.

Routes pass web requests to the service created by `app/.server/runtime.js`.
Keep HTTP handling in routes and use the following server modules for behavior.

| Module | Responsibility |
| --- | --- |
| chat.js | Check origin, manage sessions and per-agent threads, serialize token refreshes and commit turns |
| entra.js | Build authorization requests, exchange codes, verify identity and refresh delegated tokens |
| foundry.js | Normalize endpoints, call the selected protocol and return proposed continuation state |
| response-tools.js and debug.js | Select safe tool summaries and diagnostic metadata |
| registry.js | Load and persist shared agent registrations |

Registrations can outlive the process. Sessions, pending sign-ins, messages, credentials
and diagnostics live in memory. A browser cookie identifies one session. Each agent
has a separate thread within that session. Changing a connection clears its threads
across sessions. Keep local servers bound to loopback. Container Apps uses a separate
ingress path with a configured HTTPS origin.

See [protocol transitions](docs/protocols.md), [data handling](docs/security.md)
and [verification](docs/testing.md).
