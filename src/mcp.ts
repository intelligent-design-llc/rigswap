import {
  collectEnvRefs,
  envVarNameFromRef,
  isEnvReference,
  looksLikeSecretValue,
  placeholderEnvName,
  toOpenCodeEnv,
} from "./secrets.js";
import { mapSecretValue } from "./mappers.js";
import type { McpServer, McpTransport } from "./types.js";

export type EnvPlaceholderStyle = "opencode" | "cursor" | "codex" | "windsurf" | "continue";

export function isRemoteTransport(transport: McpTransport): boolean {
  return transport === "http" || transport === "sse" || transport === "streamable-http" || transport === "ws";
}

export function rewriteEnvPlaceholders(value: string, style: EnvPlaceholderStyle): string {
  switch (style) {
    case "opencode":
      return toOpenCodeEnv(value).replace(/\$([A-Z_][A-Z0-9_]*)/g, "{env:$1}");
    case "cursor":
    case "windsurf":
      return value
        .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "${env:$1}")
        .replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${env:$1}")
        .replace(/(^|[^$])\$([A-Z_][A-Z0-9_]*)/g, "$1${env:$2}");
    case "continue":
      return value
        .replace(/\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, "${{ env.$1 }}")
        .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "${{ env.$1 }}")
        .replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${{ env.$1 }}")
        .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${{ env.$1 }}")
        .replace(/(^|[^$])\$([A-Z_][A-Z0-9_]*)/g, "$1${{ env.$2 }}");
    case "codex":
      return value;
    default: {
      const exhaustive: never = style;
      return exhaustive;
    }
  }
}

export function mapMcpUrl(server: McpServer, style: EnvPlaceholderStyle): string {
  const raw = server.url ?? "";
  if (!raw) {
    return "";
  }
  let rewritten = rewriteEnvPlaceholders(raw, style);
  try {
    const parsed = new URL(raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "https://placeholder.invalid"));
    for (const [key, value] of parsed.searchParams.entries()) {
      if (looksLikeSecretValue(value) || /(?:key|token|secret|password|auth)/i.test(key)) {
        if (!isEnvReference(value) && !collectEnvRefs(value).length) {
          const placeholder = placeholderEnvName(server.id, key);
          rewritten = rewritten.replace(value, stylePlaceholder(placeholder, style));
        }
      }
    }
  } catch {
    // Keep the rewritten URL when it is not a fully qualified URL.
  }
  return rewritten;
}

export function mapMcpHeaders(
  server: McpServer,
  style: EnvPlaceholderStyle,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(server.headers)) {
    headers[key] = mapHeaderValue(server.id, key, value, style);
  }
  return headers;
}

export function mapMcpEnv(server: McpServer, style: EnvPlaceholderStyle): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(server.env)) {
    env[key] = mapHeaderValue(server.id, key, value, style);
  }
  return env;
}

export function mapMcpArgs(server: McpServer, style: EnvPlaceholderStyle): string[] {
  return server.args.map((arg, index) => {
    if (isEnvReference(arg) || collectEnvRefs(arg).length > 0) {
      return rewriteEnvPlaceholders(arg, style);
    }
    if (looksLikeSecretValue(arg)) {
      return stylePlaceholder(placeholderEnvName(server.id, `arg${index}`), style);
    }
    return rewriteEnvPlaceholders(arg, style);
  });
}

export function oauthRecord(server: McpServer): Record<string, unknown> | undefined {
  if (!server.oauth || typeof server.oauth !== "object" || Array.isArray(server.oauth)) {
    return undefined;
  }
  return server.oauth as Record<string, unknown>;
}

export function mapOauthPlaceholders(
  server: McpServer,
  style: EnvPlaceholderStyle,
): Record<string, unknown> | undefined {
  const oauth = oauthRecord(server);
  if (!oauth) {
    return undefined;
  }
  const mapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(oauth)) {
    if (typeof value === "string") {
      mapped[key] = mapHeaderValue(server.id, key, value, style);
    } else {
      mapped[key] = value;
    }
  }
  return mapped;
}

function mapHeaderValue(serverId: string, key: string, value: string, style: EnvPlaceholderStyle): string {
  if (style === "opencode") {
    return mapSecretValue(serverId, key, value).value;
  }
  const envName = envVarNameFromRef(value.replace(/^Bearer\s+/i, "").trim());
  if (envName) {
    const prefix = /^Bearer\s+/i.test(value.trim()) ? "Bearer " : "";
    return `${prefix}${stylePlaceholder(envName, style)}`;
  }
  if (isEnvReference(value) || collectEnvRefs(value).length > 0 || /\$[A-Z_][A-Z0-9_]*/.test(value)) {
    return rewriteEnvPlaceholders(value, style);
  }
  if (looksLikeSecretValue(value) || /(?:key|token|secret|password)/i.test(key)) {
    const placeholder = placeholderEnvName(serverId, key);
    const prefix = /^Bearer\s+/i.test(value.trim()) ? "Bearer " : "";
    return `${prefix}${stylePlaceholder(placeholder, style)}`;
  }
  return rewriteEnvPlaceholders(value, style);
}

function stylePlaceholder(name: string, style: EnvPlaceholderStyle): string {
  switch (style) {
    case "opencode":
      return `{env:${name}}`;
    case "cursor":
    case "windsurf":
      return `\${env:${name}}`;
    case "continue":
      return `\${{ env.${name} }}`;
    case "codex":
      return name;
    default: {
      const exhaustive: never = style;
      return exhaustive;
    }
  }
}
