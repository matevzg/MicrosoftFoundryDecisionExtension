# Microsoft Foundry Decision Extension for OpenClaw

Decision-only OpenClaw sidecar for Microsoft Foundry GPT-6 Luna (`gpt-6-luna`). Once loaded it appears in the Control UI Decision picker as:

```text
microsoft-foundry-decisions/gpt-6-luna
```

## Install

From a checkout of this repository:

```sh
openclaw plugins install ./microsoft-foundry-decision-extension
```

The plugin is a sidecar: it loads next to the bundled `microsoft-foundry` plugin and reuses that provider's API key. Select `microsoft-foundry-decisions/gpt-6-luna` in the Control UI Decision picker, or set it as a decision-model override.

## What it does

- Registers only a V2 Decision provider (`api.registerDecisionProvider`, `contractVersion: 2`).
- Sends Boolean, Choice, and Score questions to `POST <foundry-base-url>/openai/v1/decisions` for the model ID `gpt-6-luna`.
- Does not register chat inference or image generation, and does not replace the bundled `microsoft-foundry` plugin.

## Provider identity

OpenClaw requires the plugin that owns a provider ID to own its Decision executor. This sidecar therefore uses its own provider ID, `microsoft-foundry-decisions`, instead of attaching to the bundled `microsoft-foundry` provider. Both plugins can load at the same time.

## Auth

No second key profile and no copied key. `prepareRuntimeAuthV2` calls the host `api.runtime.modelAuth.getRuntimeAuthForModel` helper for the existing `microsoft-foundry` route, then uses the returned API key and base URL in memory. The bridge is API-key only; Microsoft Entra ID is not implemented.

## Requirements

- OpenClaw `2026.11.10` (the plugin API is experimental and pinned to this cohort).
- A configured `microsoft-foundry` provider with a `gpt-6-luna` deployment, including its API key.

## Limits

- Up to 400 questions per request.
- Text or JSON state.
- Boolean, Choice (2+ options), and Score questions.
- Response bodies are capped at 1 MiB.

## Local development

With the host `openclaw` package resolvable from `node_modules` (it is a peer dependency):

```sh
npm test
node --check index.js
node --check decision-provider.js
node --check decision-provider.runtime.js
```

Tests are offline. No live endpoint test, plugin load, or Gateway restart is performed by these tests. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the design notes.

## License

[MIT](./LICENSE)
