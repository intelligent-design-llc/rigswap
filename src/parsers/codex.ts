import path from "node:path";
import { asString } from "../frontmatter.js";
import { pathExists, readTextIfExists } from "../fsutil.js";
import type { ProjectIR } from "../types.js";
import { parseCodexPrefixRules } from "../codex-rules.js";
import { ingestMcpServers, readTomlIfExists } from "./mcp-ingest.js";
import { listFilesBySuffix } from "../fsutil.js";
import {
  agentFromProfile,
  buildGenericInventory,
  collectInstructionFile,
  collectSkillDirs,
  emptyIr,
  isRigswapManaged,
  modelRefFrom,
  protect,
  pushParseFinding,
  resolveHome,
  type ParseOptions,
} from "./shared.js";

export async function parseCodexProject(
  options: ParseOptions & { otherSourcesPresent?: boolean },
): Promise<ProjectIR> {
  const { root, homeDir } = resolveHome(options);
  const ir = emptyIr(root, homeDir, options.scope);
  ir.sources = ["codex"];

  if (options.scope === "repo" || options.scope === "all") {
    await parseCodexConfig(ir, path.join(root, ".codex", "config.toml"), "repo");
    await collectCodexAgents(ir, path.join(root, ".codex"), "repo");
    await collectCodexRules(ir, path.join(root, ".codex", "rules"), "repo");
    await collectSkillDirs(ir, path.join(root, ".codex", "skills"), "repo");
    await collectSkillDirs(ir, path.join(root, ".agents", "skills"), "repo");
    await collectCodexInstructions(ir, root, Boolean(options.otherSourcesPresent));
  }
  if (options.scope === "global" || options.scope === "all") {
    await parseCodexConfig(ir, path.join(homeDir, ".codex", "config.toml"), "global");
    await collectSkillDirs(ir, path.join(homeDir, ".codex", "skills"), "global");
    const globalAgents = path.join(homeDir, ".codex", "AGENTS.md");
    if (await pathExists(globalAgents)) {
      await collectInstructionFile(ir, globalAgents, homeDir, "global", "AGENTS.md", false);
    }
  }

  ir.artifacts = buildGenericInventory(ir);
  return ir;
}

async function collectCodexInstructions(
  ir: ProjectIR,
  root: string,
  otherSourcesPresent: boolean,
): Promise<void> {
  const agentsMd = path.join(root, "AGENTS.md");
  const overrideMd = path.join(root, "AGENTS.override.md");
  const agents = await readTextIfExists(agentsMd);
  if (agents !== undefined) {
    const generated = isRigswapManaged(agents);
    if (generated && otherSourcesPresent) {
      // Leave generated AGENTS.md as a migration target, not a Codex source.
    } else if (!generated) {
      await collectInstructionFile(ir, agentsMd, root, "repo", "AGENTS.md", false);
    }
  }
  if (await pathExists(overrideMd)) {
    await collectInstructionFile(ir, overrideMd, root, "repo", "AGENTS.override.md", true);
  }
}

async function parseCodexConfig(
  ir: ProjectIR,
  filePath: string,
  scope: "repo" | "global",
): Promise<void> {
  if (!(await pathExists(filePath))) {
    return;
  }
  protect(ir, filePath);
  let parsed: unknown;
  try {
    parsed = await readTomlIfExists(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushParseFinding(ir, {
      id: "invalid-toml",
      severity: "error",
      path: filePath,
      message: `Codex config is not valid TOML: ${message}`,
    });
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  const config = parsed as Record<string, unknown>;
  ingestMcpServers(ir, config, { path: filePath, scope }, ["mcp_servers", "mcpServers"]);

  const model = asString(config.model);
  if (model && !ir.model) {
    ir.model = modelRefFrom(model);
  }
  const provider = asString(config.model_provider);
  if (provider) {
    ir.unconverted.push({
      id: "codex-model-provider",
      path: filePath,
      message: `Codex model_provider \`${provider}\` is recorded for LiteLLM remapping.`,
      hint: "rigswap rewrites commercial providers onto LiteLLM aliases in generated configs.",
    });
  }
  const approval = asString(config.approval_policy);
  if (approval) {
    ir.unconverted.push({
      id: "codex-approval-policy",
      path: filePath,
      message: `Codex approval_policy \`${approval}\` has no 1:1 OpenCode equivalent.`,
      hint: "Review OpenCode permission defaults after migration.",
    });
  }
  const sandbox = asString(config.sandbox_mode);
  if (sandbox) {
    ir.unconverted.push({
      id: "codex-sandbox-mode",
      path: filePath,
      message: `Codex sandbox_mode \`${sandbox}\` is not copied into OpenCode config.`,
      hint: "Reapply sandbox or permission limits in the target harness.",
    });
  }
  if (config.profiles && typeof config.profiles === "object" && !Array.isArray(config.profiles)) {
    for (const [name, value] of Object.entries(config.profiles as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        continue;
      }
      ir.agents.push(agentFromProfile(name, filePath, scope, value as Record<string, unknown>));
    }
  }
}

async function collectCodexAgents(ir: ProjectIR, codexDir: string, scope: "repo" | "global"): Promise<void> {
  const agentsDir = path.join(codexDir, "agents");
  for (const file of await listFilesBySuffix(agentsDir, [".toml"])) {
    if (ir.agents.some((agent) => agent.source.path === file)) {
      continue;
    }
    protect(ir, file);
    let parsed: unknown;
    try {
      parsed = await readTomlIfExists(file);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushParseFinding(ir, {
        id: "invalid-toml",
        severity: "error",
        path: file,
        message: `Codex agent is not valid TOML: ${message}`,
      });
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const raw = parsed as Record<string, unknown>;
    const name = asString(raw.name) ?? path.basename(file, ".toml");
    const description = asString(raw.description);
    ir.agents.push({
      source: { path: file, scope },
      name,
      body: asString(raw.developer_instructions) ?? asString(raw.instructions) ?? "",
      frontmatter: raw,
      ...(description ? { description } : {}),
    });
  }
}

async function collectCodexRules(ir: ProjectIR, rulesDir: string, _scope: "repo" | "global"): Promise<void> {
  for (const file of await listFilesBySuffix(rulesDir, [".rules"])) {
    protect(ir, file);
    const text = (await readTextIfExists(file)) ?? "";
    for (const rule of parseCodexPrefixRules(text)) {
      for (const rendered of expandCodexPattern(rule.pattern)) {
        if (!rendered) {
          continue;
        }
        if (rule.decision === "forbidden") {
          ir.permissions.deny.push(`Bash(${rendered})`);
        } else if (rule.decision === "prompt") {
          ir.permissions.ask.push(`Bash(${rendered})`);
        } else {
          ir.permissions.allow.push(`Bash(${rendered})`);
        }
      }
    }
    ir.unconverted.push({
      id: "codex-exec-rules",
      path: file,
      message: `Codex execpolicy rules in ${path.basename(file)} were imported as permission guidance.`,
      hint: "Review generated target permissions; Codex prefix rules are not identical to every harness.",
    });
  }
}

function expandCodexPattern(pattern: Array<string | string[]>): string[] {
  if (pattern.length === 0) {
    return [];
  }
  let prefixes: string[][] = [[]];
  for (const token of pattern) {
    const options = Array.isArray(token) ? token.filter(Boolean) : [token];
    if (options.length === 0) {
      return [];
    }
    prefixes = prefixes.flatMap((prefix) => options.map((option) => [...prefix, option]));
  }
  return prefixes.map((tokens) => `${tokens.join(" ")}:*`);
}
