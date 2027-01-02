import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { BACKEND_PRESETS } from "../mappers.js";
import { collectEnvRefs, envVarNameFromRef, looksLikeSecretValue, placeholderEnvName } from "../secrets.js";
import type {
  AgentDoc,
  BackendId,
  CommandDoc,
  HookGroup,
  McpServer,
  PermissionSet,
  PresetId,
  ProjectIR,
  RuleDoc,
  SkillDoc,
  SourceId,
  TargetId,
} from "../types.js";
import { assertSafePathSegment, toSafePathSegment } from "../pathsafety.js";
import { SCHEMA_COMMENT } from "../schema.js";
import { VERSION } from "../version.js";

export const MANIFEST_FILENAME = "rigswap.yaml";

export interface HarnessExtendsPin {
  source: string;
  sha256?: string;
}

export type HarnessExtendsRef = string | HarnessExtendsPin;

export interface HarnessManifest {
  version: 1;
  generator: string;
  extends?: HarnessExtendsRef | HarnessExtendsRef[];
  sources: SourceId[];
  instructions: string;
  rules: HarnessRule[];
  skills: HarnessSkill[];
  commands: HarnessCommand[];
  subagents: HarnessSubagent[];
  mcp: { servers: Record<string, HarnessMcpServer> };
  hooks: HarnessHook[];
  permissions: PermissionSet;
  models: {
    "local-reasoning": string;
    "local-coder": string;
    "local-fast": string;
  };
  backend: {
    id: BackendId;
    endpoint: string;
    apiKeyEnv: string;
  };
  targets: TargetId[];
  preset: PresetId;
}

export interface HarnessRule {
  name: string;
  paths: string[];
  body: string;
}

export interface HarnessSkill {
  name: string;
  dirName: string;
  description?: string;
  body: string;
  assets?: string[];
  sourceDir?: string;
}

export interface HarnessCommand {
  name: string;
  description?: string;
  body: string;
}

export interface HarnessSubagent {
  name: string;
  description?: string;
  tools?: string[];
  model?: string;
  body: string;
}

