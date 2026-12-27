import path from "node:path";
import { asString, asStringArray } from "../frontmatter.js";
import { pathExists } from "../fsutil.js";
import type { ProjectIR } from "../types.js";
import { ingestJsonMcpFile } from "./mcp-ingest.js";
import {
  buildGenericInventory,
  collectCommandFiles,
  collectLegacyRuleFile,
  collectRuleFiles,
  emptyIr,
  resolveHome,
  type ParseOptions,
} from "./shared.js";

export async function parseWindsurfProject(options: ParseOptions): Promise<ProjectIR> {
  const { root, homeDir } = resolveHome(options);
  const ir = emptyIr(root, homeDir, options.scope);
  ir.sources = ["windsurf"];

  if (options.scope === "repo" || options.scope === "all") {
    await collectRuleFiles(
      ir,
      path.join(root, ".windsurf", "rules"),
      "repo",
      [".md"],
      (file) => path.basename(file, ".md"),
      mapWindsurfFrontmatter,
    );
    await collectLegacyRuleFile(ir, path.join(root, ".windsurfrules"), "repo", "windsurfrules");
    await collectCommandFiles(
      ir,
      path.join(root, ".windsurf", "workflows"),
      "repo",
      [".md"],
      (file) =>
        path
          .relative(path.join(root, ".windsurf", "workflows"), file)
          .replace(/\.md$/, "")
          .split(path.sep)
          .join("/"),
    );
    await ingestWindsurfMcp(ir, root, "repo");
  }
  if (options.scope === "global" || options.scope === "all") {
    await ingestJsonMcpFile(ir, path.join(homeDir, ".codeium", "windsurf", "mcp_config.json"), "global");
    await ingestJsonMcpFile(ir, path.join(homeDir, ".windsurf", "mcp_config.json"), "global");
  }

  ir.artifacts = buildGenericInventory(ir);
  return ir;
}

async function ingestWindsurfMcp(
  ir: ProjectIR,
  root: string,
  scope: "repo" | "global",
): Promise<void> {
  const candidates = [
    path.join(root, ".windsurf", "mcp_config.json"),
    path.join(root, ".windsurf", "mcp.json"),
    path.join(root, "mcp_config.json"),
  ];
  for (const file of candidates) {
    if (await pathExists(file)) {
      await ingestJsonMcpFile(ir, file, scope);
    }
  }
}

function mapWindsurfFrontmatter(data: Record<string, unknown>): { paths: string[]; usedGlobsKey: boolean } {
  const globs = asStringArray(data.globs ?? data.paths);
  const trigger = asString(data.trigger);
  if (trigger === "always_on" || (globs.length === 0 && trigger !== "glob")) {
    return { paths: globs, usedGlobsKey: data.globs !== undefined };
  }
  return { paths: globs, usedGlobsKey: data.globs !== undefined && data.paths === undefined };
}
