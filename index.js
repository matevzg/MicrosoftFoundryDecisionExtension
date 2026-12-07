import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { microsoftFoundryDecisionProvider } from "./decision-provider.js";

const PROVIDER_ID = "microsoft-foundry-decisions";
const MAIN_PROVIDER_ID = "microsoft-foundry";
const AUTH_BRIDGE_MARKER = "microsoft-foundry-decisions-auth-bridge";
const SUPPORTED_MODEL_IDS = ["gpt-6-luna"];

function resolveMainModel(config, modelId) {
  const provider = config?.models?.providers?.[MAIN_PROVIDER_ID];
  if (!provider) return undefined;
  const row = provider.models?.find((entry) => entry.id === modelId);
  const baseUrl = row?.baseUrl ?? provider.baseUrl;
  if (typeof baseUrl !== "string" || baseUrl.trim() === "") return undefined;
  return { provider, row, baseUrl };
}

function createDecisionProviderDefinition(api) {
  const getRuntimeAuthForModel = api.runtime?.modelAuth?.getRuntimeAuthForModel;
  if (typeof getRuntimeAuthForModel !== "function") {
    throw new Error("Microsoft Foundry Decisions requires OpenClaw runtime model-auth support.");
  }

  return {
    label: "Microsoft Foundry Decisions",
    docsPath: "/providers/microsoft-foundry",
    auth: [],
    resolveSyntheticAuth({ config }) {
      const configured = SUPPORTED_MODEL_IDS.some((modelId) => resolveMainModel(config, modelId));
      if (!configured) return undefined;
      return {
        apiKey: AUTH_BRIDGE_MARKER,
        source: "existing Microsoft Foundry provider auth",
        mode: "api-key",
      };
    },
    async prepareRuntimeAuthV2(context) {
      context.signal?.throwIfAborted();
      const main = resolveMainModel(context.config, context.model.id);
      if (!main) return undefined;

      const model = {
        ...main.row,
        ...context.model,
        provider: MAIN_PROVIDER_ID,
        id: context.model.id,
        api: main.row?.api ?? main.provider.api ?? context.model.api ?? "openai-responses",
        baseUrl: main.baseUrl,
        headers: main.row?.headers ?? main.provider.headers ?? context.model.headers,
      };
      const auth = await getRuntimeAuthForModel({
        model,
        cfg: context.config,
        ...(context.workspaceDir ? { workspaceDir: context.workspaceDir } : {}),
      });
      context.signal?.throwIfAborted();
      if (auth?.mode !== "api-key" || typeof auth.apiKey !== "string" || auth.apiKey.length === 0) {
        return undefined;
      }

      return {
        apiKey: auth.apiKey,
        baseUrl: auth.baseUrl ?? main.baseUrl,
        ...(auth.request ? { request: auth.request } : {}),
      };
    },
  };
}

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "Microsoft Foundry Decisions",
  description: "OpenClaw Decision provider for Microsoft Foundry GPT-6 Luna using the existing API-key profile.",
  register(api) {
    api.registerDecisionProvider({
      ...microsoftFoundryDecisionProvider,
      provider: createDecisionProviderDefinition(api),
    });
  },
});
