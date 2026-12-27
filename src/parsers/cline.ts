import path from "node:path";
import { isDirectory, listFilesRecursive, pathExists } from "../fsutil.js";
import { isManagedOutput } from "../managed.js";
import type { ProjectIR } from "../types.js";
import { ingestJsonMcpFile } from "./mcp-ingest.js";
import {
  buildGenericInventory,
  collectLegacyRuleFile,
  collectRuleFiles,
  emptyIr,
  isRigswapManaged,
  resolveHome,
  type ParseOptions,
} from "./shared.js";

export async function parseClineProject(options: ParseOptions): Promise<ProjectIR> {
  const { root, homeDir } = resolveHome(options);
  const ir = emptyIr(root, homeDir, options.scope);
  ir.sources = ["cline"];

  if (options.scope === "repo" || options.scope === "all") {
    const clinerulesPath = path.join(root, ".clinerules");
    if (await isDirectory(clinerulesPath)) {
      await collectRuleFiles(
        ir,
        clinerulesPath,
        "repo",
        [".md", ".txt"],
        (file) => path.basename(file).replace(/\.(md|txt)$/, ""),
      );
    } else {
      await collectLegacyRuleFile(ir, clinerulesPath, "repo", "clinerules");
    }
    await collectRuleFiles(
      ir,
      path.join(root, ".cline", "rules"),
      "repo",
      [".md", ".txt"],
      (file) => path.basename(file).replace(/\.(md|txt)$/, ""),
    );
    await collectRuleFiles(
      ir,
      path.join(root, ".roo", "rules"),
      "repo",
      [".md", ".txt"],
      (file) => path.basename(file).replace(/\.(md|txt)$/, ""),
    );
    await collectLegacyRuleFile(ir, path.join(root, ".roorules"), "repo", "roorules");
    await ingestJsonMcpFile(ir, path.join(root, ".roo", "mcp.json"), "repo");
    await ingestJsonMcpFile(ir, path.join(root, ".cline", "mcp.json"), "repo");
  }

  if (options.scope === "global" || options.scope === "all") {
    await collectRuleFiles(
      ir,
      path.join(homeDir, ".roo", "rules"),
      "global",
      [".md", ".txt"],
      (file) => path.basename(file).replace(/\.(md|txt)$/, ""),
    );
    await ingestJsonMcpFile(ir, path.join(homeDir, ".roo", "mcp.json"), "global");
  }

  ir.rules = ir.rules.filter((rule) => !isRigswapManaged(rule.body));
  await dropManagedProtectedPaths(ir);
  ir.artifacts = buildGenericInventory(ir);
  return ir;
}

async function dropManagedProtectedPaths(ir: ProjectIR): Promise<void> {
  const kept: string[] = [];
  for (const filePath of ir.protectedPaths ?? []) {
    if (await isDirectory(filePath)) {
      kept.push(filePath);
      continue;
    }
    if (await isManagedOutput(ir.root, filePath)) {
      continue;
    }
    kept.push(filePath);
  }
  ir.protectedPaths = kept;
}

export async function hasClineSource(root: string): Promise<boolean> {
  const candidates = [
    path.join(root, ".clinerules"),
    path.join(root, ".cline", "rules"),
    path.join(root, ".roo", "rules"),
    path.join(root, ".roo", "mcp.json"),
    path.join(root, ".roorules"),
    path.join(root, ".cline", "mcp.json"),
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
        if (!(await isManagedOutput(root, file))) {
          return true;
        }
      }
      continue;
    }
    if (!(await isManagedOutput(root, candidate))) {
      return true;
    }
  }
  return false;
}
