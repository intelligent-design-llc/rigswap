import path from "node:path";
import { asStringArray, parseFrontmatter } from "../frontmatter.js";
import { listFilesBySuffix, pathExists, readTextIfExists } from "../fsutil.js";
import type { ProjectIR } from "../types.js";
import { ingestJsonMcpFile } from "./mcp-ingest.js";
import {
  buildGenericInventory,
  collectCommandFiles,
  collectInstructionFile,
  emptyIr,
  protect,
  resolveHome,
  type ParseOptions,
} from "./shared.js";

export async function parseCopilotProject(options: ParseOptions): Promise<ProjectIR> {
  const { root, homeDir } = resolveHome(options);
  const ir = emptyIr(root, homeDir, options.scope);
  ir.sources = ["copilot"];

  if (options.scope === "repo" || options.scope === "all") {
    await collectInstructionFile(
      ir,
      path.join(root, ".github", "copilot-instructions.md"),
      root,
      "repo",
      "copilot-instructions.md",
      false,
    );
    await collectCopilotInstructions(ir, path.join(root, ".github", "instructions"));
    await collectCommandFiles(
      ir,
      path.join(root, ".github", "prompts"),
      "repo",
      [".prompt.md", ".md"],
      (file) => path.basename(file).replace(/\.prompt\.md$/, "").replace(/\.md$/, ""),
    );
    await ingestJsonMcpFile(ir, path.join(root, ".vscode", "mcp.json"), "repo", ["servers", "mcpServers"]);
    await flagVscodeInputs(ir, path.join(root, ".vscode", "mcp.json"));
  }

  void homeDir;
  ir.artifacts = buildGenericInventory(ir);
  return ir;
}

async function collectCopilotInstructions(ir: ProjectIR, dir: string): Promise<void> {
  for (const file of await listFilesBySuffix(dir, [".instructions.md", ".md"])) {
    const raw = (await readTextIfExists(file)) ?? "";
    const parsed = parseFrontmatter(raw);
    const applyTo = asStringArray(parsed.data.applyTo ?? parsed.data.globs ?? parsed.data.paths);
    ir.rules.push({
      source: { path: file, scope: "repo" },
      name: path.basename(file).replace(/\.instructions\.md$/, "").replace(/\.md$/, ""),
      body: parsed.body,
      paths: applyTo,
      usedGlobsKey: parsed.data.applyTo !== undefined || parsed.data.globs !== undefined,
      ...(parsed.error ? { frontmatterError: parsed.error } : {}),
    });
    protect(ir, file);
  }
}

async function flagVscodeInputs(ir: ProjectIR, filePath: string): Promise<void> {
  if (!(await pathExists(filePath))) {
    return;
  }
  const text = (await readTextIfExists(filePath)) ?? "";
  if (text.includes("${input:")) {
    ir.unconverted.push({
      id: "vscode-mcp-input",
      path: filePath,
      message: "VS Code MCP config uses `${input:...}` placeholders that other harnesses cannot prompt for.",
      hint: "Replace `${input:...}` with `${env:VAR}` before migrating, or export the value after migration.",
    });
  }
}
