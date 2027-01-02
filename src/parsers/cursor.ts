import path from "node:path";
import { asBoolean, asStringArray } from "../frontmatter.js";
import { pathExists, readJsonIfExists } from "../fsutil.js";
import type { ProjectIR } from "../types.js";
import { ingestJsonMcpFile } from "./mcp-ingest.js";
import {
  buildGenericInventory,
  collectCommandFiles,
  collectLegacyRuleFile,
  collectRuleFiles,
  collectSkillDirs,
  emptyIr,
  protect,
  pushParseFinding,
  resolveHome,
  type ParseOptions,
} from "./shared.js";

export async function parseCursorProject(options: ParseOptions): Promise<ProjectIR> {
  const { root, homeDir } = resolveHome(options);
  const ir = emptyIr(root, homeDir, options.scope);
  ir.sources = ["cursor"];

  if (options.scope === "repo" || options.scope === "all") {
    await collectRuleFiles(
      ir,
      path.join(root, ".cursor", "rules"),
      "repo",
      [".mdc", ".md"],
      (file) => path.basename(file).replace(/\.(mdc|md)$/, ""),
      mapCursorFrontmatter,
    );
    await collectLegacyRuleFile(ir, path.join(root, ".cursorrules"), "repo", "cursorrules");
    await ingestJsonMcpFile(ir, path.join(root, ".cursor", "mcp.json"), "repo");
    await collectCursorCliPermissions(ir, path.join(root, ".cursor", "cli.json"));
    await collectCommandFiles(
      ir,
      path.join(root, ".cursor", "commands"),
      "repo",
      [".md"],
      (file) => path.relative(path.join(root, ".cursor", "commands"), file).replace(/\.md$/, "").split(path.sep).join("/"),
    );
    await collectSkillDirs(ir, path.join(root, ".cursor", "skills"), "repo");
  }
  if (options.scope === "global" || options.scope === "all") {
    await ingestJsonMcpFile(ir, path.join(homeDir, ".cursor", "mcp.json"), "global");
    await collectRuleFiles(
      ir,
      path.join(homeDir, ".cursor", "rules"),
      "global",
      [".mdc", ".md"],
      (file) => path.basename(file).replace(/\.(mdc|md)$/, ""),
      mapCursorFrontmatter,
    );
  }

  ir.artifacts = buildGenericInventory(ir);
  return ir;
}

async function collectCursorCliPermissions(ir: ProjectIR, filePath: string): Promise<void> {
  if (!(await pathExists(filePath))) {
    return;
  }
  protect(ir, filePath);
  let parsed: unknown;
  try {
    parsed = await readJsonIfExists(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushParseFinding(ir, {
      id: "invalid-json",
      severity: "error",
      path: filePath,
      message: `Cursor CLI config is not valid JSON: ${message}`,
    });
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  const permissions = (parsed as { permissions?: { allow?: unknown; deny?: unknown } }).permissions;
  const allow = Array.isArray(permissions?.allow) ? permissions.allow.filter((item): item is string => typeof item === "string") : [];
  const deny = Array.isArray(permissions?.deny) ? permissions.deny.filter((item): item is string => typeof item === "string") : [];
  ir.permissions.allow.push(...allow);
  ir.permissions.deny.push(...deny);
  ir.unconverted.push({
    id: "cursor-cli-permissions",
    path: filePath,
    message: `Cursor CLI permissions were imported from ${filePath}.`,
    hint: "Targets that support permission rules receive them; others keep the rules as AGENTS.md guidance.",
  });
}

function mapCursorFrontmatter(data: Record<string, unknown>): { paths: string[]; usedGlobsKey: boolean } {
  const globs = asStringArray(data.globs ?? data.paths);
  const alwaysApply = asBoolean(data.alwaysApply);
  if (alwaysApply === true && globs.length === 0) {
    return { paths: [], usedGlobsKey: data.globs !== undefined };
  }
  return {
    paths: globs,
    usedGlobsKey: data.globs !== undefined && data.paths === undefined,
  };
}
