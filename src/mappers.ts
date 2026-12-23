import type { BackendId, LogicalTier, ModelTier, PermissionSet } from "./types.js";
import { envVarNameFromRef, isEnvReference, looksLikeSecretValue, placeholderEnvName, toOpenCodeEnv } from "./secrets.js";

export interface BackendPreset {
  id: BackendId;
  label: string;
  apiBase: string;
  apiKeyEnv: string;
  models: Record<LogicalTier, string>;
  litellmPrefix: string;
}

export const BACKEND_PRESETS: Record<BackendId, BackendPreset> = {
  "llama-swap": {
    id: "llama-swap",
    label: "llama-swap",
    apiBase: "http://127.0.0.1:8081/v1",
    apiKeyEnv: "LOCAL_LLM_API_KEY",
    litellmPrefix: "openai",
    models: {
      "local-fast": "foundation-sec-8b",
      "local-coder": "qwen3-coder-30b-a3b",
      "local-reasoning": "qwen3-coder-30b-a3b",
      "frontier-fallback": "qwen3-coder-30b-a3b",
    },
  },
  ollama: {
    id: "ollama",
    label: "Ollama",
    apiBase: "http://127.0.0.1:11434/v1",
    apiKeyEnv: "OLLAMA_API_KEY",
    litellmPrefix: "openai",
    models: {
      "local-fast": "qwen2.5-coder:7b",
      "local-coder": "qwen2.5-coder:32b",
      "local-reasoning": "qwen2.5-coder:32b",
      "frontier-fallback": "qwen2.5-coder:32b",
    },
  },
  vllm: {
    id: "vllm",
    label: "vLLM",
    apiBase: "http://127.0.0.1:8000/v1",
    apiKeyEnv: "VLLM_API_KEY",
    litellmPrefix: "openai",
    models: {
      "local-fast": "local-fast",
      "local-coder": "local-coder",
      "local-reasoning": "local-reasoning",
      "frontier-fallback": "local-coder",
    },
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    apiBase: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    litellmPrefix: "openrouter",
    models: {
      "local-fast": "openai/gpt-4o-mini",
      "local-coder": "openai/gpt-4o",
      "local-reasoning": "openai/gpt-4o",
      "frontier-fallback": "openai/gpt-4o",
    },
  },
  venice: {
    id: "venice",
    label: "Venice",
    apiBase: "https://api.venice.ai/api/v1",
    apiKeyEnv: "VENICE_API_KEY",
    litellmPrefix: "openai",
    models: {
      "local-fast": "llama-3.3-70b",
      "local-coder": "qwen3-coder-480b-a35b-instruct",
      "local-reasoning": "qwen3-235b",
      "frontier-fallback": "qwen3-235b",
    },
  },
  custom: {
    id: "custom",
    label: "Custom OpenAI-compatible",
    apiBase: "http://127.0.0.1:4000/v1",
    apiKeyEnv: "OPENAI_COMPATIBLE_API_KEY",
    litellmPrefix: "openai",
    models: {
      "local-fast": "local-fast",
      "local-coder": "local-coder",
      "local-reasoning": "local-reasoning",
      "frontier-fallback": "local-coder",
    },
  },
};

export function resolveBackend(backend: BackendId, endpoint?: string): BackendPreset {
  const preset = { ...BACKEND_PRESETS[backend], models: { ...BACKEND_PRESETS[backend].models } };
  if (endpoint) {
    preset.apiBase = endpoint.replace(/\/$/, "");
  }
  return preset;
}

export function detectTier(model: string | undefined): ModelTier | undefined {
  if (!model) {
    return undefined;
  }
  const value = model.toLowerCase();
  if (value === "opus" || value.includes("claude-opus") || value.endsWith("/opus")) {
    return "opus";
  }
  if (value === "sonnet" || value.includes("claude-sonnet") || value.endsWith("/sonnet")) {
    return "sonnet";
  }
  if (value === "haiku" || value.includes("claude-haiku") || value.endsWith("/haiku")) {
    return "haiku";
  }
  return undefined;
}

export function logicalTierFor(tier: ModelTier | undefined): LogicalTier {
  switch (tier) {
    case "haiku":
      return "local-fast";
    case "opus":
      return "local-reasoning";
    case "sonnet":
    case undefined:
      return "local-coder";
    default: {
      const exhaustive: never = tier;
      return exhaustive;
    }
  }
}

