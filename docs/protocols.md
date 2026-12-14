# Conversation state

Use the next outbound request and the session state endpoint to verify transitions.

| Event | Expected behavior |
| --- | --- |
| Responses text delta | Render a preview. Leave history and continuation IDs unchanged. |
| Completed response with ID | Commit the turn. Use the session ID from the header, then the body, then the prior session. |
| Completed or incomplete response with ID and valid OAuth link | Save the link and continuation for a manual resend. Reject consent-only replies without a usable link. |
| Entra interaction required | Preserve the draft for the same account. Resume through the callback. |
| Concurrent incremental Entra consent | Match each signed-in agent consent callback to its own pending OAuth state. Consume that state once. |
| Initial Entra sign-in completes | Rotate the session cookie and invalidate other pending sign-ins to keep the established account. |
| Incremental Entra consent expires | Keep the signed-in session and draft. Retry the action that required consent. |
| Failed or interrupted stream | Keep the previous turn and streamed request draft. Release the busy flag even during token refresh. |
| Result lost or gateway error | Refresh the conversation. If the browser retries the same committed turn, return the stored conversation without calling Foundry again while the turn is in history. |
| State endpoint unavailable after a lost result | Keep checking with bounded requests. Allow a manual retry with the same turn ID while the outcome is unknown. |
| Browser reloads with a turn in progress | Show the pending turn from session state. Refresh the conversation until the turn settles before enabling another send for that agent. |
| New chat | Clear messages, draft and protocol continuation IDs. |
| A2A input required | Carry task and context IDs into the next SendMessage. |
| A2A completed task | Retain the context and drop the task ID. |
| A2A Hosted rejects context as unsupported | Retry once without context and use single-turn mode. |

Run both protocols when changing shared state. Never automatically replay a side-effecting
decision whose execution is uncertain.

## MCP approvals

Merge streamed approvals with final output by ID and output position. Use the same
order for tool activity, approval choices and the decisions submitted to Foundry.
Resolve decisions to original request IDs on the server. Reloading during submission must leave
the controls disabled until the server records the outcome.

Only a confirmed deployment or endpoint rejection allows another attempt after
dispatch. Generic validation errors may come from an agent after a tool ran. Mark
these outcomes uncertain, block resubmission and let the user start a new chat.
