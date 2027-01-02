import type { BackendId, LogicalTier, ModelTier, OpenCodeVersion, PermissionSet } from "./types.js";
import { envVarNameFromRef, isEnvReference, looksLikeSecretValue, placeholderEnvName, toOpenCodeEnv } from "./secrets.js";
import { normalizeClaudeSpecifier, parseClaudeToolList, parseClaudeToolSpec } from "./tools.js";
import { openCodePathResources, type PathScope } from "./permissions/paths.js";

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
      "local-reasoning": "qwen3-32b",
      "frontier-fallback": "qwen3-32b",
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
      "local-reasoning": "deepseek-r1:32b",
      "frontier-fallback": "deepseek-r1:32b",
    },
  },
  litellm: {
    id: "litellm",
    label: "LiteLLM",
    apiBase: "http://127.0.0.1:4000/v1",
    apiKeyEnv: "LITELLM_API_KEY",
    litellmPrefix: "openai",
    models: {
      "local-fast": "local-fast",
      "local-coder": "local-coder",
      "local-reasoning": "local-reasoning",
      "frontier-fallback": "local-coder",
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
      "local-reasoning": "openai/o3",
      "frontier-fallback": "openai/o3",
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

export function detectLogicalTier(model: string | undefined): LogicalTier | undefined {
  if (!model) {
    return undefined;
  }
  const claude = detectTier(model);
  if (claude) {
    return logicalTierFor(claude);
  }
  const value = model.toLowerCase().replace(/^(openai|azure|codex)\//, "");
  if (
    value.includes("mini") ||
    value.includes("nano") ||
    value.includes("haiku") ||
    value === "o4-mini" ||
    value.startsWith("o4-mini") ||
    value.startsWith("o3-mini") ||
    value.startsWith("codex-mini")
  ) {
    return "local-fast";
  }
  if (
    value === "o3" ||
    value.startsWith("o3-") ||
    value === "o1" ||
    value.startsWith("o1-") ||
    value === "o4" ||
    value.startsWith("o4-") ||
    value.startsWith("gpt-5") ||
    value.includes("codex-max") ||
    value.includes("reasoning") ||
    value.includes("opus")
  ) {
    return "local-reasoning";
  }
  if (
    value.includes("codex") ||
    value.includes("gpt-4") ||
    value.includes("gpt-4o") ||
    value.includes("gpt-4.1") ||
    value.includes("sonnet") ||
    value.includes("coder")
  ) {
    return "local-coder";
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

export function logicalTierFromModel(model: { raw?: string; tier?: ModelTier; logicalTier?: LogicalTier } | undefined): LogicalTier {
  if (model?.logicalTier) {
    return model.logicalTier;
  }
  if (model?.tier) {
    return logicalTierFor(model.tier);
  }
  const detected = detectLogicalTier(model?.raw);
  return detected ?? "local-coder";
}

export function rewriteModelRef(model: string | undefined, providerId = "litellm"): string | undefined {
  if (!model) {
    return undefined;
  }
  const logical = detectLogicalTier(model);
  if (!logical) {
    return model;
  }
  return `${providerId}/${logical}`;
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

export function mapPermissions(permissions: PermissionSet, scope: PathScope = "project"): OpenCodePermission[] {
  const rules: OpenCodePermission[] = [];
  for (const rule of expandPermissionRules(permissions.allow)) {
    rules.push(...mapPermissionRules(rule, "allow", "v2", scope));
  }
  for (const rule of expandPermissionRules(permissions.ask)) {
    rules.push(...mapPermissionRules(rule, "ask", "v2", scope));
  }
  for (const rule of expandPermissionRules(permissions.deny)) {
    rules.push(...mapPermissionRules(rule, "deny", "v2", scope));
  }
  return sortPermissionRules(rules);
}

export function projectDenyPermissions(permissions: PermissionSet, scope: PathScope = "project"): OpenCodePermission[] {
  return expandPermissionRules(permissions.deny).flatMap((rule) => mapPermissionRules(rule, "deny", "v2", scope));
}

function expandPermissionRules(rules: string[]): string[] {
  return rules.flatMap((rule) => parseClaudeToolList(rule));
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
  version: OpenCodeVersion = "v2",
): OpenCodePermission {
  const trimmed = rule.trim();
  if (!/^[A-Za-z0-9_]+(?:\(.*\))?$/.test(trimmed)) {
    return { action: "*", resource: rule, effect: effect === "allow" ? "ask" : effect };
  }
  return mapPermissionRules(rule, effect, version)[0] ?? { action: "*", resource: trimmed, effect };
}

export function mapPermissionRules(
  rule: string,
  effect: "allow" | "ask" | "deny",
  version: OpenCodeVersion = "v2",
  scope: PathScope = "project",
): OpenCodePermission[] {
  const trimmed = rule.trim();
  if (!/^[A-Za-z0-9_]+(?:\(.*\))?$/.test(trimmed)) {
    return [{ action: "*", resource: rule, effect: effect === "allow" ? "ask" : effect }];
  }
  const parsed = parseClaudeToolSpec(trimmed);
  const resources =
    parsed.tool === "Read" || parsed.tool === "Edit" || parsed.tool === "Write" || parsed.tool === "MultiEdit"
      ? openCodePathResources(parsed.specifier, effect, scope)
      : [];
  if (
    (parsed.tool === "Read" || parsed.tool === "Edit" || parsed.tool === "Write" || parsed.tool === "MultiEdit") &&
    resources.length === 0
  ) {
    return [];
  }
  const mapped = resources.length > 0 ? resources : [openCodeResource(parsed.tool, parsed.specifier, scope)];
  return mapped.map((resource) => ({
    action: mapToolAction(parsed.tool, version),
    resource,
    effect,
  }));
}

export function openCodeResource(tool: string, specifier: string | undefined, scope: PathScope = "project"): string {
  const value = specifier || "*";
  if (tool === "Read" || tool === "Edit" || tool === "Write" || tool === "MultiEdit" || tool === "read" || tool === "edit" || tool === "write") {
    const resources = openCodePathResources(value, "deny", scope);
    return resources[0] ?? value.replace(/^\.\//, "").replace(/^\//, "");
  }
  return value;
}

export function mapToolAction(tool: string, version: OpenCodeVersion = "v2"): string {
  switch (tool) {
    case "Bash":
    case "bash":
    case "shell":
      return version === "v1" ? "bash" : "shell";
    case "Read":
    case "read":
      return "read";
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "edit":
    case "write":
      return "edit";
    case "Glob":
    case "glob":
      return "glob";
    case "Grep":
    case "grep":
      return "grep";
    case "WebFetch":
    case "webfetch":
      return "webfetch";
    case "WebSearch":
    case "websearch":
      return "websearch";
    case "Task":
    case "Agent":
    case "task":
    case "subagent":
      return version === "v1" ? "task" : "subagent";
    default:
      if (tool.startsWith("mcp__")) {
        return tool.replace(/^mcp__/, "").replace(/__/g, "_");
      }
      return tool.toLowerCase();
  }
}

export function mapAgentToolsToPermissions(
  tools: string[] | undefined,
  projectDenies: OpenCodePermission[] = [],
  version: OpenCodeVersion = "v2",
  scope: PathScope = "project",
): OpenCodePermission[] {
  const parsedTools = (tools ?? []).flatMap((tool) => parseClaudeToolList(tool));
  if (parsedTools.length === 0 && projectDenies.length === 0) {
    return [];
  }
  const allows = parsedTools.map((tool) => {
    const spec = parseClaudeToolSpec(tool);
    return {
      action: mapToolAction(spec.tool, version),
      resource: openCodeResource(spec.tool, spec.specifier, scope),
      effect: "allow" as const,
    };
  });
  const denies = projectDenies.map((rule) => ({
    ...rule,
    action: remapPermissionAction(rule.action, version),
    effect: "deny" as const,
  }));
  if (allows.length === 0) {
    return denies;
  }
  return [{ action: "*", resource: "*", effect: "deny" }, ...allows, ...denies];
}

export function permissionsToV1(
  rules: OpenCodePermission[],
): Record<string, "allow" | "ask" | "deny" | Record<string, "allow" | "ask" | "deny">> {
  const grouped = new Map<string, Array<{ resource: string; effect: "allow" | "ask" | "deny" }>>();
  for (const rule of rules) {
    const action = remapPermissionAction(rule.action, "v1");
    const list = grouped.get(action) ?? [];
    list.push({ resource: rule.resource, effect: rule.effect });
    grouped.set(action, list);
  }
  const permission: Record<string, "allow" | "ask" | "deny" | Record<string, "allow" | "ask" | "deny">> = {};
  for (const [action, entries] of grouped) {
    if (action === "webfetch") {
      const collapsed = collapseV1Webfetch(entries);
      if (collapsed) {
        permission.webfetch = collapsed;
      }
      continue;
    }
    if (entries.length === 1 && entries[0]?.resource === "*") {
      permission[action] = entries[0].effect;
      continue;
    }
    const nested: Record<string, "allow" | "ask" | "deny"> = {};
    for (const entry of entries) {
      nested[entry.resource] = entry.effect;
    }
    permission[action] = nested;
  }
  return permission;
}

/** OpenCode V1 webfetch accepts only a single action string, never a pattern object. */
export function collapseV1Webfetch(
  entries: Array<{ resource: string; effect: "allow" | "ask" | "deny" }>,
): "allow" | "ask" | "deny" | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  if (entries.every((entry) => entry.resource === "*") && entries.length === 1) {
    return entries[0]?.effect;
  }
  const hasAllow = entries.some((entry) => entry.effect === "allow");
  const hasDeny = entries.some((entry) => entry.effect === "deny");
  const hasGlobalAllow = entries.some((entry) => entry.effect === "allow" && entry.resource === "*");
  if (hasDeny && hasGlobalAllow) {
    return "allow";
  }
  if (hasDeny) {
    return "deny";
  }
  if (!hasDeny && entries.every((entry) => entry.effect === entries[0]?.effect) && entries[0]?.resource === "*") {
    return entries[0]?.effect;
  }
  return undefined;
}

export function v1WebfetchCollapseWarnings(
  rules: Array<{ action: string; resource: string; effect: string }>,
  written: unknown,
): string[] {
  const webfetch = rules.filter((rule) => rule.action === "webfetch" || rule.action === "WebFetch");
  const warnings: string[] = [];
  if (written === "deny") {
    for (const rule of webfetch.filter((entry) => entry.effect === "allow")) {
      warnings.push(
        `Dropped webfetch allow ${rule.resource} because OpenCode V1 webfetch cannot keep per-URL allows when a deny is present.`,
      );
    }
  }
  if (written === "allow") {
    for (const rule of webfetch.filter((entry) => entry.effect === "deny")) {
      warnings.push(`Kept existing webfetch allow; OpenCode V1 cannot express webfetch deny ${rule.resource}.`);
    }
  }
  return warnings;
}

function remapPermissionAction(action: string, version: OpenCodeVersion): string {
  if (action === "shell" || action === "bash") {
    return version === "v1" ? "bash" : "shell";
  }
  if (action === "subagent" || action === "task") {
    return version === "v1" ? "task" : "subagent";
  }
  return action;
}

export { normalizeClaudeSpecifier };

export function isSimpleDirGlob(glob: string): string | undefined {
  const trimmed = glob.replace(/^\.\//, "").replace(/\/$/, "");
  const match = trimmed.match(/^([A-Za-z0-9._-]+)(?:\/\*\*)?$/);
  return match?.[1];
}
