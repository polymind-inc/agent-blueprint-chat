# Contributing

Use the Node.js version in [`.nvmrc`](.nvmrc) and install dependencies from `package-lock.json`.

```sh
npm ci
npm run dev
```

Open [http://localhost:4317](http://localhost:4317). To test sign-in or send a message to a real agent, follow the [Entra setup](README.md#set-up-microsoft-entra-id) and [Foundry setup](README.md#connect-a-foundry-agent).

## Verify changes

```sh
npm test
npm run build
```

Run both commands with `npm run verify`. See [the verification guide](docs/testing.md)
for focused checks, Playwright setup and the container smoke test.
Read [the architecture overview](ARCHITECTURE.md) before changing service boundaries.

GitHub Actions runs these checks on Ubuntu and Windows for pull requests and pushes to `master`. The tests use Node's test runner and mocked Entra and Foundry responses. Keep automated checks runnable without an Azure subscription or credentials.

Edit [`azuredeploy.bicep`](azuredeploy.bicep) to change the Azure deployment. Regenerate the ARM JSON that the Deploy to Azure button reads with the same Bicep version used in CI.

```sh
az bicep install --version v0.49.2
az bicep build --file azuredeploy.bicep
```

Commit both files. CI recompiles the Bicep source and checks that `azuredeploy.json` is up to date. Compilation requires no Azure sign-in.

## Open a pull request

- Describe the behavior or workflow you changed and how you verified it. Include screenshots for visible UI changes and link any related issue.
- Match the existing ESM JavaScript and JSX style. Use two-space indentation and LF line endings.
- Include `package-lock.json` updates with dependency changes. Update the README and example environment file when setup changes.
- Keep `.env.local`, `agents.registered.json`, and credentials out of Git. Use redacted examples when sharing diagnostics in issues and pull requests.
