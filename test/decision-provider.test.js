import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import plugin from "../index.js";
import {
  buildFoundryDecisionPayload,
  decodeFoundryDecisionResponse,
  isFoundryDecisionsBaseUrl,
  MODEL_IDS,
  PROVIDER_ID,
} from "../decision-provider.runtime.js";
import { ModelInferenceCapabilitiesSchema, validateDecisionBatchV2 } from "openclaw/plugin-sdk/decisions";

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, "openclaw.plugin.json"), "utf8"));
const mainBaseUrl = "https://example-resource.cognitiveservices.azure.com/openai/v1";

const batch = {
  state: { type: "text", text: "A synthetic routing and scoring fixture." },
  questions: {
    predicate: {
      type: "boolean",
      instructions: "Is this a synthetic fixture?",
      criteria: { true: "It is synthetic.", false: "It is not synthetic." },
    },
    route: {
      type: "choice",
      instructions: "Choose the best handling team.",
      criteria: { support: "Technical help.", billing: "Payments." },
    },
    urgency: {
      type: "score",
      instructions: "Rate the urgency.",
      criteria: ["Routine", "Important", "Urgent"],
    },
  },
};

function makeResponse(modelId) {
  return {
    model: modelId,
    answers: [
      { type: "predicate", name: "predicate", probability: 0.98 },
      {
        type: "choice",
        name: "route",
        choice: "support",
        probabilities: [
          { value: "support", probability: 0.9 },
          { value: "billing", probability: 0.1 },
        ],
        confidence: 0.87,
      },
      {
        type: "score",
        name: "urgency",
        score: 1.1,
        probabilities: [
          { value: 0, label: "0", probability: 0.1 },
          { value: 1, label: "1", probability: 0.7 },
          { value: 2, label: "2", probability: 0.2 },
        ],
        confidence: 0.55,
      },
    ],
    usage: { input_tokens: 123, output_tokens: 7 },
  };
}

test("manifest exposes only the supported Foundry Luna deployment as a typed-only decision", () => {
  assert.equal(PROVIDER_ID, "microsoft-foundry-decisions");
  assert.deepEqual(MODEL_IDS, ["gpt-6-luna"]);
  assert.notEqual(PROVIDER_ID, "microsoft-foundry");
  assert.equal(manifest.id, PROVIDER_ID);
  assert.deepEqual(manifest.providers, [PROVIDER_ID]);
  assert.deepEqual(manifest.contracts.decisionProviders, [PROVIDER_ID]);
  assert.equal(manifest.contracts.imageGenerationProviders, undefined);
  assert.equal(manifest.providerAuthChoices, undefined);
  assert.deepEqual(Object.keys(manifest.modelCatalog.providers), [PROVIDER_ID]);
  assert.equal(manifest.modelCatalog.providers[PROVIDER_ID].baseUrl, undefined);

  const models = manifest.modelCatalog.providers[PROVIDER_ID].models;
  assert.deepEqual(models.map((model) => model.id), MODEL_IDS);
  for (const model of models) {
    assert.equal(model.inference.chat, false);
    const inference = ModelInferenceCapabilitiesSchema.parse(model.inference);
    assert.equal(inference.decision.protocol, PROVIDER_ID);
    assert.deepEqual(Object.keys(inference.decision.questions).sort(), ["boolean", "choice", "score"]);
  }
});

