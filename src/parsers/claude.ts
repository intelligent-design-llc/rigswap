import { readdir } from "node:fs/promises";
import path from "node:path";
import { resolveHomeDir } from "../home.js";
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
import { pushParseFinding } from "./shared.js";
import { detectTier } from "../mappers.js";
import { parseClaudeToolList } from "../tools.js";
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
  UnconvertedFeature,
} from "../types.js";

export interface ParseOptions {
  root: string;
  scope: Scope;
  homeDir?: string;
}

export async function parseClaudeProject(options: ParseOptions): Promise<ProjectIR> {
  const root = path.resolve(options.root);
  const homeDir = resolveHomeDir(options.homeDir);
  const ir: ProjectIR = {
    root,
    homeDir,
    scope: options.scope,
    instructions: [],
    rules: [],
    skills: [],
    commands: [],
    agents: [],
    mcpServers: [],
    permissions: { allow: [], ask: [], deny: [] },
    repoPermissions: { allow: [], ask: [], deny: [] },
    globalPermissions: { allow: [], ask: [], deny: [] },
    hooks: [],
    env: {},
    artifacts: [],
    settingsFiles: [],
    unconverted: [],
    parseFindings: [],
  };

  if (options.scope === "repo" || options.scope === "all") {
    await parseRepoScope(ir, root);
    await collectClaudeJsonMcps(ir, path.join(homeDir, ".claude.json"), root, "repo");
  }
  if (options.scope === "global" || options.scope === "all") {
    await parseGlobalScope(ir, homeDir, root);
  }

  ir.mcpServers = resolveMcpPrecedence(ir.mcpServers);
  ir.artifacts = buildInventory(ir);
  return ir;
}

async function parseRepoScope(ir: ProjectIR, root: string): Promise<void> {
  await collectInstructions(ir, root, root, "repo");
  await collectClaudeDir(ir, path.join(root, ".claude"), root, "repo");
  await collectMcpFile(ir, path.join(root, ".mcp.json"), "repo");
  await collectUnconvertedClaudeDirs(ir, path.join(root, ".claude"));
}

