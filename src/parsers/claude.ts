import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  asBoolean,
  asString,
  asStringArray,
  parseFrontmatter,
} from "../frontmatter.js";
import {
  isDirectory,
  listDirs,
  listFilesRecursive,
  listMarkdownFiles,
  pathExists,
  readJsonIfExists,
  readTextIfExists,
  relativePosix,
  SKIP_DIR_NAMES,
} from "../fsutil.js";
import { detectTier } from "../mappers.js";
import type {
  AgentDoc,
  ArtifactInventoryItem,
  CommandDoc,
  HookGroup,
  InstructionDoc,
  McpServer,
  McpTransport,
  PermissionSet,
  ProjectIR,
  RuleDoc,
  Scope,
  SkillDoc,
  SourceRef,
} from "../types.js";

export interface ParseOptions {
  root: string;
  scope: Scope;
  homeDir?: string;
}

export async function parseClaudeProject(options: ParseOptions): Promise<ProjectIR> {
  const root = path.resolve(options.root);
  const homeDir = options.homeDir ?? os.homedir();
  const ir: ProjectIR = {
    root,
    scope: options.scope,
    instructions: [],
    rules: [],
    skills: [],
    commands: [],
    agents: [],
    mcpServers: [],
    permissions: { allow: [], ask: [], deny: [] },
    hooks: [],
    env: {},
    artifacts: [],
    settingsFiles: [],
  };

  if (options.scope === "repo" || options.scope === "all") {
    await parseRepoScope(ir, root);
  }
  if (options.scope === "global" || options.scope === "all") {
    await parseGlobalScope(ir, homeDir);
  }

  ir.artifacts = buildInventory(ir);
  return ir;
}

async function parseRepoScope(ir: ProjectIR, root: string): Promise<void> {
  await collectInstructions(ir, root, root, "repo");
  await collectClaudeDir(ir, path.join(root, ".claude"), root, "repo");
  await collectMcpFile(ir, path.join(root, ".mcp.json"), "repo");
}

async function parseGlobalScope(ir: ProjectIR, homeDir: string): Promise<void> {
  const claudeHome = path.join(homeDir, ".claude");
  const globalClaudeMd = path.join(claudeHome, "CLAUDE.md");
  const content = await readTextIfExists(globalClaudeMd);
  if (content !== undefined) {
    ir.instructions.push({
      source: { path: globalClaudeMd, scope: "global" },
      relativePath: "CLAUDE.md",
      content,
      bytes: Buffer.byteLength(content),
      local: false,
    });
  }
  await collectClaudeDir(ir, claudeHome, claudeHome, "global");
  await collectMcpFile(ir, path.join(homeDir, ".claude.json"), "global");
}

async function collectInstructions(
  ir: ProjectIR,
  dir: string,
  root: string,
  scope: "repo" | "global",
): Promise<void> {
  if (!(await isDirectory(dir))) {
    return;
  }
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) {
        continue;
      }
      await collectInstructions(ir, full, root, scope);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (entry.name === "CLAUDE.md" || entry.name === "CLAUDE.local.md") {
      const content = (await readTextIfExists(full)) ?? "";
      ir.instructions.push({
        source: { path: full, scope },
        relativePath: relativePosix(root, full),
        content,
        bytes: Buffer.byteLength(content),
        local: entry.name === "CLAUDE.local.md",
      });
    }
  }
}

async function collectClaudeDir(
  ir: ProjectIR,
  claudeDir: string,
  rootForRelative: string,
  scope: "repo" | "global",
): Promise<void> {
  if (!(await pathExists(claudeDir))) {
    return;
  }

  await collectRules(ir, path.join(claudeDir, "rules"), scope);
  await collectCommands(ir, path.join(claudeDir, "commands"), scope);
  await collectSkills(ir, path.join(claudeDir, "skills"), scope);
  await collectAgents(ir, path.join(claudeDir, "agents"), scope);
  await collectSettings(ir, path.join(claudeDir, "settings.json"), scope, false);
  if (scope === "repo") {
    await collectSettings(ir, path.join(claudeDir, "settings.local.json"), scope, true);
  }

  void rootForRelative;
}

async function collectRules(ir: ProjectIR, rulesDir: string, scope: "repo" | "global"): Promise<void> {
  for (const file of await listMarkdownFiles(rulesDir)) {
    const raw = (await readTextIfExists(file)) ?? "";
    const parsed = parseFrontmatter(raw);
    const usedGlobsKey = parsed.data.globs !== undefined && parsed.data.paths === undefined;
    const paths = asStringArray(parsed.data.paths ?? parsed.data.globs);
    ir.rules.push({
      source: { path: file, scope },
      name: path.basename(file, ".md"),
      body: parsed.body,
      paths,
      usedGlobsKey,
      ...(parsed.error ? { frontmatterError: parsed.error } : {}),
    });
  }
}