test("sidecar registers only Decision and reuses the main provider auth through the host API", async () => {
  const registrations = [];
  const authLookups = [];
  const fixtureKey = "synthetic-test-key";
  plugin.register({
    runtime: {
      modelAuth: {
        async getRuntimeAuthForModel(params) {
          authLookups.push(params.model);
          return {
            apiKey: fixtureKey,
            mode: "api-key",
            profileId: "microsoft-foundry:default",
            source: "unit-test profile",
            baseUrl: mainBaseUrl,
            request: { auth: { mode: "header", headerName: "api-key", value: fixtureKey } },
          };
        },
      },
    },
    registerDecisionProvider(provider) { registrations.push(provider); },
    registerProvider() { assert.fail("sidecar must not register a chat provider"); },
    registerImageGenerationProvider() { assert.fail("sidecar must not register image generation"); },
  });

  assert.equal(registrations.length, 1);
  const provider = registrations[0];
  assert.equal(provider.id, PROVIDER_ID);
  assert.equal(provider.provider.label, "Microsoft Foundry Decisions");
  assert.deepEqual(provider.provider.auth, []);
  assert.equal(provider.contractVersion, 2);

  const config = {
    models: {
      providers: {
        "microsoft-foundry": {
          api: "openai-responses",
          baseUrl: mainBaseUrl,
          models: MODEL_IDS.map((id) => ({ id, api: "openai-responses", baseUrl: mainBaseUrl })),
        },
      },
    },
  };
  const synthetic = provider.provider.resolveSyntheticAuth({ config, provider: PROVIDER_ID });
  assert.ok(synthetic?.apiKey);
  assert.equal(synthetic.mode, "api-key");
  assert.equal(provider.provider.resolveSyntheticAuth({ config: {}, provider: PROVIDER_ID }), undefined);

  for (const modelId of MODEL_IDS) {
    const prepared = await provider.provider.prepareRuntimeAuthV2({
      config,
      workspaceDir: "/workspace/test-agent",
      model: { provider: PROVIDER_ID, id: modelId, api: "openai-responses" },
      apiKey: synthetic.apiKey,
      authMode: synthetic.mode,
    });
    assert.equal(prepared.apiKey, fixtureKey);
    assert.equal(prepared.baseUrl, mainBaseUrl);
    assert.equal(authLookups.at(-1).provider, "microsoft-foundry");
    assert.equal(authLookups.at(-1).id, modelId);
  }
});

test("Azure endpoint validation rejects non-Azure and unsafe URLs", () => {
  assert.equal(isFoundryDecisionsBaseUrl(mainBaseUrl), true);
  assert.equal(isFoundryDecisionsBaseUrl("https://api.openai.com/v1"), false);
  assert.equal(isFoundryDecisionsBaseUrl("http://example-resource.cognitiveservices.azure.com/openai/v1"), false);
  assert.equal(isFoundryDecisionsBaseUrl(`${mainBaseUrl}?x=1`), false);
  assert.equal(isFoundryDecisionsBaseUrl("https://example-resource.cognitiveservices.azure.com.evil.example/openai/v1"), false);
});

test("typed batch encodes and decodes the supported Foundry Luna deployment", () => {
  assert.equal(validateDecisionBatchV2(batch), true);
  for (const modelId of MODEL_IDS) {
    const request = buildFoundryDecisionPayload(batch, modelId);
    assert.equal(request.model, modelId);
    assert.equal(request.questions[0].type, "predicate");
    assert.equal(request.questions[1].choices.length, 2);
    assert.deepEqual(request.questions[2].levels.map((level) => level.label), ["0", "1", "2"]);

    const result = decodeFoundryDecisionResponse(batch, makeResponse(modelId), modelId);
    assert.ok(result);
    assert.equal(result.model, modelId);
    assert.equal(result.answers.predicate.probabilityTrue, 0.98);
    assert.equal(result.answers.route.choice, "support");
    assert.deepEqual(result.answers.urgency.probabilities, [0.1, 0.7, 0.2]);
    assert.deepEqual(result.usage, { inputTokens: 123, outputTokens: 7 });
    assert.equal(decodeFoundryDecisionResponse(batch, { model: modelId, answers: [] }, modelId), undefined);
  }
  assert.equal(buildFoundryDecisionPayload(batch, "gpt-unknown"), undefined);
  assert.equal(buildFoundryDecisionPayload(batch, "gpt-6.1-terra"), undefined);
});