async function parseGlobalScope(ir: ProjectIR, homeDir: string, root: string): Promise<void> {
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
  await collectClaudeJsonMcps(ir, path.join(homeDir, ".claude.json"), root, "global");
  await collectUnconvertedHomeFeatures(ir, homeDir);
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
    if (!entry.isFile() && !entry.isSymbolicLink()) {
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
    const allowedTools = asString(parsed.data["allowed-tools"]);
    const argumentHint = asString(parsed.data["argument-hint"]);
    if (description) command.description = description;
    if (model) command.model = model;
    if (agent) command.agent = agent;
    if (allowedTools) command.allowedTools = allowedTools;
    if (argumentHint) command.argumentHint = argumentHint;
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
    const tools = parseClaudeToolList(parsed.data.tools);
    if (description) agent.description = description;
    if (model) agent.model = model;
    if (tools.length > 0) agent.tools = tools;
    if (parsed.data.mcpServers !== undefined) agent.mcpServers = parsed.data.mcpServers;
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
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushParseFinding(ir, {
      id: "invalid-json",
      severity: "error",
      path: filePath,
      message: `Settings file is not valid JSON: ${message}`,
    });
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  const settings = parsed as Record<string, unknown>;
  const source: SourceRef = { path: filePath, scope };

  if (settings.permissions && typeof settings.permissions === "object") {
    const permissions = settings.permissions as Record<string, unknown>;
    for (const key of ["allow", "ask", "deny"] as const) {
      if (permissions[key] !== undefined && !Array.isArray(permissions[key])) {
        pushParseFinding(ir, {
          id: "invalid-permissions",
          severity: "error",
          path: filePath,
          message: `permissions.${key} must be an array of rule strings.`,
        });
        return;
      }
    }
    const allow = asStringArray(permissions.allow);
    const ask = asStringArray(permissions.ask);
    const deny = asStringArray(permissions.deny);
    ir.permissions.allow.push(...allow);
    ir.permissions.ask.push(...ask);
    ir.permissions.deny.push(...deny);
    const scoped = scope === "global" ? (ir.globalPermissions ??= { allow: [], ask: [], deny: [] }) : (ir.repoPermissions ??= { allow: [], ask: [], deny: [] });
    scoped.allow.push(...allow);
    scoped.ask.push(...ask);
    scoped.deny.push(...deny);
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

  collectSettingsUnconverted(ir, settings, filePath);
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
  ingestMcpServers(ir, parsed as Record<string, unknown>, { path: filePath, scope });
}

async function collectClaudeJsonMcps(
  ir: ProjectIR,
  filePath: string,
  repoRoot: string,
  mode: "repo" | "global",
): Promise<void> {
  if (!(await pathExists(filePath))) {
    return;
  }
  if (mode === "repo") {
    ir.parseFindings ??= [];
    ir.parseFindings.push({
      id: "claude-json-project-mcp-read",
      severity: "info",
      path: filePath,
      message: "Read ~/.claude.json for project MCP entries during repo-scope scan.",
      hint: "Repo-scope scan looks up this project's MCP servers in the user Claude config; no other home files are read.",
    });
  }
  let parsed: unknown;
  try {
    parsed = await readJsonIfExists(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushParseFinding(ir, {
      id: "invalid-json",
      severity: "error",
      path: filePath,
      message: `Claude config is not valid JSON: ${message}`,
    });
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  const root = parsed as Record<string, unknown>;
  if (mode === "global") {
    ingestMcpServers(ir, root, { path: filePath, scope: "global" });
  }
  const projects = root.projects;
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
    return;
  }
  const projectEntry = findProjectMcpBlock(projects as Record<string, unknown>, repoRoot);
  if (projectEntry) {
    ingestMcpServers(ir, projectEntry, { path: filePath, scope: "repo" });
  }
}

function findProjectMcpBlock(
  projects: Record<string, unknown>,
  repoRoot: string,
): Record<string, unknown> | undefined {
  const candidates = projectPathCandidates(repoRoot);
  for (const [key, value] of Object.entries(projects)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    if (candidates.has(normalizeProjectPath(key))) {
      return value as Record<string, unknown>;
    }
  }
  return undefined;
}

function projectPathCandidates(repoRoot: string): Set<string> {
  const resolved = path.resolve(repoRoot);
  return new Set([
    normalizeProjectPath(repoRoot),
    normalizeProjectPath(resolved),
    normalizeProjectPath(`${resolved}${path.sep}`),
  ]);
}

function normalizeProjectPath(value: string): string {
  return path.resolve(value).replace(/[\\/]+$/, "");
}

function ingestMcpServers(
  ir: ProjectIR,
  root: Record<string, unknown>,
  source: SourceRef,
): void {
  const servers = (root.mcpServers ?? root.mcp_servers) as Record<string, unknown> | undefined;
  if (!servers || typeof servers !== "object") {
    return;
  }
  for (const [id, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    if (ir.mcpServers.some((server) => server.id === id && server.source.path === source.path)) {
      continue;
    }
    ir.mcpServers.push(parseMcpServer(id, raw as Record<string, unknown>, source));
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
  const cwd = asString(raw.cwd);
  if (cwd) server.cwd = cwd;
  if (raw.oauth !== undefined) server.oauth = raw.oauth;
  return server;
}

function collectSettingsUnconverted(
  ir: ProjectIR,
  settings: Record<string, unknown>,
  filePath: string,
): void {
  if (settings.env && typeof settings.env === "object" && Object.keys(settings.env as object).length > 0) {
    pushUnconverted(ir, {
      id: "unconverted-settings-env",
      path: filePath,
      message: "Claude `settings.env` is not copied into OpenCode config.",
      hint: "Export those variables in the shell or a local env file after migration.",
    });
  }
  if (settings.permissions && typeof settings.permissions === "object") {
    const defaultMode = asString((settings.permissions as Record<string, unknown>).defaultMode);
    if (defaultMode) {
      pushUnconverted(ir, {
        id: "unconverted-default-mode",
        path: filePath,
        message: `Claude permission defaultMode \`${defaultMode}\` has no OpenCode equivalent.`,
        hint: "Review OpenCode permission defaults after migration.",
      });
    }
  }
  if (settings.outputStyle !== undefined || settings.outputStyles !== undefined) {
    pushUnconverted(ir, {
      id: "unconverted-output-style",
      path: filePath,
      message: "Claude output styles cannot be losslessly converted.",
      hint: "Port the selected output style into AGENTS.md or an OpenCode agent prompt.",
    });
  }
  if (
    settings.enabledPlugins !== undefined ||
    settings.extraKnownMarketplaces !== undefined ||
    settings.plugins !== undefined
  ) {
    pushUnconverted(ir, {
      id: "unconverted-plugins",
      path: filePath,
      message: "Claude plugins or marketplaces cannot be losslessly converted.",
      hint: "Reinstall equivalent OpenCode plugins after migration.",
    });
  }
}

async function collectUnconvertedHomeFeatures(ir: ProjectIR, homeDir: string): Promise<void> {
  await collectUnconvertedClaudeDirs(ir, path.join(homeDir, ".claude"));
}

async function collectUnconvertedClaudeDirs(ir: ProjectIR, claudeDir: string): Promise<void> {
  const pluginDir = path.join(claudeDir, "plugins");
  if (await pathExists(pluginDir)) {
    pushUnconverted(ir, {
      id: "unconverted-plugins",
      path: pluginDir,
      message: "Claude plugins or marketplaces cannot be losslessly converted.",
      hint: "Reinstall equivalent OpenCode plugins after migration.",
    });
  }
  const stylesDir = path.join(claudeDir, "output-styles");
  if (await pathExists(stylesDir)) {
    pushUnconverted(ir, {
      id: "unconverted-output-style",
      path: stylesDir,
      message: "Claude output styles cannot be losslessly converted.",
      hint: "Port the selected output style into AGENTS.md or an OpenCode agent prompt.",
    });
  }
}

function pushUnconverted(ir: ProjectIR, feature: UnconvertedFeature): void {
  ir.unconverted.push(feature);
}

function detectTransport(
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

function resolveMcpPrecedence(servers: McpServer[]): McpServer[] {
  const ranked = [...servers].sort((left, right) => mcpSourceRank(left) - mcpSourceRank(right));
  const byId = new Map<string, McpServer>();
  for (const server of ranked) {
    byId.set(server.id, server);
  }
  return [...byId.values()];
}

function mcpSourceRank(server: McpServer): number {
  const sourcePath = server.source.path.replace(/\\/g, "/");
  if (sourcePath.endsWith("/.claude.json") || sourcePath.endsWith(".claude.json")) {
    return server.source.scope === "repo" ? 3 : 1;
  }
  if (sourcePath.endsWith(".mcp.json")) {
    return 2;
  }
  return 0;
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
          const prompt = asString(handler.prompt);
          const model = asString(handler.model);
          if (command) parsedHandler.command = command;
          if (url) parsedHandler.url = url;
          if (prompt) parsedHandler.prompt = prompt;
          if (model) parsedHandler.model = model;
          if (typeof handler.timeout === "number" && Number.isFinite(handler.timeout)) {
            parsedHandler.timeout = handler.timeout;
          }
          const headers = asStringRecord(handler.headers);
          if (Object.keys(headers).length > 0) parsedHandler.headers = headers;
          const allowedEnvVars = asStringArray(handler.allowedEnvVars);
          if (allowedEnvVars.length > 0) parsedHandler.allowedEnvVars = allowedEnvVars;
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
