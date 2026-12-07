# Architecture

## Role

The extension is a decision-only sidecar for OpenClaw. It registers one V2 Decision provider and advertises one typed-only model row, `gpt-6-luna`. It registers no chat inference and no image generation.

## Provider identity

OpenClaw has two ownership rules that shape this design:

1. Duplicate plugin IDs do not load side by side. An explicit `plugins.load.paths` source wins and replaces the bundled source with that ID.
2. A V2 decision executor must be owned by the plugin that owns its provider ID.

A separate plugin therefore cannot attach a Decision executor to the bundled `microsoft-foundry` provider ID. This extension uses its own provider ID, `microsoft-foundry-decisions`, which yields selectors of the form `microsoft-foundry-decisions/<model-id>`.

## Decision contract

`index.js` registers the provider. `decision-provider.js` is the V2 entry point, and `decision-provider.runtime.js` contains the wire format, validation, and transport:

- Boolean questions map to `predicate` wire questions with a true/false rubric.
- Choice questions map to `choice` with the ordered criteria entries as options.
- Score questions map to `score` with one level per criteria entry.
- Requests and responses are validated with `validateDecisionBatchV2` and `validateDecisionResultV2` from `openclaw/plugin-sdk/decisions`.
- A batch is limited to 400 questions, and a response body to 1 MiB.

## Authentication

The provider creates no auth profile. `resolveSyntheticAuth` reports a synthetic marker when the main provider has a matching model row, and `prepareRuntimeAuthV2` asks the host `api.runtime.modelAuth.getRuntimeAuthForModel` helper for the runtime credentials of the existing `microsoft-foundry` route. The returned API key and base URL are kept in memory for the request. This bridge supports API-key auth only; Entra ID is not implemented.

## Transport

Requests use `node:https` directly with:

- HTTPS only, no credentials or query string in the base URL, and a hostname under an Azure OpenAI or Cognitive Services suffix.
- A fixed `/openai/v1/decisions` request path.
- DNS resolution pinned to public addresses only, with no redirects.
- Credential headers from the model row stripped before the `api-key` header is set.
- The caller abort signal and decision deadline propagated, with bounded response reads.

HTTP errors map to decision unavailability reasons: 401/403 to `authentication`, 429 to `rate-limited` (with `retryAfterMs` when provided), 400/413/422 to `unsupported-input`, and other failures to `transport` or `invalid-response`.

## Tests

`test/decision-provider.test.js` runs offline and covers the manifest, decision-only registration, shared-auth preparation, URL validation, and typed request/response encoding and decoding.
