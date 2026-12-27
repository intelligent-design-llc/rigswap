import path from "node:path";
import { parse as parseYaml } from "yaml";
import { asString, asStringArray } from "../frontmatter.js";
import { isDirectory, listFilesRecursive, pathExists, readTextIfExists } from "../fsutil.js";
import type { McpServer, ProjectIR } from "../types.js";
import { ingestMcpServers } from "./mcp-ingest.js";
import {
  asStringRecord,
  buildGenericInventory,
  collectRuleFiles,
  emptyIr,
  isRigswapManaged,
  protect,
  pushParseFinding,
  resolveHome,
  type ParseOptions,
} from "./shared.js";

export async function parseContinueProject(options: ParseOptions): Promise<ProjectIR> {
  const { root, homeDir } = resolveHome(options);
  const ir = emptyIr(root, homeDir, options.scope);
  ir.sources = ["continue"];

  if (options.scope === "repo" || options.scope === "all") {
    await collectRuleFiles(
      ir,
      path.join(root, ".continue", "rules"),
      "repo",
      [".md"],
      (file) => path.basename(file, ".md"),
      (data) => ({
        paths: asStringArray(data.globs ?? data.paths),
        usedGlobsKey: data.globs !== undefined,
      }),
    );
    await ingestContinueConfig(ir, path.join(root, ".continue", "config.yaml"), "repo");
    await ingestContinueConfig(ir, path.join(root, ".continue", "config.yml"), "repo");
  }

  if (options.scope === "global" || options.scope === "all") {
    await ingestContinueConfig(ir, path.join(homeDir, ".continue", "config.yaml"), "global");
  }

  ir.rules = ir.rules.filter((rule) => !isRigswapManaged(rule.body));
  ir.artifacts = buildGenericInventory(ir);
  return ir;
}

async function ingestContinueConfig(
  ir: ProjectIR,
  filePath: string,
  scope: "repo" | "global",
): Promise<void> {
  const text = await readTextIfExists(filePath);
  if (text === undefined) {
    return;
  }
  if (isRigswapManaged(text)) {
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
      message: `Continue config is not valid YAML: ${message}`,
    });
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return;
  }
  const root = parsed as Record<string, unknown>;
  if (Array.isArray(root.mcpServers)) {
    for (const entry of root.mcpServers) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const raw = entry as Record<string, unknown>;
      const id = asString(raw.name) ?? asString(raw.id);
      if (!id) {
        continue;
      }
      ir.mcpServers.push(continueServer(id, raw, { path: filePath, scope }));
    }
  } else {
    ingestMcpServers(ir, root, { path: filePath, scope }, ["mcpServers", "mcp_servers"]);
  }
  if (Array.isArray(root.rules)) {
    for (const rule of root.rules) {
      if (typeof rule === "string") {
        ir.rules.push({
          source: { path: filePath, scope },
          name: `continue-rule-${ir.rules.length + 1}`,
          body: rule,
          paths: [],
          usedGlobsKey: false,
        });
      }
    }
  }
}

function continueServer(
  id: string,
  raw: Record<string, unknown>,
  source: { path: string; scope: "repo" | "global" },
): McpServer {
  const command = asString(raw.command);
  const url = asString(raw.url);
  const server: McpServer = {
    id,
    source,
    transport: url ? "http" : command ? "stdio" : "unknown",
    args: asStringArray(raw.args),
    env: asStringRecord(raw.env),
    headers: asStringRecord(raw.headers),
    raw,
  };
  if (command) server.command = command;
  if (url) server.url = url;
  return server;
}

export async function hasContinueSource(root: string): Promise<boolean> {
  const candidates = [
    path.join(root, ".continue", "rules"),
    path.join(root, ".continue", "config.yaml"),
    path.join(root, ".continue", "config.yml"),
  ];
  for (const candidate of candidates) {
    if (!(await pathExists(candidate))) {
      continue;
    }
    if (await isDirectory(candidate)) {
      const files = await listFilesRecursive(candidate);
      if (files.length === 0) {
        return true;
      }
      for (const file of files) {
        const text = await readTextIfExists(file);
        if (text === undefined || !isRigswapManaged(text)) {
          return true;
        }
      }
      continue;
    }
    const text = await readTextIfExists(candidate);
    if (text === undefined || !isRigswapManaged(text)) {
      return true;
    }
  }
  return false;
}