export interface HarnessMcpServer {
  transport: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface HarnessHook {
  event: string;
  matcher?: string;
  handlers: Array<{
    type: string;
    command?: string;
    url?: string;
    prompt?: string;
    timeout?: number;
    headers?: Record<string, string>;
    allowedEnvVars?: string[];
    model?: string;
  }>;
}

export function manifestFromIr(
  ir: ProjectIR,
  options: {
    sources: SourceId[];
    backend: BackendId;
    endpoint?: string;
    targets: TargetId[];
    preset: PresetId;
  },
): HarnessManifest {
  const preset = BACKEND_PRESETS[options.backend];
  const instructions = ir.instructions
    .filter((doc) => !doc.local && (doc.source.scope === "repo" || ir.scope === "global" || ir.scope === "all"))
    .map((doc) => doc.content.trimEnd())
    .join("\n\n");
  const servers: Record<string, HarnessMcpServer> = {};
  for (const server of ir.mcpServers) {
    servers[server.id] = sanitizeMcp(server);
  }
  return {
    version: 1,
    generator: `rigswap ${VERSION}`,
    sources: options.sources,
    instructions,
    rules: ir.rules.map(ruleFromDoc),
    skills: ir.skills.map(skillFromDoc),
    commands: ir.commands.map(commandFromDoc),
    subagents: ir.agents.map(agentFromDoc),
    mcp: { servers },
    hooks: ir.hooks.map(hookFromGroup),
    permissions: {
      allow: [...ir.permissions.allow],
      ask: [...ir.permissions.ask],
      deny: [...ir.permissions.deny],
      ...(ir.permissions.defaultMode ? { defaultMode: ir.permissions.defaultMode } : {}),
    },
    models: {
      "local-reasoning": ir.modelAliases?.["local-reasoning"] ?? preset.models["local-reasoning"],
      "local-coder": ir.modelAliases?.["local-coder"] ?? preset.models["local-coder"],
      "local-fast": ir.modelAliases?.["local-fast"] ?? preset.models["local-fast"],
    },
    backend: {
      id: options.backend,
      endpoint: (options.endpoint ?? preset.apiBase).replace(/\/$/, ""),
      apiKeyEnv: preset.apiKeyEnv,
    },
    targets: options.targets,
    preset: options.preset,
  };
}

export function stringifyManifest(manifest: HarnessManifest): string {
  const header = [
    SCHEMA_COMMENT,
    "# Canonical rigswap harness. Edit this file, then run `rigswap sync`.",
    "# Secrets must be environment-variable references such as ${GITHUB_TOKEN}. Never paste keys.",
    "",
  ].join("\n");
  const serializable: Record<string, unknown> = { ...manifest };
  if (!manifest.extends) {
    delete serializable.extends;
  }
  return `${header}${stringifyYaml(serializable)}`;
}

export function parseManifest(text: string): HarnessManifest {
  const parsed = parseYaml(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("rigswap.yaml must be a YAML mapping.");
  }
  const raw = parsed as Record<string, unknown>;
  const backendRaw = asRecord(raw.backend);
  const modelsRaw = asRecord(raw.models);
  const mcpRaw = asRecord(raw.mcp);
  const serversRaw = asRecord(mcpRaw.servers);
  const permissionsRaw = asRecord(raw.permissions);
  const manifest: HarnessManifest = {
    version: 1,
    generator: asString(raw.generator) ?? `rigswap ${VERSION}`,
    sources: asStringArray(raw.sources) as SourceId[],
    instructions: asString(raw.instructions) ?? "",
    rules: asArray(raw.rules).map(parseRule),
    skills: asArray(raw.skills).map(parseSkill),
    commands: asArray(raw.commands).map(parseCommand),
    subagents: asArray(raw.subagents).map(parseSubagent),
    mcp: { servers: parseServers(serversRaw) },
    hooks: asArray(raw.hooks).map(parseHook),
    permissions: {
      allow: asStringArray(permissionsRaw.allow),
      ask: asStringArray(permissionsRaw.ask),
      deny: asStringArray(permissionsRaw.deny),
    },
    models: {
      "local-reasoning": asString(modelsRaw["local-reasoning"]) ?? "local-reasoning",
      "local-coder": asString(modelsRaw["local-coder"]) ?? "local-coder",
      "local-fast": asString(modelsRaw["local-fast"]) ?? "local-fast",
    },
    backend: {
      id: (asString(backendRaw.id) ?? "llama-swap") as BackendId,
      endpoint: asString(backendRaw.endpoint) ?? BACKEND_PRESETS["llama-swap"].apiBase,
      apiKeyEnv: asString(backendRaw.apiKeyEnv) ?? BACKEND_PRESETS["llama-swap"].apiKeyEnv,
    },
    targets: asStringArray(raw.targets) as TargetId[],
    preset: (asString(raw.preset) ?? "portable-all") as PresetId,
  };
  const extended = parseExtends(raw.extends);
  if (extended) {
    manifest.extends = extended;
  }
  const defaultMode = asString(permissionsRaw.defaultMode);
  if (defaultMode) {
    manifest.permissions.defaultMode = defaultMode;
  }
  return manifest;
}

export function irFromManifest(
  manifest: HarnessManifest,
  root: string,
  homeDir: string,
  options: { manifestPath?: string } = {},
): ProjectIR {
  const sourcePath = options.manifestPath ?? path.join(root, MANIFEST_FILENAME);
  const source = { path: sourcePath, scope: "repo" as const };
  const ir: ProjectIR = {
    root,
    homeDir,
    scope: "repo",
    instructions: manifest.instructions
      ? [
          {
            source,
            relativePath: "CLAUDE.md",
            content: manifest.instructions,
            bytes: Buffer.byteLength(manifest.instructions),
            local: false,
          },
        ]
      : [],
    rules: manifest.rules.map((rule) => ({
      source,
      name: rule.name,
      body: rule.body,
      paths: rule.paths,
      usedGlobsKey: false,
    })),
    skills: manifest.skills.map((skill) => ({
      source: {
        path: skill.sourceDir
          ? path.join(path.isAbsolute(skill.sourceDir) ? skill.sourceDir : path.join(root, skill.sourceDir), "SKILL.md")
          : sourcePath,
        scope: "repo" as const,
      },
      name: skill.name,
      dirName: skill.dirName,
      body: skill.body,
      frontmatter: skill.description ? { name: skill.name, description: skill.description } : { name: skill.name },
      assets: skill.assets ?? [],
      ...(skill.description ? { description: skill.description } : {}),
    })),
    commands: manifest.commands.map((command) => ({
      source,
      name: command.name,
      body: command.body,
      frontmatter: command.description ? { description: command.description } : {},
      ...(command.description ? { description: command.description } : {}),
    })),
    agents: manifest.subagents.map((agent) => ({
      source,
      name: agent.name,
      body: agent.body,
      frontmatter: {},
      ...(agent.description ? { description: agent.description } : {}),
      ...(agent.tools ? { tools: agent.tools } : {}),
      ...(agent.model ? { model: agent.model } : {}),
    })),
    mcpServers: Object.entries(manifest.mcp.servers).map(([id, server]) => mcpFromHarness(id, server, source)),
    permissions: manifest.permissions,
    hooks: manifest.hooks.map((hook) => ({
      event: hook.event,
      source,
      handlers: hook.handlers.map((handler) => ({
        type: handler.type,
        raw: handler as unknown as Record<string, unknown>,
        ...(handler.command ? { command: handler.command } : {}),
        ...(handler.url ? { url: handler.url } : {}),
        ...(handler.prompt ? { prompt: handler.prompt } : {}),
        ...(handler.timeout !== undefined ? { timeout: handler.timeout } : {}),
        ...(handler.headers && Object.keys(handler.headers).length > 0 ? { headers: handler.headers } : {}),
        ...(handler.allowedEnvVars && handler.allowedEnvVars.length > 0
          ? { allowedEnvVars: handler.allowedEnvVars }
          : {}),
        ...(handler.model ? { model: handler.model } : {}),
      })),
      ...(hook.matcher ? { matcher: hook.matcher } : {}),
    })),
    env: {},
    artifacts: [],
    settingsFiles: [],
    unconverted: [],
    sources: manifest.sources,
    protectedPaths: [sourcePath],
    parseFindings: [],
    modelAliases: {
      "local-reasoning": manifest.models["local-reasoning"],
      "local-coder": manifest.models["local-coder"],
      "local-fast": manifest.models["local-fast"],
    },
  };
  return ir;
}

export function collectManifestEnvNames(manifest: HarnessManifest, extraText = ""): string[] {
  const names = new Set<string>();
  names.add(manifest.backend.apiKeyEnv);
  const visit = (value: string) => {
    const direct = envVarNameFromRef(value);
    if (direct) names.add(direct);
    for (const name of collectEnvRefs(value)) names.add(name);
    for (const match of value.matchAll(/\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
      if (match[1]) names.add(match[1]);
    }
    for (const match of value.matchAll(/\$\{([A-Z_][A-Z0-9_]*)\}/g)) {
      if (match[1]) names.add(match[1]);
    }
  };
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      visit(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value && typeof value === "object") {
      Object.values(value as Record<string, unknown>).forEach(walk);
    }
  };
  walk(manifest);
  if (extraText) visit(extraText);
  return [...names].sort();
}

function sanitizeMcp(server: McpServer): HarnessMcpServer {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(server.env)) {
    env[key] = sanitizeSecret(server.id, key, value);
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(server.headers)) {
    headers[key] = sanitizeSecret(server.id, key, value);
  }
  const result: HarnessMcpServer = { transport: server.transport };
  if (server.command) result.command = server.command;
  if (server.args.length > 0) result.args = server.args.map((arg, index) => sanitizeSecret(server.id, `arg${index}`, arg));
  if (Object.keys(env).length > 0) result.env = env;
  if (server.url) result.url = sanitizeSecret(server.id, "url", server.url);
  if (Object.keys(headers).length > 0) result.headers = headers;
  if (server.disabled) result.disabled = true;
  return result;
}

