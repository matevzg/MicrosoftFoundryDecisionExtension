import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  validateDecisionBatchV2,
  validateDecisionResultV2,
} from "openclaw/plugin-sdk/decisions";

export const PROVIDER_ID = "microsoft-foundry-decisions";
export const MODEL_IDS = Object.freeze(["gpt-6-luna"]);
export const DEFAULT_MODEL_ID = MODEL_IDS[0];
export const MAX_QUESTIONS = 400;
export const MAX_RESPONSE_BYTES = 1_048_576;

export const DECISION_CAPABILITIES = Object.freeze({
  protocol: "microsoft-foundry-decisions",
  input: ["text"],
  reasoning: { modes: ["auto"] },
  questions: {
    boolean: { probabilities: "boolean", abstention: false },
    choice: { probabilities: "categorical", abstention: false, minOptions: 2 },
    score: { probabilities: "categorical", abstention: false },
  },
  confidence: "provider-specific",
  limits: { maxQuestions: MAX_QUESTIONS },
});

const AZURE_HOST_SUFFIXES = [
  ".openai.azure.com",
  ".services.ai.azure.com",
  ".cognitiveservices.azure.com",
];
const unavailable = (reason) => ({ status: "unavailable", reason });

function debugDecision(stage, batch, context, details = {}) {
  if (process.env.OPENCLAW_MFOUNDRY_DECISIONS_DEBUG !== "1") return;
  const questionTypes = batch?.questions && typeof batch.questions === "object"
    ? Object.values(batch.questions).map((question) => question?.type ?? "unknown")
    : [];
  console.info("[microsoft-foundry-decisions]", JSON.stringify({
    stage,
    provider: context?.model?.provider ?? null,
    model: context?.model?.id ?? null,
    api: context?.model?.api ?? null,
    baseUrlAllowed: isFoundryDecisionsBaseUrl(context?.model?.baseUrl),
    reasoning: context?.reasoning ?? null,
    authMode: context?.auth?.mode ?? null,
    stateType: batch?.state?.type ?? typeof batch?.state,
    questionTypes,
    ...details,
  }));
}

function asText(value) {
  if (value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function isFiniteProbability(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function optionalConfidence(answer) {
  if (answer.confidence === undefined) return {};
  return isFiniteProbability(answer.confidence) ? { confidence: answer.confidence } : null;
}

export function isFoundryDecisionsBaseUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return false;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase().replace(/\.$/u, "");
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && !url.search
      && !url.hash
      && AZURE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
      && url.pathname.replace(/\/+$/u, "") === "/openai/v1";
  } catch {
    return false;
  }
}

export function buildFoundryDecisionPayload(batch, modelId = DEFAULT_MODEL_ID) {
  if (!MODEL_IDS.includes(modelId)) return undefined;
  if (!validateDecisionBatchV2(batch) || Object.keys(batch.questions).length > MAX_QUESTIONS) return undefined;
  let input;
  if (batch.state.type === "text") input = batch.state.text;
  else if (batch.state.type === "json") input = JSON.stringify(batch.state.value);
  else return undefined;

  const questions = [];
  for (const [name, question] of Object.entries(batch.questions)) {
    const instructions = asText(question.instructions);
    if (question.type === "boolean") {
      const criteria = question.criteria;
      const rubric = criteria
        ? `${instructions}\nTrue criterion: ${asText(criteria.true)}\nFalse criterion: ${asText(criteria.false)}`
        : instructions;
      questions.push({ type: "predicate", name, instructions: rubric });
      continue;
    }
    if (question.type === "choice") {
      questions.push({
        type: "choice",
        name,
        instructions,
        choices: Object.entries(question.criteria).map(([value, description]) => ({ value, description: asText(description) })),
      });
      continue;
    }
    if (question.type === "score") {
      questions.push({
        type: "score",
        name,
        instructions,
        levels: question.criteria.map((description, index) => ({ label: String(index), description: asText(description) })),
      });
      continue;
    }
    return undefined;
  }
  return { model: modelId, input, questions };
}

function parseAnswer(question, answer) {
  if (answer?.type === "refusal") return { type: "error", code: "provider-error", providerCode: "refusal" };
  if (question.type === "boolean") {
    if (answer?.type !== "predicate" || !isFiniteProbability(answer.probability)) return undefined;
    return { type: "boolean", probabilityTrue: answer.probability };
  }
  if (question.type === "choice") {
    if (answer?.type !== "choice" || typeof answer.choice !== "string" || !Array.isArray(answer.probabilities)) return undefined;
    const options = Object.keys(question.criteria);
    if (!options.includes(answer.choice)) return undefined;
    const entries = [];
    const seen = new Set();
    for (const item of answer.probabilities) {
      if (!item || typeof item.value !== "string" || !options.includes(item.value) || seen.has(item.value) || !isFiniteProbability(item.probability)) return undefined;
      seen.add(item.value);
      entries.push([item.value, item.probability]);
    }
    if (seen.size !== options.length) return undefined;
    const confidence = optionalConfidence(answer);
    if (confidence === null) return undefined;
    return { type: "choice", choice: answer.choice, probabilities: Object.fromEntries(entries), ...confidence };
  }
  if (question.type === "score") {
    if (answer?.type !== "score" || typeof answer.score !== "number" || !Number.isFinite(answer.score) || !Array.isArray(answer.probabilities)) return undefined;
    const count = question.criteria.length;
    if (answer.score < 0 || answer.score > count - 1 || answer.probabilities.length !== count) return undefined;
    const probabilities = Array(count);
    const seen = new Set();
    for (const item of answer.probabilities) {
      const index = item?.value;
      if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index) || item.label !== String(index) || !isFiniteProbability(item.probability)) return undefined;
      seen.add(index);
      probabilities[index] = item.probability;
    }
    if (seen.size !== count) return undefined;
    const confidence = optionalConfidence(answer);
    if (confidence === null) return undefined;
    return { type: "score", score: answer.score, probabilities, ...confidence };
  }
  return undefined;
}