export function rewriteModelRef(model: string | undefined, providerId = "litellm"): string | undefined {
  if (!model) {
    return undefined;
  }
  const tier = detectTier(model);
  if (!tier) {
    return model;
  }
  return `${providerId}/${logicalTierFor(tier)}`;
}

export interface MappedSecretValue {
  value: string;
  envName?: string;
  rewrittenSecret: boolean;
}

export function mapSecretValue(serverId: string, key: string, value: string): MappedSecretValue {
  const envName = envVarNameFromRef(value);
  if (envName) {
    return { value: `{env:${envName}}`, envName, rewrittenSecret: false };
  }
  if (isEnvReference(value)) {
    return { value: toOpenCodeEnv(value), rewrittenSecret: false };
  }
  if (looksLikeSecretValue(value) || /(?:key|token|secret|password)/i.test(key)) {
    if (value.includes("${") || value.includes("{env:")) {
      return { value: toOpenCodeEnv(value), rewrittenSecret: false };
    }
    const placeholder = placeholderEnvName(serverId, key);
    return { value: `{env:${placeholder}}`, envName: placeholder, rewrittenSecret: true };
  }
  return { value: toOpenCodeEnv(value), rewrittenSecret: false };
}

export interface OpenCodePermission {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
}

export function mapPermissions(permissions: PermissionSet): OpenCodePermission[] {
  const rules: OpenCodePermission[] = [];
  for (const rule of permissions.allow) {
    rules.push(mapPermissionRule(rule, "allow"));
  }
  for (const rule of permissions.ask) {
    rules.push(mapPermissionRule(rule, "ask"));
  }
  for (const rule of permissions.deny) {
    rules.push(mapPermissionRule(rule, "deny"));
  }
  return sortPermissionRules(rules);
}

function sortPermissionRules(rules: OpenCodePermission[]): OpenCodePermission[] {
  const effectRank: Record<OpenCodePermission["effect"], number> = {
    allow: 0,
    ask: 1,
    deny: 2,
  };
  return [...rules].sort((left, right) => {
    const byEffect = effectRank[left.effect] - effectRank[right.effect];
    if (byEffect !== 0) {
      return byEffect;
    }
    return wildcardRank(left) - wildcardRank(right);
  });
}

function wildcardRank(rule: OpenCodePermission): number {
  return rule.action === "*" || rule.resource === "*" ? 0 : 1;
}

export function mapPermissionRule(
  rule: string,
  effect: "allow" | "ask" | "deny",
): OpenCodePermission {
  const match = rule.match(/^([A-Za-z0-9_]+)(?:\((.*)\))?$/);
  if (!match) {
    return { action: "*", resource: rule, effect: effect === "allow" ? "ask" : effect };
  }
  const tool = match[1] ?? "*";
  const specifier = match[2] ?? "*";
  return {
    action: mapToolAction(tool),
    resource: specifier || "*",
    effect,
  };
}

function mapToolAction(tool: string): string {
  switch (tool) {
    case "Bash":
      return "shell";
    case "Read":
      return "read";
    case "Edit":
    case "Write":
    case "MultiEdit":
      return "edit";
    case "Glob":
      return "glob";
    case "Grep":
      return "grep";
    case "WebFetch":
      return "webfetch";
    case "WebSearch":
      return "websearch";
    case "Task":
    case "Agent":
      return "subagent";
    default:
      if (tool.startsWith("mcp__")) {
        return tool.replace(/^mcp__/, "").replace(/__/g, "_");
      }
      return tool.toLowerCase();
  }
}

export function mapAgentToolsToPermissions(tools: string[] | undefined): OpenCodePermission[] {
  if (!tools || tools.length === 0) {
    return [];
  }
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...tools.map((tool) => ({
      action: mapToolAction(tool),
      resource: "*",
      effect: "allow" as const,
    })),
  ];
}

export function isSimpleDirGlob(glob: string): string | undefined {
  const trimmed = glob.replace(/^\.\//, "").replace(/\/$/, "");
  const match = trimmed.match(/^([A-Za-z0-9._-]+)(?:\/\*\*)?$/);
  return match?.[1];
}