function sanitizeSecret(serverId: string, key: string, value: string): string {
  const envName = envVarNameFromRef(value.replace(/^Bearer\s+/i, "").trim());
  if (envName) {
    const prefix = /^Bearer\s+/i.test(value.trim()) ? "Bearer " : "";
    return `${prefix}\${${envName}}`;
  }
  if (collectEnvRefs(value).length > 0 || /\$\{[A-Z0-9_]+\}/i.test(value)) {
    return value;
  }
  if (looksLikeSecretValue(value) || /(?:key|token|secret|password)/i.test(key)) {
    return `\${${placeholderEnvName(serverId, key)}}`;
  }
  return value;
}

function mcpFromHarness(
  id: string,
  server: HarnessMcpServer,
  source: { path: string; scope: "repo" },
): McpServer {
  const mcp: McpServer = {
    id,
    source,
    transport: (server.transport as McpServer["transport"]) ?? "unknown",
    args: server.args ?? [],
    env: server.env ?? {},
    headers: server.headers ?? {},
    raw: server as unknown as Record<string, unknown>,
  };
  if (server.command) mcp.command = server.command;
  if (server.url) mcp.url = server.url;
  if (server.disabled) mcp.disabled = true;
  return mcp;
}

function ruleFromDoc(rule: RuleDoc): HarnessRule {
  return { name: toSafePathSegment(rule.name, "rule"), paths: rule.paths, body: rule.body };
}