export function decodeFoundryDecisionResponse(batch, response, expectedModelId = DEFAULT_MODEL_ID) {
  if (!MODEL_IDS.includes(expectedModelId) || !response || response.model !== expectedModelId || !Array.isArray(response.answers)) return undefined;
  const questions = Object.entries(batch.questions);
  if (response.answers.length !== questions.length) return undefined;
  const answers = [];
  for (let index = 0; index < questions.length; index += 1) {
    const [name, question] = questions[index];
    const wireAnswer = response.answers[index];
    if (!wireAnswer || wireAnswer.name !== name) return undefined;
    const parsed = parseAnswer(question, wireAnswer);
    if (!parsed) return undefined;
    answers.push([name, parsed]);
  }
  const result = { model: response.model, answers: Object.fromEntries(answers) };
  const usage = response.usage;
  if (usage && typeof usage === "object") {
    const normalized = {};
    if (Number.isSafeInteger(usage.input_tokens) && usage.input_tokens >= 0) normalized.inputTokens = usage.input_tokens;
    if (Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0) normalized.outputTokens = usage.output_tokens;
    if (Object.keys(normalized).length > 0) result.usage = normalized;
  }
  return validateDecisionResultV2(batch, result, DECISION_CAPABILITIES) ? result : undefined;
}

function stripCredentialHeaders(headers) {
  const result = {};
  if (!headers || typeof headers !== "object") return result;
  for (const [name, value] of Object.entries(headers)) {
    if (["authorization", "proxy-authorization", "api-key", "x-api-key", "openai-organization", "openai-project"].includes(name.toLowerCase())) continue;
    result[name] = value;
  }
  return result;
}

export function buildFoundryRequestHeaders(auth, modelHeaders = {}) {
  if (auth?.mode !== "api-key" || typeof auth.apiKey !== "string" || auth.apiKey.length === 0) return undefined;
  return {
    ...stripCredentialHeaders(modelHeaders),
    "Content-Type": "application/json",
    Accept: "application/json",
    "api-key": auth.apiKey,
  };
}

function isPublicIp(address) {
  const family = isIP(address);
  if (family === 4) {
    const octets = address.split(".").map(Number);
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 168 && c === 0))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (family === 6) {
    const value = address.toLowerCase();
    if (value.startsWith("::ffff:")) return isPublicIp(value.slice(7));
    if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd") || value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea") || value.startsWith("feb") || value.startsWith("ff")) return false;
    return /^[23]/u.test(value);
  }
  return false;
}

