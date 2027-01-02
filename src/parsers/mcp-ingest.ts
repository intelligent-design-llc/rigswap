import { parse as parseToml } from "smol-toml";
import { asString, asStringArray } from "../frontmatter.js";
import { pathExists, readJsonIfExists, readTextIfExists } from "../fsutil.js";
import type { McpServer, McpTransport, ProjectIR, SourceRef } from "../types.js";
import { asStringRecord, protect, pushParseFinding } from "./shared.js";

export async function ingestJsonMcpFile(
  ir: ProjectIR,
  filePath: string,
  scope: "repo" | "global",
  keys: string[] = ["mcpServers", "mcp_servers", "servers"],
): Promise<void> {
  if (!(await pathExists(filePath))) {
    return;
  }
  protect(ir, filePath);
  let parsed: unknown;
  try {
    parsed = await readJsonIfExists(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushParseFinding(ir, {
      id: "invalid-json",
      severity: "error",
      path: filePath,
      message: `MCP config is not valid JSON: ${message}`,
    });
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  ingestMcpServers(ir, parsed as Record<string, unknown>, { path: filePath, scope }, keys);
}

export function ingestMcpServers(
  ir: ProjectIR,
  root: Record<string, unknown>,
  source: SourceRef,
  keys: string[] = ["mcpServers", "mcp_servers", "servers"],
): void {
  let servers: Record<string, unknown> | undefined;
  for (const key of keys) {
    const value = root[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      servers = value as Record<string, unknown>;
      break;
    }
  }
  if (!servers) {
    return;
  }
  for (const [id, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    ir.mcpServers.push(parseGenericMcpServer(id, raw as Record<string, unknown>, source));
  }
}

export function parseGenericMcpServer(
  id: string,
  raw: Record<string, unknown>,
  source: SourceRef,
): McpServer {
  const type = asString(raw.type) ?? asString(raw.transport);
  const url = asString(raw.url) ?? asString(raw.serverUrl) ?? asString(raw.server_url);
  const command = asString(raw.command);
  const transport = detectTransport(type, url, command);
  const headers = {
    ...asStringRecord(raw.headers),
    ...asStringRecord(raw.http_headers),
    ...asStringRecord(raw.httpHeaders),
  };
  const envHttp = asStringRecord(raw.env_http_headers ?? raw.envHttpHeaders);
  for (const [header, envName] of Object.entries(envHttp)) {
    headers[header] = `\${${envName}}`;
  }
  const bearer = asString(raw.bearer_token_env_var) ?? asString(raw.bearerTokenEnvVar);
  if (bearer && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer \${${bearer}}`;
  }
  const env = asStringRecord(raw.env);
  const envVars = asStringArray(raw.env_vars ?? raw.envVars);
  for (const name of envVars) {
    if (!env[name]) {
      env[name] = `\${${name}}`;
    }
  }
  const server: McpServer = {
    id,
    source,
    transport,
    args: asStringArray(raw.args),
    env,
    headers,
    raw,
  };
  if (command) server.command = command;
  if (url) server.url = url;
  const cwd = asString(raw.cwd);
  if (cwd) server.cwd = cwd;
  if (raw.oauth !== undefined) server.oauth = raw.oauth;
  if (raw.auth !== undefined && server.oauth === undefined) server.oauth = raw.auth;
  if (raw.disabled === true || raw.enabled === false) {
    server.disabled = true;
  }
  return server;
}

export function detectTransport(
  type: string | undefined,
  url: string | undefined,
  command: string | undefined,
): McpTransport {
  if (type === "streamable-http" || type === "streamable_http") return "streamable-http";
  if (type === "http") return "http";
  if (type === "sse") return "sse";
  if (type === "ws") return "ws";
  if (type === "stdio") return "stdio";
  if (url) return "http";
  if (command) return "stdio";
  return "unknown";
}

export async function readTomlIfExists(filePath: string): Promise<unknown | undefined> {
  const text = await readTextIfExists(filePath);
  if (text === undefined) {
    return undefined;
  }
  return parseToml(text) as unknown;
}
