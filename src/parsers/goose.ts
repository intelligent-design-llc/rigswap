import path from "node:path";
import { parse as parseYaml } from "yaml";
import { asString } from "../frontmatter.js";
import { pathExists, readTextIfExists } from "../fsutil.js";
import type { ProjectIR } from "../types.js";
import { ingestMcpServers } from "./mcp-ingest.js";
import {
  buildGenericInventory,
  collectInstructionFile,
  emptyIr,
  isRigswapManaged,
  modelRefFrom,
  protect,
  pushParseFinding,
  resolveHome,
  type ParseOptions,
} from "./shared.js";

export async function parseGooseProject(options: ParseOptions): Promise<ProjectIR> {
  const { root, homeDir } = resolveHome(options);
  const ir = emptyIr(root, homeDir, options.scope);
  ir.sources = ["goose"];

  if (options.scope === "repo" || options.scope === "all") {
    await collectGooseHints(ir, path.join(root, ".goosehints"), root, "repo");
    await ingestGooseConfig(ir, path.join(root, ".goose", "config.yaml"), "repo");
  }
  if (options.scope === "global" || options.scope === "all") {
    await collectGooseHints(ir, path.join(homeDir, ".config", "goose", ".goosehints"), root, "global");
    await ingestGooseConfig(ir, path.join(homeDir, ".config", "goose", "config.yaml"), "global");
  }

  ir.artifacts = buildGenericInventory(ir);
  return ir;
}

async function collectGooseHints(
  ir: ProjectIR,
  filePath: string,
  root: string,
  scope: "repo" | "global",
): Promise<void> {
  const content = await readTextIfExists(filePath);
  if (content === undefined || isRigswapManaged(content)) {
    return;
  }
  await collectInstructionFile(ir, filePath, root, scope, ".goosehints", false);
}

async function ingestGooseConfig(
  ir: ProjectIR,
  filePath: string,
  scope: "repo" | "global",
): Promise<void> {
  const text = await readTextIfExists(filePath);
  if (text === undefined || isRigswapManaged(text)) {
    return;
  }
  protect(ir, filePath);
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushParseFinding(ir, {
      id: "invalid-yaml",
      severity: "error",
      path: filePath,
      message: `Goose config is not valid YAML: ${message}`,
    });
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return;
  }
  const root = parsed as Record<string, unknown>;
  const model = asString(root.GOOSE_MODEL) ?? asString(root.model);
  if (model && !ir.model) {
    ir.model = modelRefFrom(model);
  }
  ingestMcpServers(ir, root, { path: filePath, scope }, ["mcpServers", "extensions", "mcp_servers"]);
}

export async function hasGooseSource(root: string): Promise<boolean> {
  const hints = path.join(root, ".goosehints");
  if (await pathExists(hints)) {
    const text = await readTextIfExists(hints);
    if (text === undefined || !isRigswapManaged(text)) {
      return true;
    }
  }
  const config = path.join(root, ".goose", "config.yaml");
  if (await pathExists(config)) {
    const text = await readTextIfExists(config);
    if (text === undefined || !isRigswapManaged(text)) {
      return true;
    }
  }
  return false;
}