function skillFromDoc(skill: SkillDoc): HarnessSkill {
  const result: HarnessSkill = {
    name: toSafePathSegment(skill.name, "skill"),
    dirName: toSafePathSegment(skill.dirName, "skill"),
    body: skill.body,
  };
  if (skill.description) result.description = skill.description;
  if (skill.assets.length > 0) result.assets = [...skill.assets];
  if (path.basename(skill.source.path) === "SKILL.md") {
    result.sourceDir = path.dirname(skill.source.path);
  }
  return result;
}

function commandFromDoc(command: CommandDoc): HarnessCommand {
  const result: HarnessCommand = { name: toSafePathSegment(command.name, "command"), body: command.body };
  if (command.description) result.description = command.description;
  return result;
}

function agentFromDoc(agent: AgentDoc): HarnessSubagent {
  const result: HarnessSubagent = { name: toSafePathSegment(agent.name, "agent"), body: agent.body };
  if (agent.description) result.description = agent.description;
  if (agent.tools) result.tools = agent.tools;
  if (agent.model) result.model = agent.model;
  return result;
}

function hookFromGroup(hook: HookGroup): HarnessHook {
  const result: HarnessHook = {
    event: hook.event,
    handlers: hook.handlers.map((handler) => {
      const item: HarnessHook["handlers"][number] = { type: handler.type };
      if (handler.command) item.command = handler.command;
      if (handler.url) item.url = handler.url;
      if (handler.prompt) item.prompt = handler.prompt;
      if (handler.timeout !== undefined) item.timeout = handler.timeout;
      if (handler.headers && Object.keys(handler.headers).length > 0) {
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(handler.headers)) {
          headers[key] = sanitizeSecret("hook", key, value);
        }
        item.headers = headers;
      }
      if (handler.allowedEnvVars && handler.allowedEnvVars.length > 0) {
        item.allowedEnvVars = [...handler.allowedEnvVars];
      }
      if (handler.model) item.model = handler.model;
      return item;
    }),
  };
  if (hook.matcher) result.matcher = hook.matcher;
  return result;
}

function parseRule(value: unknown): HarnessRule {
  const raw = asRecord(value);
  return {
    name: assertSafePathSegment(asString(raw.name) ?? "rule", "rule name"),
    paths: asStringArray(raw.paths),
    body: asString(raw.body) ?? "",
  };
}

