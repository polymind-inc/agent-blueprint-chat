# Repository guidance

Use the Node.js version in `.nvmrc` and install dependencies with `npm ci`. Follow [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and pull requests.

- Follow the surrounding ESM JavaScript and JSX style. Keep route modules focused on HTTP handling and put Entra, Foundry, session, and registry logic in `app/.server/`.
- Keep credentials and delegated tokens server-side. Preserve the loopback binding and keep credentials, chat text, and raw tool data out of diagnostics.
- When changing protocol handling, check the affected Responses API and A2A behavior. Use mocked service responses for automated tests and keep local registries and credentials out of fixtures.
- Run `npm test` and `npm run build` before handing off a code change. Update `README.md` for user-facing setup changes and `.env.example` when supported configuration changes.

Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing service boundaries. Use the
[verification guide](docs/testing.md) to select focused checks. For bug fixes, reproduce
the failure in a test first. Keep [protocol transitions](docs/protocols.md) and
[data handling rules](docs/security.md) consistent with the implementation.
