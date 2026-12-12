# Data handling

| Data | Browser | Debug and copied diagnostics | Server logs |
| --- | --- | --- | --- |
| Entra tokens and client secret | Never | Never | Never |
| Session cookie | HttpOnly cookie only | Never | Never |
| Chat text and drafts | Owning session and agent | Never | Never |
| Raw tool arguments and results | Never | Never | Never |
| Validated OAuth consent URL | Owning reply only | Never | Never |
| Safe request IDs and status codes | Allowed | Allowed | Allowed |

Treat upstream errors, URLs and tool fields as untrusted. Select safe metadata explicitly.
Check raw and encoded synthetic values in regression tests. Never log callback URLs,
authorization headers or response bodies. Keep hosted registrations behind tenant
sign-in. Use temporary registry paths and synthetic accounts in tests.

Consent links must use HTTPS without embedded user credentials. Inspect the original
URL and up to three rounds of percent decoding for private values. Reject decoding
errors and deeper nesting. Preserve the original URL for navigation.
