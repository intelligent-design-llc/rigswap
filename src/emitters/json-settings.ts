import { readTextIfExists } from "../fsutil.js";
import { collapseV1Webfetch, v1WebfetchCollapseWarnings } from "../mappers.js";

export interface JsonMergeResult {
  content: string;
  warnings: string[];
}

export async function mergeJsonSettingsFile(
  absolutePath: string,
  patch: Record<string, unknown>,
): Promise<string> {
  return (await mergeJsonSettingsFileDetailed(absolutePath, patch)).content;
}

export async function mergeJsonSettingsFileDetailed(
  absolutePath: string,
  patch: Record<string, unknown>,
): Promise<JsonMergeResult> {
  const existingText = await readTextIfExists(absolutePath);
  let existing: Record<string, unknown> = {};
  if (existingText) {
    try {
      const parsed = JSON.parse(existingText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      } else {
        throw new Error("expected a JSON object");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Refusing to overwrite malformed ${absolutePath}: ${message}`);
    }
  }
  const warnings: string[] = [];
  const merged = deepMerge(existing, patch, warnings, "");
  return { content: `${JSON.stringify(merged, null, 2)}\n`, warnings };
}

export { v1WebfetchCollapseWarnings };

export function normalizeOpenCodeConfig(
  config: Record<string, unknown>,
  version: "v1" | "v2",
): Record<string, unknown> {
  const next = { ...config };
  const rules = collectOpenCodePermissionRules(next);
  if (version === "v2") {
    next.mcp = normalizeMcpToV2(next.mcp);
    if (rules.length > 0) {
      next.permissions = orderCollectedRules(rules);
    }
    delete next.permission;
    if (next.provider !== undefined && next.providers === undefined) {
      next.providers = next.provider;
    }
    delete next.provider;
    return next;
  }
  next.mcp = normalizeMcpToV1(next.mcp);
  if (rules.length > 0) {
    next.permission = permissionsArrayToV1(orderCollectedRules(rules));
  } else if (isPlainObject(next.permission)) {
    next.permission = sanitizeV1Permission(next.permission);
  }
  delete next.permissions;
  if (next.providers !== undefined && next.provider === undefined) {
    next.provider = next.providers;
  }
  delete next.providers;
  return next;
}

export function collectOpenCodePermissionRules(config: Record<string, unknown>): Array<{
  action: string;
  resource: string;
  effect: string;
}> {
  const rules: Array<{ action: string; resource: string; effect: string }> = [];
  if (config.permission) {
    for (const rule of permissionObjectToV2(config.permission)) {
      if (isPermissionRule(rule)) {
        rules.push(rule);
      }
    }
  }
  if (Array.isArray(config.permissions)) {
    for (const rule of config.permissions) {
      if (isPermissionRule(rule)) {
        rules.push({
          action: rule.action === "bash" ? "shell" : rule.action === "task" ? "subagent" : rule.action,
          resource: rule.resource,
          effect: rule.effect,
        });
      }
    }
  }
  return dedupePermissionRules(rules);
}

function deepMerge(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
  warnings: string[],
  prefix: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const current = result[key];
    const pathLabel = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(current) && Array.isArray(value)) {
      result[key] = mergeArrays(current, value);
      continue;
    }
    if (isPlainObject(current) && isPlainObject(value)) {
      if (looksLikeMcpServer(current) && looksLikeMcpServer(value) && mcpServerChanged(current, value)) {
        warnings.push(`Kept existing MCP server ${pathLabel} and did not replace it with the migrated server.`);
        result[key] = current;
        continue;
      }
      result[key] = deepMerge(current, value, warnings, pathLabel);
      continue;
    }
    result[key] = current === undefined ? value : key === "$schema" || key === "model" || key === "providers" || key === "provider" ? value : current ?? value;
    if (current !== undefined && current !== value && !isManagedOverlayKey(key)) {
      result[key] = current;
    } else if (current === undefined || isManagedOverlayKey(key)) {
      result[key] = value;
    }
  }
  return result;
}

function mergeArrays(existing: unknown[], generated: unknown[]): unknown[] {
  const merged = [...existing];
  for (const item of generated) {
    if (!merged.some((candidate) => JSON.stringify(candidate) === JSON.stringify(item))) {
      merged.push(item);
    }
  }
  return merged;
}

function isManagedOverlayKey(key: string): boolean {
  return ["$schema", "model", "providers", "provider", "instructions"].includes(key);
}

function looksLikeMcpServer(value: Record<string, unknown>): boolean {
  return "command" in value || "url" in value || "type" in value;
}

function mcpServerChanged(existing: Record<string, unknown>, generated: Record<string, unknown>): boolean {
  return JSON.stringify(existing.command ?? existing.url) !== JSON.stringify(generated.command ?? generated.url);
}

function normalizeMcpToV2(mcp: unknown): unknown {
  if (!isPlainObject(mcp)) {
    return mcp;
  }
  const servers: Record<string, unknown> = isPlainObject(mcp.servers) ? { ...mcp.servers } : {};
  for (const [key, value] of Object.entries(mcp)) {
    if (key === "servers" || key === "timeout") {
      continue;
    }
    if (isPlainObject(value) && looksLikeMcpServer(value) && servers[key] === undefined) {
      servers[key] = value;
    }
  }
  return {
    ...(mcp.timeout !== undefined ? { timeout: mcp.timeout } : {}),
    servers,
  };
}

function normalizeMcpToV1(mcp: unknown): unknown {
  if (!isPlainObject(mcp)) {
    return mcp;
  }
  const flat: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(mcp)) {
    if (key === "servers" || key === "timeout") {
      continue;
    }
    flat[key] = value;
  }
  if (isPlainObject(mcp.servers)) {
    for (const [key, value] of Object.entries(mcp.servers)) {
      if (flat[key] === undefined) {
        flat[key] = value;
      }
    }
  }
  return flat;
}

function permissionObjectToV2(permission: unknown): unknown[] {
  if (!isPlainObject(permission)) {
    return [];
  }
  const rules: unknown[] = [];
  for (const [action, value] of Object.entries(permission)) {
    const mapped = action === "bash" ? "shell" : action === "task" ? "subagent" : action;
    if (typeof value === "string") {
      rules.push({ action: mapped, resource: "*", effect: value });
      continue;
    }
    if (isPlainObject(value)) {
      for (const [resource, effect] of Object.entries(value)) {
        rules.push({ action: mapped, resource, effect });
      }
    }
  }
  return rules;
}

function permissionsArrayToV1(permissions: unknown[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const webfetch: Array<{ resource: string; effect: "allow" | "ask" | "deny" }> = [];
  for (const item of permissions) {
    if (!isPlainObject(item) || typeof item.action !== "string") {
      continue;
    }
    const action = item.action === "shell" ? "bash" : item.action === "subagent" ? "task" : item.action;
    const resource = typeof item.resource === "string" ? item.resource : "*";
    const effect = item.effect === "allow" || item.effect === "deny" || item.effect === "ask" ? item.effect : "ask";
    if (action === "webfetch") {
      webfetch.push({ resource, effect });
      continue;
    }
    const current = result[action];
    if (resource === "*") {
      if (isPlainObject(current)) {
        current["*"] = effect;
        result[action] = current;
      } else {
        result[action] = effect;
      }
      continue;
    }
    const table = isPlainObject(current) ? current : typeof current === "string" ? { "*": current } : {};
    table[resource] = effect;
    result[action] = table;
  }
  const collapsed = collapseV1Webfetch(webfetch);
  if (collapsed) {
    result.webfetch = collapsed;
  }
  return sanitizeV1Permission(result);
}

function sanitizeV1Permission(permission: Record<string, unknown>): Record<string, unknown> {
  const next = { ...permission };
  const webfetch = next.webfetch;
  if (webfetch === undefined || typeof webfetch === "string") {
    return next;
  }
  if (!isPlainObject(webfetch)) {
    delete next.webfetch;
    return next;
  }
  const entries: Array<{ resource: string; effect: "allow" | "ask" | "deny" }> = [];
  for (const [resource, effect] of Object.entries(webfetch)) {
    if (effect === "allow" || effect === "ask" || effect === "deny") {
      entries.push({ resource, effect });
    }
  }
  const collapsed = collapseV1Webfetch(entries);
  if (collapsed) {
    next.webfetch = collapsed;
  } else {
    delete next.webfetch;
  }
  return next;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPermissionRule(value: unknown): value is { action: string; resource: string; effect: string } {
  return (
    isPlainObject(value) &&
    typeof value.action === "string" &&
    typeof value.resource === "string" &&
    typeof value.effect === "string"
  );
}

function dedupePermissionRules(
  rules: Array<{ action: string; resource: string; effect: string }>,
): Array<{ action: string; resource: string; effect: string }> {
  const seen = new Map<string, { action: string; resource: string; effect: string }>();
  for (const rule of rules) {
    const key = `${rule.action}\0${rule.resource}`;
    const current = seen.get(key);
    if (!current || rule.effect === "deny" || (rule.effect === "ask" && current.effect === "allow")) {
      seen.set(key, rule);
    }
  }
  return [...seen.values()];
}

function orderCollectedRules(
  rules: Array<{ action: string; resource: string; effect: string }>,
): Array<{ action: string; resource: string; effect: string }> {
  const rank: Record<string, number> = { allow: 0, ask: 1, deny: 2 };
  return [...rules].sort((left, right) => (rank[left.effect] ?? 1) - (rank[right.effect] ?? 1));
}
