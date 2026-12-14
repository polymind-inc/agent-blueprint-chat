# Verification guide

Use the Node.js version in `.nvmrc` and run `npm ci`. Run `npm run verify` before
handoff. It runs the full Node test suite and the production build.

| Change | Additional checks |
| --- | --- |
| Responses, A2A, SSE or session state | `npm run test:protocol` |
| OAuth links, tool metadata, diagnostics or logging | `npm run test:security` |
| Sign-in, tenant restrictions or token handling | Run both focused suites |
| Browser behavior or chat transport | Build, then run `npm run test:e2e` |
| Docker image, startup or deployment | Run the container check below and follow the [Bicep instructions](../CONTRIBUTING.md) |

## Writing a regression test

Add a failing case under `test/*.test.mjs`. Use `responsesChat` from
`test/helpers/chat.mjs` for a signed-in session and `foundryResponse` from
`test/helpers/foundry.mjs` for JSON or SSE. Supply synthetic events before the final
response, or omit the final result to simulate interruption. Assert visible state and
the next outbound request. See `test/consent.test.mjs` for both transports.

For custom authentication or multiple agents, combine `mockEntra`, `start` and
`signIn`. Each call to the browser factory returned by `start` has a separate cookie.
Pass an isolated temporary directory for persistence tests. Never use a real registry.

## Browser checks

Install the headless browser once and repeat after Playwright upgrades.

```sh
npx playwright install chromium --only-shell
npm run build
npm run test:e2e
```

On Linux CI, add `--with-deps` to the install command. The test starts the built
app on an ephemeral loopback port with a temporary registry, synthetic sign-in and
mocked Foundry. It blocks external browser requests. Clipboard writes are captured
inside the test page. Rebuild after application changes.

## Container startup

With Docker for Linux containers, Bash, curl and jq installed, leave local port 4317 free.

```sh
docker build --platform linux/amd64 --tag chat-ci .
bash scripts/check-container.sh chat-ci
```

CI and the GitHub Release publication workflow check registration locking and
temporary registry writes using the same script. The release workflow pushes the
image to GitHub Container Registry after the check succeeds.
