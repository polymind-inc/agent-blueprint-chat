# Agent Blueprint Chat

Agent Blueprint Chat is a chat UI for testing Microsoft Foundry agents that use **Agent Blueprint** authorization. It supports Responses API v1 and A2A v1.0, with Microsoft Entra ID sign-in and a per-agent debug panel.

## Deploy to Azure

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fpolymind-inc%2Fagent-blueprint-chat%2Fmaster%2Fazuredeploy.json)

The [ARM template](azuredeploy.json), generated from [`azuredeploy.bicep`](azuredeploy.bicep), creates an [Azure Container Apps Express](https://learn.microsoft.com/en-us/azure/container-apps/express-overview) environment and app with public HTTPS ingress. It keeps one replica running to preserve in-memory sessions between requests. The replica uses consumption-based compute.

1. In Microsoft Entra ID, create a single-tenant app registration and a client secret. Copy the **Directory (tenant) ID**, **Application (client) ID**, and client secret **Value**.
2. Select **Deploy to Azure**, choose a subscription and resource group, and select an Express-supported region. Enter the three Entra values, then select **Review + create**. **Container Image** defaults to the project's public GitHub Container Registry image. You can specify another public `linux/amd64` image or pin a build by tag or digest.
3. In the completed deployment's **Outputs**, copy `entraRedirectUri`. In the Entra app registration, open **Authentication** and add that URI to the **Web** platform.
4. Open `webAppUrl` from the deployment outputs, sign in, and [connect a Foundry agent](#connect-a-foundry-agent).

### Connect the Express environment to a virtual network

For VNet egress, prepare a dedicated subnet delegated to `Microsoft.App/environments` in the same region as the Express environment. In the **Deploy to Azure** form, set **Infrastructure Subnet Id** (`infrastructureSubnetId`) to the subnet's full resource ID. Leave it blank to use Azure-managed networking. [Express networking](https://learn.microsoft.com/en-us/azure/container-apps/express-overview#supported-features)

```sh
az network vnet subnet show --resource-group <vnet-resource-group> \
  --vnet-name <vnet-name> --name <subnet-name> --query id -o tsv
```

Set the subnet when creating the Express environment. For an existing deployment using Azure-managed networking, use a different **Container App Name** to create a new app and environment, then register the new `entraRedirectUri`. With VNet egress enabled, the web app still accepts public HTTPS traffic.

### Agent registrations

Signed-in users in the configured tenant share and can edit the app's agent registrations. The Express deployment mounts an `EmptyDir` volume at `/data`, where the container writes `agents.registered.json`. Registrations survive a container restart within the same replica. A replacement replica, including one created by a new deployment, starts with an empty volume. Chat history and diagnostics are scoped to each browser session and clear when the process restarts.

The project image runs the server as root so it can write to the mounted directory. On a host that supports persistent volumes, mount a writable directory at `/data`, or point `AGENT_REGISTRY_DIR` to the mount location. Azure Files mounts require standard Container Apps. [Container Apps storage mounts](https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts).

### Publish an image

Maintainers can run [**Publish container image**](.github/workflows/publish-image.yml) on `master` to build the [`Dockerfile`](Dockerfile) and publish `latest` and `sha-<commit>` tags to GitHub Container Registry. For the default image to work with the button, set the package visibility to **Public** after its first publish. To update an existing deployment, set its image to the new `sha-<commit>` tag. [GitHub package visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).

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

Local runs save `agents.registered.json` in the working directory. Set `AGENT_REGISTRY_DIR` to use another existing writable directory.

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

- Responses API replies appear as they are generated. Completed turns are saved to the conversation with their tool activity. Follow-ups carry `previous_response_id` and reuse a Hosted Agent's `agent_session_id` when available. For user-scoped Hosted Agent sessions, see [Microsoft Foundry session isolation](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/isolate-sessions-per-user).
- When the Responses API requests OAuth consent for a tool, choose **Authorize access** in the reply. Complete consent in the new tab, then return to the chat and resend your message to continue from the consent response. [Foundry OAuth consent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/mcp-authentication#flow-using-oauth-identity-passthrough)
- A2A displays the full reply when JSON-RPC `SendMessage` returns. Requests include the `A2A-Version: 1.0` header, carry `contextId`, and include `taskId` when the agent requests follow-up input. If a Hosted Agent explicitly rejects continuation, the app retries without those IDs and switches that conversation to single-turn calls.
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

The app uses React, React Router Framework Mode, and Vite. The built server uses the React Router adapter for Express. Browser UI, API routes, and the Entra callback share the same origin.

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