function parseSkill(value: unknown): HarnessSkill {
  const raw = asRecord(value);
  const skill: HarnessSkill = {
    name: assertSafePathSegment(asString(raw.name) ?? "skill", "skill name"),
    dirName: assertSafePathSegment(asString(raw.dirName) ?? asString(raw.name) ?? "skill", "skill dirName"),
    body: asString(raw.body) ?? "",
  };
  const description = asString(raw.description);
  if (description) skill.description = description;
  const assets = asStringArray(raw.assets);
  if (assets.length > 0) skill.assets = assets;
  const sourceDir = asString(raw.sourceDir);
  if (sourceDir) skill.sourceDir = sourceDir;
  return skill;
}

function parseCommand(value: unknown): HarnessCommand {
  const raw = asRecord(value);
  const command: HarnessCommand = {
    name: assertSafePathSegment(asString(raw.name) ?? "command", "command name"),
    body: asString(raw.body) ?? "",
  };
  const description = asString(raw.description);
  if (description) command.description = description;
  return command;
}

function parseSubagent(value: unknown): HarnessSubagent {
  const raw = asRecord(value);
  const agent: HarnessSubagent = {
    name: assertSafePathSegment(asString(raw.name) ?? "agent", "subagent name"),
    body: asString(raw.body) ?? "",
  };
  const description = asString(raw.description);
  if (description) agent.description = description;
  const tools = asStringArray(raw.tools);
  if (tools.length > 0) agent.tools = tools;
  const model = asString(raw.model);
  if (model) agent.model = model;
  return agent;
}

function parseHook(value: unknown): HarnessHook {
  const raw = asRecord(value);
  const hook: HarnessHook = {
    event: asString(raw.event) ?? "unknown",
    handlers: asArray(raw.handlers).map((handler) => {
      const item = asRecord(handler);
      const parsed: HarnessHook["handlers"][number] = { type: asString(item.type) ?? "command" };
      const command = asString(item.command);
      const url = asString(item.url);
      const prompt = asString(item.prompt);
      if (command) parsed.command = command;
      if (url) parsed.url = url;
      if (prompt) parsed.prompt = prompt;
      if (typeof item.timeout === "number") parsed.timeout = item.timeout;
      const headers = asStringRecord(item.headers);
      if (Object.keys(headers).length > 0) parsed.headers = headers;
      const allowedEnvVars = asStringArray(item.allowedEnvVars);
      if (allowedEnvVars.length > 0) parsed.allowedEnvVars = allowedEnvVars;
      const model = asString(item.model);
      if (model) parsed.model = model;
      return parsed;
    }),
  };
  const matcher = asString(raw.matcher);
  if (matcher) hook.matcher = matcher;
  return hook;
}

function parseServers(raw: Record<string, unknown>): Record<string, HarnessMcpServer> {
  const servers: Record<string, HarnessMcpServer> = {};
  for (const [id, value] of Object.entries(raw)) {
    assertSafePathSegment(id, "MCP server id");
    const item = asRecord(value);
    const server: HarnessMcpServer = { transport: asString(item.transport) ?? "stdio" };
    const command = asString(item.command);
    const url = asString(item.url);
    if (command) server.command = command;
    if (url) server.url = url;
    const args = asStringArray(item.args);
    if (args.length > 0) server.args = args;
    const env = asStringRecord(item.env);
    if (Object.keys(env).length > 0) server.env = env;
    const headers = asStringRecord(item.headers);
    if (Object.keys(headers).length > 0) server.headers = headers;
    servers[id] = server;
  }
  return servers;
}

function parseExtends(value: unknown): HarnessExtendsRef | HarnessExtendsRef[] | undefined {
  const single = parseExtendsEntry(value);
  if (single) {
    return single;
  }
  if (Array.isArray(value)) {
    const items = value.map(parseExtendsEntry).filter((item): item is HarnessExtendsRef => item !== undefined);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function parseExtendsEntry(value: unknown): HarnessExtendsRef | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const source = asString(raw.source)?.trim();
  if (!source) {
    return undefined;
  }
  const sha256 = asString(raw.sha256)?.trim();
  return sha256 ? { source, sha256 } : { source };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") result[key] = entry;
  }
  return result;
}
