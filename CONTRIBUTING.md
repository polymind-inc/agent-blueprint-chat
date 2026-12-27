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

## Publish a container image

Publish a GitHub Release from the commit you want to ship. The commit must contain the image publication workflow. Use a new tag such as `v1.2.3` for a stable release or `v1.2.3-rc.1` for a prerelease. To update the default Azure deployment image, mark the stable release as Latest when publishing it.

On the release form, select **Generate release notes** and review the result before publishing. Pull request labels group the notes into features and improvements, bug fixes, and dependency updates. Pull requests without a matching label appear under **Other changes**. [Release notes configuration](.github/release.yml) · [GitHub's release notes guide](https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes)

The workflow builds and smoke-tests the `linux/amd64` image before pushing the release tag and `sha-<commit>` to GitHub Container Registry. It also pushes `latest` if GitHub marks the stable release as Latest when the workflow publishes the image. [GitHub Actions release events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release)

## Branch Naming

Contributors and coding agents should start new work branches from `master` and name them `<type>/<short-description>`. Choose the type by the main purpose of the pull request.

| Type | Use for | Example |
| --- | --- | --- |
| `feat` | New features and enhancements | `feat/stream-agent-replies` |
| `fix` | Bug fixes | `fix/chat-timeout` |
| `docs` | Documentation changes | `docs/update-release-guide` |
| `deps` | Dependency updates | `deps/update-react-router` |
| `chore` | Refactoring, tests, CI and other maintenance | `chore/simplify-session-validation` |

Use a short English description with lowercase letters, digits and hyphens between words. Leave issue numbers for the pull request description. Do not use tool-specific or contributor-specific prefixes such as `codex/` or `copilot/`.

Automated dependency update tools such as Dependabot may keep their generated branch names.

## Open a pull request

- Describe the behavior or workflow you changed and how you verified it. Include screenshots for visible UI changes and link any related issue.
- Match the existing ESM JavaScript and JSX style. Use two-space indentation and LF line endings.
- Include `package-lock.json` updates with dependency changes. Update the README and example environment file when setup changes.
- Keep `.env.local`, `agents.registered.json`, and credentials out of Git. Use redacted examples when sharing diagnostics in issues and pull requests.

## Automatic labels

The **Bug report** and **Feature request** issue forms add `bug` and `enhancement`, respectively. The PR workflow uses [branch names](#branch-naming) to add these labels to pull requests. PRs from `fix/`, `bugfix/` and `hotfix/` branches receive `bug`. PRs from `feat/` and `feature/` branches receive `enhancement`. Generated release notes use these labels to group changes.

The PR workflow adds `dependencies` when `package-lock.json` changes, regardless of the branch name. It also labels documentation, GitHub Actions and JavaScript changes. See the [PR labeling rules](.github/labeler.yml).