async function resolvePublicAddresses(hostname, signal) {
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const results = await Promise.race([dnsLookup(hostname, { all: true, verbatim: true }), aborted]);
    const addresses = results.filter((item) => isPublicIp(item.address));
    if (addresses.length === 0) throw new Error("Azure endpoint resolved to no public addresses.");
    return addresses;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function httpsJsonRequest(url, headers, body, addresses, signal, timeoutMs, beforeRequest) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const pinnedLookup = (hostname, options, callback) => {
      if (hostname.toLowerCase() !== parsed.hostname.toLowerCase()) return callback(new Error("unexpected DNS hostname"));
      if (options?.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    };
    const request = https.request({
      protocol: "https:",
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 443,
      path: `${parsed.pathname}${parsed.search}`,
      method: "POST",
      headers,
      lookup: pinnedLookup,
      servername: parsed.hostname,
      signal,
      timeout: timeoutMs,
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          response.destroy(new Error("response exceeds size limit"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("Foundry Decisions request timed out")));
    request.on("error", reject);
    try {
      beforeRequest();
      request.end(JSON.stringify(body));
    } catch (error) {
      request.destroy();
      reject(error);
    }
  });
}

async function readBoundedJson(response) {
  if (response.body.length > MAX_RESPONSE_BYTES) return undefined;
  try {
    return JSON.parse(response.body.toString("utf8"));
  } catch {
    return undefined;
  }
}

export async function evaluateMicrosoftFoundryDecision(batch, context) {
  context.signal.throwIfAborted();
  const batchValid = validateDecisionBatchV2(batch);
  if (!batchValid || Object.keys(batch?.questions ?? {}).length > MAX_QUESTIONS) {
    debugDecision("reject-batch", batch, context, { batchValid });
    return unavailable("unsupported-input");
  }
  const model = context.model;
  if (model.provider !== PROVIDER_ID || !MODEL_IDS.includes(model.id) || model.api !== "openai-responses" || !isFoundryDecisionsBaseUrl(model.baseUrl)) {
    debugDecision("reject-model", batch, context);
    return unavailable("unsupported-input");
  }
  if (context.reasoning !== undefined && context.reasoning !== "auto") {
    debugDecision("reject-reasoning", batch, context);
    return unavailable("unsupported-input");
  }
  const requestBody = buildFoundryDecisionPayload(batch, model.id);
  if (!requestBody) {
    debugDecision("reject-payload", batch, context);
    return unavailable("unsupported-input");
  }
  const headers = buildFoundryRequestHeaders(context.auth, model.headers);
  if (!headers) {
    debugDecision("reject-auth", batch, context);
    return unavailable("credentials-unavailable");
  }
  debugDecision("dispatch", batch, context);
  const remainingMs = context.deadlineMonotonicMs - performance.now();
  if (remainingMs <= 0) return unavailable("transport");
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(Math.max(1, Math.floor(remainingMs)))]);
  let authorityError;
  const assertActive = () => {
    context.signal.throwIfAborted();
    if (performance.now() >= context.deadlineMonotonicMs) throw new Error("Foundry decision deadline expired.");
    let allowed;
    try { allowed = context.isAdmissible(); }
    catch (error) { authorityError = error; throw error; }
    if (!allowed) {
      authorityError = new Error("Foundry decision dispatch is no longer admitted.");
      throw authorityError;
    }
  };
  try {
    assertActive();
    const base = new URL(model.baseUrl);
    const addresses = await resolvePublicAddresses(base.hostname, signal);
    assertActive();
    const response = await httpsJsonRequest(
      `${model.baseUrl.replace(/\/+$/u, "")}/decisions`,
      headers,
      requestBody,
      addresses,
      signal,
      Math.max(1, Math.floor(remainingMs)),
      assertActive,
    );
    assertActive();
    if (response.status === 401 || response.status === 403) return unavailable("authentication");
    if (response.status === 429) {
      const retryAfter = Number(response.headers["retry-after"]);
      return { status: "unavailable", reason: "rate-limited", ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterMs: Math.min(retryAfter, 60) * 1000 } : {}) };
    }
    if ([400, 413, 422].includes(response.status)) return unavailable("unsupported-input");
    if (response.status < 200 || response.status >= 300) return unavailable("transport");
    const payload = await readBoundedJson(response);
    if (!payload) return unavailable("invalid-response");
    const result = decodeFoundryDecisionResponse(batch, payload, model.id);
    return result ? { status: "ok", result } : unavailable("invalid-response");
  } catch (error) {
    if (authorityError) throw authorityError;
    context.signal.throwIfAborted();
    return unavailable("transport");
  }
}