async function collectCommands(
  ir: ProjectIR,
  commandsDir: string,
  scope: "repo" | "global",
): Promise<void> {
  for (const file of await listMarkdownFiles(commandsDir)) {
    const raw = (await readTextIfExists(file)) ?? "";
    const parsed = parseFrontmatter(raw);
    const relative = relativePosix(commandsDir, file).replace(/\.md$/, "");
    const command: CommandDoc = {
      source: { path: file, scope },
      name: relative,
      body: parsed.body,
      frontmatter: parsed.data,
    };
    const description = asString(parsed.data.description);
    const model = asString(parsed.data.model);
    const agent = asString(parsed.data.agent);
    if (description) command.description = description;
    if (model) command.model = model;
    if (agent) command.agent = agent;
    if (parsed.error) command.frontmatterError = parsed.error;
    ir.commands.push(command);
  }
}

async function collectSkills(
  ir: ProjectIR,
  skillsDir: string,
  scope: "repo" | "global",
): Promise<void> {
  for (const dirName of await listDirs(skillsDir)) {
    const skillDir = path.join(skillsDir, dirName);
    const skillFile = path.join(skillDir, "SKILL.md");
    if (!(await pathExists(skillFile))) {
      continue;
    }
    const raw = (await readTextIfExists(skillFile)) ?? "";
    const parsed = parseFrontmatter(raw);
    const assets = (await listFilesRecursive(skillDir))
      .filter((file) => path.basename(file) !== "SKILL.md")
      .map((file) => relativePosix(skillDir, file));
    const skill: SkillDoc = {
      source: { path: skillFile, scope },
      name: asString(parsed.data.name) ?? dirName,
      dirName,
      body: parsed.body,
      frontmatter: parsed.data,
      assets,
    };
    const description = asString(parsed.data.description);
    if (description) skill.description = description;
    const disable = asBoolean(parsed.data["disable-model-invocation"]);
    if (disable !== undefined) skill.disableModelInvocation = disable;
    const allowed = parsed.data["allowed-tools"];
    if (typeof allowed === "string") skill.allowedTools = allowed;
    if (parsed.data.hooks !== undefined) skill.hooks = parsed.data.hooks;
    if (parsed.error) skill.frontmatterError = parsed.error;
    ir.skills.push(skill);
  }
}

async function collectAgents(
  ir: ProjectIR,
  agentsDir: string,
  scope: "repo" | "global",
): Promise<void> {
  for (const file of await listMarkdownFiles(agentsDir)) {
    const raw = (await readTextIfExists(file)) ?? "";
    const parsed = parseFrontmatter(raw);
    const agent: AgentDoc = {
      source: { path: file, scope },
      name: asString(parsed.data.name) ?? path.basename(file, ".md"),
      body: parsed.body,
      frontmatter: parsed.data,
    };
    const description = asString(parsed.data.description);
    const model = asString(parsed.data.model);
    const tools = asStringArray(parsed.data.tools);
    if (description) agent.description = description;
    if (model) agent.model = model;
    if (tools.length > 0) agent.tools = tools;
    if (parsed.error) agent.frontmatterError = parsed.error;
    ir.agents.push(agent);
  }
}

async function collectSettings(
  ir: ProjectIR,
  filePath: string,
  scope: "repo" | "global",
  local: boolean,
): Promise<void> {
  if (!(await pathExists(filePath))) {
    return;
  }
  ir.settingsFiles.push({ path: filePath, scope, local });
  if (local) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = await readJsonIfExists(filePath);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  const settings = parsed as Record<string, unknown>;
  const source: SourceRef = { path: filePath, scope };

  if (settings.permissions && typeof settings.permissions === "object") {
    const permissions = settings.permissions as Record<string, unknown>;
    ir.permissions.allow.push(...asStringArray(permissions.allow));
    ir.permissions.ask.push(...asStringArray(permissions.ask));
    ir.permissions.deny.push(...asStringArray(permissions.deny));
    const defaultMode = asString(permissions.defaultMode);
    if (defaultMode) {
      ir.permissions.defaultMode = defaultMode;
    }
  }

  if (settings.hooks && typeof settings.hooks === "object") {
    ir.hooks.push(...parseHooks(settings.hooks as Record<string, unknown>, source));
  }

  const model = asString(settings.model);
  if (model) {
    const tier = detectTier(model);
    ir.model = tier ? { raw: model, tier } : { raw: model };
  }

  if (settings.env && typeof settings.env === "object") {
    for (const [key, value] of Object.entries(settings.env as Record<string, unknown>)) {
      if (typeof value === "string") {
        ir.env[key] = value;
      }
    }
  }
}

