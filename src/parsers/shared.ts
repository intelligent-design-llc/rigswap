import path from "node:path";
import { resolveHomeDir } from "../home.js";
import {
  asBoolean,
  asString,
  parseFrontmatter,
} from "../frontmatter.js";
import {
  listDirs,
  listFilesBySuffix,
  listFilesRecursive,
  pathExists,
  readTextIfExists,
  relativePosix,
} from "../fsutil.js";
import { detectLogicalTier, detectTier } from "../mappers.js";
import type {
  AgentDoc,
  ArtifactInventoryItem,
  CommandDoc,
  InstructionDoc,
  LintFinding,
  ModelRef,
  ProjectIR,
  RuleDoc,
  Scope,
  SkillDoc,
  SourceId,
  SourceRef,
} from "../types.js";
import { MANAGED_START } from "../version.js";

export interface ParseOptions {
  root: string;
  scope: Scope;
  homeDir?: string;
}

export const SOURCE_ORDER: SourceId[] = [
  "claude",
  "codex",
  "cursor",
  "windsurf",
  "copilot",
  "cline",
  "continue",
  "goose",
];

export function emptyIr(root: string, homeDir: string, scope: Scope): ProjectIR {
  return {
    root,
    homeDir,
    scope,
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
    sources: [],
    protectedPaths: [],
    parseFindings: [],
  };
}

export function resolveHome(options: ParseOptions): { root: string; homeDir: string } {
  return {
    root: path.resolve(options.root),
    homeDir: resolveHomeDir(options.homeDir),
  };
}

export function pushParseFinding(ir: ProjectIR, finding: LintFinding): void {
  ir.parseFindings = ir.parseFindings ?? [];
  ir.parseFindings.push(finding);
}

export function protect(ir: ProjectIR, filePath: string): void {
  ir.protectedPaths = ir.protectedPaths ?? [];
  if (!ir.protectedPaths.includes(filePath)) {
    ir.protectedPaths.push(filePath);
  }
}

export function modelRefFrom(raw: string): ModelRef {
  const tier = detectTier(raw);
  const logicalTier = detectLogicalTier(raw);
  const model: ModelRef = { raw };
  if (tier) model.tier = tier;
  if (logicalTier) model.logicalTier = logicalTier;
  return model;
}

export function isRigswapManaged(content: string): boolean {
  return content.includes(MANAGED_START);
}

export async function collectInstructionFile(
  ir: ProjectIR,
  filePath: string,
  root: string,
  scope: "repo" | "global",
  relativePath: string,
  local: boolean,
): Promise<void> {
  const content = await readTextIfExists(filePath);
  if (content === undefined) {
    return;
  }
  const doc: InstructionDoc = {
    source: { path: filePath, scope },
    relativePath,
    content,
    bytes: Buffer.byteLength(content),
    local,
  };
  ir.instructions.push(doc);
  protect(ir, filePath);
}

export async function collectRuleFiles(
  ir: ProjectIR,
  rulesDir: string,
  scope: "repo" | "global",
  suffixes: string[],
  nameFromFile: (file: string) => string,
  mapFrontmatter?: (data: Record<string, unknown>) => { paths: string[]; usedGlobsKey: boolean },
): Promise<void> {
  for (const file of await listFilesBySuffix(rulesDir, suffixes)) {
    const raw = (await readTextIfExists(file)) ?? "";
    const parsed = parseFrontmatter(raw);
    const mapped = mapFrontmatter
      ? mapFrontmatter(parsed.data)
      : {
          paths: [],
          usedGlobsKey: false,
        };
    const rule: RuleDoc = {
      source: { path: file, scope },
      name: nameFromFile(file),
      body: parsed.body,
      paths: mapped.paths,
      usedGlobsKey: mapped.usedGlobsKey,
      ...(parsed.error ? { frontmatterError: parsed.error } : {}),
    };
    ir.rules.push(rule);
    protect(ir, file);
  }
}

export async function collectCommandFiles(
  ir: ProjectIR,
  commandsDir: string,
  scope: "repo" | "global",
  suffixes: string[],
  nameFromFile: (file: string) => string,
): Promise<void> {
  for (const file of await listFilesBySuffix(commandsDir, suffixes)) {
    const raw = (await readTextIfExists(file)) ?? "";
    const parsed = parseFrontmatter(raw);
    const command: CommandDoc = {
      source: { path: file, scope },
      name: nameFromFile(file),
      body: parsed.body,
      frontmatter: parsed.data,
    };
    const description = asString(parsed.data.description) ?? asString(parsed.data.name);
    const model = asString(parsed.data.model);
    if (description) command.description = description;
    if (model) command.model = model;
    if (parsed.error) command.frontmatterError = parsed.error;
    ir.commands.push(command);
    protect(ir, file);
  }
}

export async function collectSkillDirs(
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
    if (parsed.error) skill.frontmatterError = parsed.error;
    ir.skills.push(skill);
    protect(ir, skillFile);
    for (const asset of assets) {
      protect(ir, path.join(skillDir, asset));
    }
  }
}

export async function collectLegacyRuleFile(
  ir: ProjectIR,
  filePath: string,
  scope: "repo" | "global",
  name: string,
): Promise<void> {
  const content = await readTextIfExists(filePath);
  if (content === undefined) {
    return;
  }
  ir.rules.push({
    source: { path: filePath, scope },
    name,
    body: content,
    paths: [],
    usedGlobsKey: false,
  });
  protect(ir, filePath);
}

export function asStringRecord(value: unknown): Record<string, string> {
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

export function displayPath(root: string, filePath: string): string {
  const relative = relativePosix(root, filePath);
  return relative.startsWith("..") ? filePath : relative;
}

export function buildGenericInventory(ir: ProjectIR): ArtifactInventoryItem[] {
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
      summary: rule.paths.length > 0 ? `paths: ${rule.paths.join(", ")}` : "always-on rule",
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
    const bySource = new Map<string, typeof ir.mcpServers>();
    for (const server of ir.mcpServers) {
      const list = bySource.get(server.source.path) ?? [];
      list.push(server);
      bySource.set(server.source.path, list);
    }
    for (const [sourcePath, servers] of bySource) {
      items.push({
        path: displayPath(ir.root, sourcePath),
        kind: "mcp",
        scope: servers[0]?.source.scope ?? "repo",
        summary: `${servers.length} server(s): ${servers.map((server) => server.id).join(", ")}`,
      });
    }
  }
  if (ir.model) {
    items.push({
      path: ir.artifacts[0]?.path ?? ".",
      kind: "model",
      scope: "repo",
      summary: ir.model.logicalTier ? `${ir.model.raw} -> ${ir.model.logicalTier}` : ir.model.raw,
    });
  }
  return items;
}

export function sourceRef(filePath: string, scope: "repo" | "global"): SourceRef {
  return { path: filePath, scope };
}

export function agentFromProfile(
  name: string,
  filePath: string,
  scope: "repo" | "global",
  profile: Record<string, unknown>,
): AgentDoc {
  const model = asString(profile.model);
  const agent: AgentDoc = {
    source: { path: filePath, scope },
    name,
    body: `Codex profile \`${name}\`.`,
    frontmatter: profile,
    description: `Codex profile ${name}`,
  };
  if (model) agent.model = model;
  return agent;
}
