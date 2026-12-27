export interface ProbeResult {
  ok: boolean;
  endpoint: string;
  models: string[];
  source: "openai" | "ollama" | "none";
  error?: string;
  hint?: string;
}

export interface RoleRecommendations {
  "local-reasoning": string;
  "local-coder": string;
  "local-fast": string;
}

export async function probeModels(options: {
  endpoint: string;
  timeoutMs?: number;
  backend?: string;
  fetchImpl?: typeof fetch;
}): Promise<ProbeResult> {
  const timeoutMs = options.timeoutMs ?? 2500;
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = options.endpoint.replace(/\/$/, "");
  const openaiUrl = modelsUrl(endpoint);
  try {
    const openai = await getJson(openaiUrl, timeoutMs, fetchImpl);
    const models = parseOpenAiModels(openai);
    if (models.length > 0) {
      return { ok: true, endpoint, models, source: "openai" };
    }
  } catch (error) {
    const ollama = await tryOllama(endpoint, timeoutMs, fetchImpl, options.backend);
    if (ollama) {
      return ollama;
    }
    return offlineResult(endpoint, error);
  }
  const ollama = await tryOllama(endpoint, timeoutMs, fetchImpl, options.backend);
  if (ollama) {
    return ollama;
  }
  return {
    ok: false,
    endpoint,
    models: [],
    source: "none",
    error: "The backend responded but listed no models.",
    hint: offlineHint(endpoint),
  };
}

export function recommendRoles(models: string[]): RoleRecommendations {
  const ranked = [...models];
  const fast = pickFast(ranked) ?? ranked.find((model) => !isReasoningModel(model)) ?? ranked[0] ?? "local-fast";
  const coder =
    pick(
      ranked.filter((model) => model !== fast),
      [/coder/i, /code/i, /32b/i, /30b/i, /27b/i],
    ) ??
    ranked.find((model) => model !== fast) ??
    fast;
  const reasoning =
    pick(ranked, [/reason/i, /(?:^|[^a-z])r1(?:[^a-z]|$)/i, /opus/i, /70b/i, /72b/i, /thinking/i]) ??
    ranked.find((model) => model !== fast && model !== coder) ??
    coder;
  return {
    "local-fast": fast,
    "local-coder": coder,
    "local-reasoning": reasoning,
  };
}

function pickFast(models: string[]): string | undefined {
  const preferred = models.filter((model) => !isReasoningModel(model));
  const pool = preferred.length > 0 ? preferred : models;
  const named = pick(pool, [/mini/i, /small/i, /fast/i, /haiku/i, /flash/i, /3b/i, /7b/i, /8b/i]);
  if (named) {
    return named;
  }
  return [...pool].sort((left, right) => modelSizeScore(left) - modelSizeScore(right))[0];
}

function isReasoningModel(model: string): boolean {
  return /reason|thinking|opus|(?:^|[^a-z0-9])r1(?:[^a-z0-9]|$)/i.test(model);
}

function modelSizeScore(model: string): number {
  const match = model.toLowerCase().match(/(\d+(?:\.\d+)?)\s*b/);
  if (!match?.[1]) {
    return 50;
  }
  return Number.parseFloat(match[1]);
}

function modelsUrl(endpoint: string): string {
  if (endpoint.endsWith("/models")) {
    return endpoint;
  }
  if (endpoint.endsWith("/v1")) {
    return `${endpoint}/models`;
  }
  return `${endpoint}/v1/models`;
}

async function tryOllama(
  endpoint: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  backend?: string,
): Promise<ProbeResult | undefined> {
  const origin = endpoint.replace(/\/v1$/, "");
  const looksLikeOllama = backend === "ollama" || endpoint.includes(":11434");
  if (!looksLikeOllama && backend && backend !== "custom") {
    // Still try tags as a fallback after OpenAI-compatible probe failure.
  }
  try {
    const payload = await getJson(`${origin}/api/tags`, timeoutMs, fetchImpl);
    const models = parseOllamaTags(payload);
    if (models.length > 0) {
      return { ok: true, endpoint, models, source: "ollama" };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function getJson(url: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${url}`);
    }
    return (await response.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

function parseOpenAiModels(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    return [];
  }
  return data
    .map((item) => (item && typeof item === "object" ? (item as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

function parseOllamaTags(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) {
    return [];
  }
  return models
    .map((item) => {
      if (!item || typeof item !== "object") return undefined;
      const record = item as { name?: unknown; model?: unknown };
      if (typeof record.name === "string") return record.name;
      if (typeof record.model === "string") return record.model;
      return undefined;
    })
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

function pick(models: string[], patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const match = models.find((model) => pattern.test(model));
    if (match) {
      return match;
    }
  }
  return undefined;
}

function offlineResult(endpoint: string, error: unknown): ProbeResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    endpoint,
    models: [],
    source: "none",
    error: message.includes("abort") ? `Timed out probing ${endpoint}` : message,
    hint: offlineHint(endpoint),
  };
}

function offlineHint(endpoint: string): string {
  return `Backend at ${endpoint} is unreachable. Start llama-swap, Ollama, vLLM, or LiteLLM, or pass --endpoint. Offline scan still works with \`rigswap doctor\`.`;
}