async function collectMcpFile(
  ir: ProjectIR,
  filePath: string,
  scope: "repo" | "global",
): Promise<void> {
  if (!(await pathExists(filePath))) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = await readJsonIfExists(filePath);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  const root = parsed as Record<string, unknown>;
  const servers = (root.mcpServers ?? root.mcp_servers) as Record<string, unknown> | undefined;
  if (!servers || typeof servers !== "object") {
    return;
  }
  for (const [id, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    ir.mcpServers.push(parseMcpServer(id, raw as Record<string, unknown>, { path: filePath, scope }));
  }
}

function parseMcpServer(id: string, raw: Record<string, unknown>, source: SourceRef): McpServer {
  const type = asString(raw.type);
  const url = asString(raw.url);
  const command = asString(raw.command);
  const transport = detectTransport(type, url, command);
  const server: McpServer = {
    id,
    source,
    transport,
    args: asStringArray(raw.args),
    env: asStringRecord(raw.env),
    headers: asStringRecord(raw.headers),
    raw,
  };
  if (command) server.command = command;
  if (url) server.url = url;
  return server;
}

function detectTransport(
  type: string | undefined,
  url: string | undefined,
  command: string | undefined,
): McpTransport {
  if (type === "http" || type === "streamable-http") return "http";
  if (type === "sse") return "sse";
  if (type === "ws") return "ws";
  if (type === "stdio") return "stdio";
  if (url) return "http";
  if (command) return "stdio";
  return "unknown";
}

function parseHooks(hooks: Record<string, unknown>, source: SourceRef): HookGroup[] {
  const groups: HookGroup[] = [];
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) {
      continue;
    }
    for (const group of value) {
      if (!group || typeof group !== "object") {
        continue;
      }
      const record = group as Record<string, unknown>;
      const handlersRaw = Array.isArray(record.hooks) ? record.hooks : [];
      const handlers = handlersRaw
        .filter((handler): handler is Record<string, unknown> => !!handler && typeof handler === "object")
        .map((handler) => {
          const parsedHandler: HookGroup["handlers"][number] = {
            type: asString(handler.type) ?? "command",
            raw: handler,
          };
          const command = asString(handler.command);
          const url = asString(handler.url);
          if (command) parsedHandler.command = command;
          if (url) parsedHandler.url = url;
          return parsedHandler;
        });
      const parsed: HookGroup = { event, handlers, source };
      const matcher = asString(record.matcher);
      if (matcher) parsed.matcher = matcher;
      groups.push(parsed);
    }
  }
  return groups;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") {
      result[key] = entry;
    }
  }
  return result;
}

function buildInventory(ir: ProjectIR): ArtifactInventoryItem[] {
  const items: ArtifactInventoryItem[] = [];
  for (const doc of ir.instructions) {
    items.push({
      path: displayPath(ir.root, doc.source.path),
      kind: doc.local ? "instructions-local" : "instructions",
      scope: doc.source.scope,
      summary: `${doc.content.split("\n").length} lines, ${doc.bytes} bytes`,
    });
  }
  for (const rule of ir.rules) {
    items.push({
      path: displayPath(ir.root, rule.source.path),
      kind: "rule",
      scope: rule.source.scope,
      summary: rule.usedGlobsKey ? "uses globs: instead of paths:" : `paths: ${rule.paths.join(", ") || "(none)"}`,
    });
  }
  for (const command of ir.commands) {
    items.push({
      path: displayPath(ir.root, command.source.path),
      kind: "command",
      scope: command.source.scope,
      summary: command.description ?? command.name,
    });
  }
  for (const skill of ir.skills) {
    items.push({
      path: displayPath(ir.root, skill.source.path),
      kind: "skill",
      scope: skill.source.scope,
      summary: `${skill.assets.length} asset(s)`,
    });
  }
  for (const agent of ir.agents) {
    items.push({
      path: displayPath(ir.root, agent.source.path),
      kind: "agent",
      scope: agent.source.scope,
      summary: agent.model ? `model: ${agent.model}` : agent.name,
    });
  }
  if (ir.mcpServers.length > 0) {
    const source = ir.mcpServers[0]?.source.path ?? ".mcp.json";
    items.push({
      path: displayPath(ir.root, source),
      kind: "mcp",
      scope: ir.mcpServers[0]?.source.scope ?? "repo",
      summary: `${ir.mcpServers.length} server(s): ${ir.mcpServers.map((server) => server.id).join(", ")}`,
    });
  }
  if (ir.hooks.length > 0 || ir.permissions.allow.length + ir.permissions.ask.length + ir.permissions.deny.length > 0) {
    items.push({
      path: ".claude/settings.json",
      kind: "settings",
      scope: "repo",
      summary: `${ir.permissions.allow.length} allow, ${ir.permissions.ask.length} ask, ${ir.permissions.deny.length} deny, ${ir.hooks.length} hook group(s)`,
    });
  }
  for (const settingsFile of ir.settingsFiles) {
    if (!settingsFile.local) {
      continue;
    }
    items.push({
      path: displayPath(ir.root, settingsFile.path),
      kind: "settings-local",
      scope: settingsFile.scope,
      summary: "machine-local settings; not merged into shared OpenCode config",
    });
  }
  return items;
}

function displayPath(root: string, filePath: string): string {
  const relative = relativePosix(root, filePath);
  return relative.startsWith("..") ? filePath : relative;
}
