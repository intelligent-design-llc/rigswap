import path from "node:path";
import { asString } from "../frontmatter.js";
import { pathExists, readTextIfExists } from "../fsutil.js";
import type { ProjectIR } from "../types.js";
import { ingestMcpServers, readTomlIfExists } from "./mcp-ingest.js";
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
