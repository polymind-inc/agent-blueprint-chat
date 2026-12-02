# Agent Blueprint Chat

Agent Blueprint Chat is a local chat UI for testing Microsoft Foundry agents that use **Agent Blueprint** authorization. It supports Responses API v1 and A2A v1.0, with Microsoft Entra ID sign-in and a per-agent debug panel.

## Quick start

Use [Node.js 26 LTS](https://nodejs.org/en/download) version 26.14.0 or later in the 26.x series. The development version is pinned in [`.nvmrc`](.nvmrc).

```sh
npm ci
npm run dev
```

Open [http://localhost:4317](http://localhost:4317). The sidebar starts empty. You can add an agent before signing in, then follow the Entra setup below to send messages.

To run the built application locally:

```sh
npm run build
npm start
```

## Set up Microsoft Entra ID

1. Register a client application in Microsoft Entra ID and copy its **Application (client) ID**. For a single-tenant registration, also copy its **Directory (tenant) ID** from the registration's **Overview** page.
2. Under **Authentication**, register `http://localhost:4317/auth/callback` on one platform:

   | Platform | Local configuration |
   | --- | --- |
   | **Mobile and desktop applications** | Leave `ENTRA_CLIENT_SECRET` blank. |
   | **Web** | Set `ENTRA_CLIENT_SECRET` to the secret **Value** from **Certificates & secrets**. |

3. Copy [`.env.example`](.env.example) to `.env.local`, set the client ID and tenant ID, and restart the server. Leave the tenant ID blank if you use a multitenant registration and want users to sign in from any Entra organization. The app uses the tenant from the validated ID token when requesting delegated tokens.
4. Open the app and select **Sign in with Entra ID**. The signed-in account appears at the bottom of the sidebar.

```dotenv
ENTRA_CLIENT_ID=<application-client-id>
ENTRA_TENANT_ID=<directory-tenant-id>
ENTRA_CLIENT_SECRET=
```

Both `npm run dev` and `npm start` read `.env` and `.env.local`. When the same setting appears in both, `.env.local` takes precedence. `npm run dev` also reads `.env.development` and `.env.development.local`, which take precedence over the other files; `npm start` ignores them, so keep settings you need in both modes in `.env.local`. Shell environment variables take precedence over all of these files. To use a different port, set the `PORT` environment variable before starting the server and use that port in your localhost redirect URI.

See [Microsoft Entra redirect URI guidance](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url#localhost-exceptions) and the [authorization code flow reference](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).

## Connect a Foundry agent

1. Enable the `AgentBlueprint` authorization scheme and your chosen protocol on the agent's stable endpoint. For A2A, also configure incoming A2A and an Agent Card. The target endpoint must accept an Agent Blueprint delegated token for the operation you want to test. [Agent Blueprint setup](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-agent-endpoint-authorization#configure-agent-blueprint-access-preview) · [Incoming A2A setup](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/enable-agent-to-agent-endpoint)
2. Find the agent's `blueprint.client_id` and configure the chat application's delegated permission. The default scope is `api://<blueprint-client-id>/access_agent`. Use the fully qualified scope if the resource URI or permission name was customized. Arrange preauthorization or consent as required by your tenant. If the endpoint uses `allowed_clients` or `allowed_principals`, verify the chat application's client ID and the signed-in user's object ID against the relevant rules.
3. Select **Add agent** and enter the protocol, endpoint URL, and delegated scope. The display name is optional. Use a separate registration for each protocol you want to test. **Edit** opens the registration for changes or deletion.

Use the following URL prefix and append the suffix for your protocol.

```text
https://<account>.services.ai.azure.com/api/projects/<project>/agents/<agent>/endpoint/protocols/
```

| Protocol | Endpoint suffix |
| --- | --- |
| Responses API v1 | `openai/responses` or `openai/responses?api-version=v1` |
| A2A v1.0 | `a2a` or the v1.0 Agent Card URL ending in `a2a/agentCard/v1.0` |

If Entra requires additional consent, the app restores your draft after the redirect. Send the message again from the composer.

### Supported behavior

- Responses API conversations carry `previous_response_id` and reuse a Hosted Agent's `agent_session_id` when available. For user-scoped Hosted Agent sessions, see [Microsoft Foundry session isolation](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/isolate-sessions-per-user).
- A2A uses JSON-RPC `SendMessage` with the `A2A-Version: 1.0` header. It carries `contextId` and sends `taskId` when the agent requests follow-up input. If a Hosted Agent explicitly rejects continuation, the app retries without those IDs and switches that conversation to single-turn calls.
- The app supports text chat and non-streaming responses. Azure RBAC-only endpoints and agents using the Microsoft Copilot harness are outside the app's scope. Tool requests and approvals can appear in the UI as metadata for inspection.
- Agents are added explicitly through the sidebar. Registrations are saved in the ignored `agents.registered.json` file. **New chat** clears the app's conversation history and continuation IDs for the selected registration. Foundry handles retention for any data sent to its service.

## Inspect and troubleshoot requests

Open **Debug** and turn on **Record diagnostics** for the selected agent. The panel shows the last 20 recorded send attempts, including token refresh and consent, Foundry request IDs, HTTP status, timing, and protocol-specific metadata. **Copy diagnostics** copies a run as JSON. Diagnostics and chat history are kept in memory for the browser session and cleared on sign-out or server restart.

When a Responses API reply includes tool-call items, expand **Tool activity** to see reported tool names, states, call IDs, and available counts. Tool arguments, raw tool results, and internal reasoning are excluded from the tool display and diagnostic records. The debug recorder also excludes chat text and credentials. [Foundry tool-call response items](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/runtime-components#print-tool-calls-from-a-response)

| Symptom | What to check |
| --- | --- |
| Entra `AADSTS7000218` | Check which platform owns the redirect URI. A Web redirect URI requires the client secret **Value**. [Microsoft's troubleshooting guide](https://learn.microsoft.com/en-us/troubleshoot/entra/entra-id/app-integration/confidential-client-application-authentication-error-aadsts7000218) |
| Foundry HTTP 401 or 403 | Check the endpoint authorization scheme, the Blueprint scope, and the audience, tenant, client, principal, and scope rules enforced by the endpoint. [Token-validation rules](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-agent-endpoint-authorization#token-validation-rules) |
| A2A `SendMessage` returns 403 | The app checks the v1.0 Agent Card with the same token. Use the Card status and the original request ID to investigate. [Verify the Agent Card](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/enable-agent-to-agent-endpoint#verify-the-agent-card) |

## Development and data handling

The app uses React, React Router Framework Mode, and Vite. The built server uses the React Router adapter for Express. Browser UI, API routes, and the Entra callback share the same localhost origin.

See the [contribution guide](CONTRIBUTING.md) for local checks and pull requests.

- `app/components/` contains the chat UI, registration dialog, and debug panel.
- `app/routes/` handles page loading, API calls, and the Entra callback.
- `app/.server/` handles Entra authentication, Foundry requests, sessions, diagnostics, and local registration storage.
- `test/` contains Node.js tests with mocked Entra and Foundry services.

```sh
npm test
npm run build
```

The server binds to loopback for local development. Keep `.env.local`, client secrets, and Agent registrations out of version control. The project tracks `.env.example` as a blank configuration template.

## License

This project is licensed under the [MIT License](LICENSE).
