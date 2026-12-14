# Agent Blueprint Chat

Chat with your Microsoft Foundry agents using your Microsoft Entra ID account. Agent Blueprint Chat lets you try an agent in your browser, send follow-up messages, and inspect request diagnostics when a reply fails.

Deploy the chat app to Azure Container Apps Express, then connect a Foundry agent that has Agent Blueprint authorization and either Responses API v1 or A2A v1.0 enabled.

[Deploy to Azure](#deploy-to-azure) · [Connect an agent](#connect-a-foundry-agent) · [Troubleshoot](#inspect-and-troubleshoot-requests) · [Run locally (optional)](#run-locally-optional)

## Deploy to Azure

The deployment creates a public HTTPS URL and runs one replica on Azure Container Apps Express with consumption-based compute. [Azure Container Apps Express](https://learn.microsoft.com/en-us/azure/container-apps/express-overview)

### Create a Microsoft Entra app registration

1. In the [Microsoft Entra admin center](https://entra.microsoft.com/), switch to the tenant whose users will sign in. Open **Entra ID → App registrations → New registration**.
2. Enter a name, such as **Agent Blueprint Chat**, and choose the single-tenant option under **Supported account types**. Leave **Redirect URI** blank for now. The deployment provides the URL in a later step. Select **Register**. [App registration guide](https://learn.microsoft.com/en-gb/entra/identity-platform/quickstart-register-app)
3. On the app registration’s **Overview** page, copy the **Directory (tenant) ID** and **Application (client) ID**.
4. Open **Certificates & secrets → Client secrets → New client secret**. Enter a description, choose an expiration, and select **Add**. Copy the secret’s **Value** before leaving the page. You’ll enter it in Azure as the client secret. [Client secret guide](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials)

### Create the Azure deployment

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fpolymind-inc%2Fagent-blueprint-chat%2Fmaster%2Fazuredeploy.json)

1. Select **Deploy to Azure**. Choose your subscription, resource group, and an Express-supported region. If your agent requires VNet egress, [configure it before creating the deployment](#configure-virtual-network-egress).
2. Enter the **Directory (tenant) ID** for `entraTenantId`, the **Application (client) ID** for `entraClientId`, and the client secret **Value** for `entraClientSecret`. Select **Review + create**, then **Create**.

### Register the redirect URI and sign in

1. When the deployment finishes, open its **Outputs** in the Azure portal and copy `entraRedirectUri`. Use the full HTTPS URI, including `/auth/callback`.
2. In the same Entra app registration, open **Authentication → Redirect URI configuration → Add Redirect URI**. Select **Web**, paste `entraRedirectUri`, and select **Configure**. [Redirect URI guide](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri)
3. Open `webAppUrl` from the Azure deployment outputs and select **Sign in with Entra ID**. Then [connect your Foundry agent and send a message](#connect-a-foundry-agent).

## Connect a Foundry agent

1. Enable `AgentBlueprint` authorization and your chosen protocol on the agent's stable endpoint. For A2A, configure incoming A2A and an Agent Card. [Agent Blueprint setup](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-agent-endpoint-authorization#configure-agent-blueprint-access-preview) · [Incoming A2A setup](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/enable-agent-to-agent-endpoint)
2. Configure the chat app's delegated permission and arrange preauthorization or consent as required by your tenant. The default scope is `api://<blueprint-client-id>/access_agent`, where `<blueprint-client-id>` is the agent's `blueprint.client_id`. If you customized the resource URI or permission name, use the full scope. When the endpoint sets `allowed_clients` or `allowed_principals`, check that the chat app's client ID or the signed-in user's object ID satisfies the corresponding rule.
3. In the sidebar, select **Add agent** and enter the protocol, endpoint URL, and delegated scope. The display name is optional. Create a separate registration for each protocol you want to try. Use **Edit** to update or delete a registration.

Append the protocol path below to this endpoint prefix.

```text
https://<account>.services.ai.azure.com/api/projects/<project>/agents/<agent>/endpoint/protocols/
```

| Protocol | Path | What to expect |
| --- | --- | --- |
| Responses API v1 | `openai/responses` or `openai/responses?api-version=v1` | Replies appear as they’re generated when streaming is available. Follow-up messages continue the conversation. |
| A2A v1.0 | `a2a` or `a2a/agentCard/v1.0` | Replies appear when complete. If a Hosted Agent rejects a follow-up because it cannot continue the conversation, the app retries and treats subsequent messages as independent requests. |

### Start a chat

Select the agent in the sidebar, type a message, and select **Send**. Use **New chat** to clear the selected agent’s history in the app and start a fresh conversation. Microsoft Foundry manages retention for data sent to the service.

### Complete consent and resume a chat

- If Entra requests additional consent for the agent scope, complete the redirect. The app restores your draft so you can send it again.
- If a Responses API tool requests OAuth consent, select **Authorize access** in the reply. Complete consent in the new tab, then return to the chat and resend your message. [Foundry tool OAuth consent](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/mcp-authentication#flow-using-oauth-identity-passthrough)

## Inspect and troubleshoot requests

For the selected agent, open **Debug** and enable **Record diagnostics**. The panel keeps the last 20 recorded send attempts and shows token refresh and consent steps, Foundry request IDs, HTTP status, timing, and protocol metadata. Use **Copy diagnostics** to copy one attempt as JSON.

Expand **Tool activity** in a Responses API reply to inspect reported tool names, states, call IDs, and available counts. The display and diagnostic records omit tool arguments, raw tool results, and internal reasoning. Diagnostics also omit chat text and credentials. Chat history and diagnostics are held in memory for the browser session and clear on sign-out or server restart. [Foundry tool-call response items](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/runtime-components#print-tool-calls-from-a-response)

| Symptom | What to check |
| --- | --- |
| Entra `AADSTS7000218` | Check which platform owns the redirect URI. A **Web** redirect URI requires the client secret **Value**. [Microsoft troubleshooting guide](https://learn.microsoft.com/en-us/troubleshoot/entra/entra-id/app-integration/confidential-client-application-authentication-error-aadsts7000218) |
| Foundry HTTP 401 or 403 | Check the endpoint's authorization scheme and the token's audience, tenant, client, principal, and delegated scope against the endpoint rules. [Token validation rules](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/configure-agent-endpoint-authorization#token-validation-rules) |
| A2A `SendMessage` returns 403 | The app checks the v1.0 Agent Card with the same token. Compare the Agent Card status with the original request ID when investigating. [Verify the Agent Card](https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/enable-agent-to-agent-endpoint#verify-the-agent-card) |

## Azure deployment options

**Container Image** defaults to `ghcr.io/polymind-inc/agent-blueprint-chat:latest`, which is updated when the image for the Latest GitHub Release passes the startup check and is published. To pin a build, specify a release tag such as `v1.2.3` or a digest. You can also use another public `linux/amd64` image. [GitHub Releases](https://github.com/polymind-inc/agent-blueprint-chat/releases)

### Configure virtual network egress

To route outbound traffic through a VNet, create a dedicated subnet in the same region as the Express environment and delegate it to `Microsoft.App/environments`. Enter its full resource ID in **Infrastructure Subnet Id** (`infrastructureSubnetId`) during deployment. Leave the field blank to use Azure-managed networking. [Express networking](https://learn.microsoft.com/en-us/azure/container-apps/express-overview#supported-features)

```sh
az network vnet subnet show --resource-group <vnet-resource-group> \
  --vnet-name <vnet-name> --name <subnet-name> --query id -o tsv
```

Configure the subnet when creating the environment. To move an existing deployment from Azure-managed networking to VNet egress, deploy with a different **Container App Name** and register the new `entraRedirectUri`. The app still accepts public HTTPS traffic.

### Agent registrations on Azure

Signed-in users in the configured tenant share the same agent list and can add, edit, or remove registrations. Registrations survive container restarts within the same replica. If Azure replaces the replica, including during a deployment update, add the agents again.

If you deploy on a host with persistent storage, mount a writable directory at `/data` or set `AGENT_REGISTRY_DIR` to the mount path. Azure Files mounts require standard Container Apps. [Container Apps storage mounts](https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts)

## Run locally (optional)

Download or clone this repository, then run these commands from the project directory with Node.js 26.14.0, the version pinned in [`.nvmrc`](.nvmrc).

```sh
npm ci
npm run dev
```

Open [http://localhost:4317](http://localhost:4317). Follow the sign-in steps below, then [connect a Foundry agent](#connect-a-foundry-agent).

### Set up Microsoft Entra ID

1. Create an app registration in Microsoft Entra ID. Copy its **Application (client) ID** and, for a single-tenant registration, its **Directory (tenant) ID**.
2. Under **Authentication**, add `http://localhost:4317/auth/callback` as a redirect URI on one of these platforms. [Microsoft Entra redirect URI guidance](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url#localhost-exceptions)

   | Platform | Client secret |
   | --- | --- |
   | **Mobile and desktop applications** | Leave `ENTRA_CLIENT_SECRET` blank. |
   | **Web** | Set `ENTRA_CLIENT_SECRET` to the secret **Value** from **Certificates & secrets**. |

3. Copy [`.env.example`](.env.example) to `.env.local` in the project directory and fill in the registration values. For a multitenant registration that accepts users from any Entra organization, leave `ENTRA_TENANT_ID` blank. Keep `.env.local` private if it contains a client secret.
4. Restart the server, open the app, and select **Sign in with Entra ID**. Your account appears at the bottom of the sidebar.

### Local configuration

| Setting | Purpose |
| --- | --- |
| `ENTRA_CLIENT_ID` | Application (client) ID of the chat app registration. |
| `ENTRA_TENANT_ID` | Directory (tenant) ID for single-tenant sign-in. |
| `ENTRA_CLIENT_SECRET` | Secret value for a **Web** redirect URI. |
| `AGENT_REGISTRY_DIR` | Existing writable directory for `agents.registered.json`. Defaults to the working directory. |
| `PORT` | Shell environment variable for the local port. Defaults to `4317`. Use the same port in the redirect URI. |

## License

[MIT](LICENSE)
