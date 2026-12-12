# Conversation state

Use the next outbound request and the session state endpoint to verify transitions.

| Event | Expected behavior |
| --- | --- |
| Responses text delta | Render a preview. Leave history and continuation IDs unchanged. |
| Completed response with ID | Commit the turn. Use the session ID from the header, then the body, then the prior session. |
| Completed or incomplete response with ID and valid OAuth link | Save the link and continuation for a manual resend. Reject consent-only replies without a usable link. |
| Entra interaction required | Preserve the draft for the same account. Resume through the callback. |
| Failed or interrupted stream | Keep the previous turn and streamed request draft. Release the busy flag even during token refresh. |
| New chat | Clear messages, draft and protocol continuation IDs. |
| A2A input required | Carry task and context IDs into the next SendMessage. |
| A2A completed task | Retain the context and drop the task ID. |
| A2A Hosted rejects context as unsupported | Retry once without context and use single-turn mode. |

Run both protocols when changing shared state. Never automatically replay a side-effecting
decision whose execution is uncertain. For future approval flows, test reloads, duplicate
submissions and partial final output before enabling retries.
