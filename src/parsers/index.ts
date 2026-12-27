import path from "node:path";
import { resolveHomeDir } from "../home.js";
import type { FromSelection, ProjectIR, Scope, SourceId } from "../types.js";
import { parseClaudeProject } from "./claude.js";
import { parseClineProject } from "./cline.js";
import { parseCodexProject } from "./codex.js";
import { parseContinueProject } from "./continue.js";
import { parseCopilotProject } from "./copilot.js";
import { parseCursorProject } from "./cursor.js";
import { parseGooseProject } from "./goose.js";
import { detectSources } from "./detect.js";
import { collectSourcePaths, mergeProjectIrs } from "./merge.js";
import { SOURCE_ORDER, type ParseOptions } from "./shared.js";
import { parseWindsurfProject } from "./windsurf.js";

export async function parseProject(
  options: ParseOptions & { from?: FromSelection },
): Promise<{ ir: ProjectIR; sources: SourceId[] }> {
  const root = path.resolve(options.root);
  const homeDir = resolveHomeDir(options.homeDir);
  const from = options.from ?? { requested: "auto", sources: "auto" as const };
  const detected =
    from.sources === "auto" ? await detectSources(root, options.scope, homeDir) : from.sources;
  const sources = detected.length > 0 ? detected : (["claude"] as SourceId[]);

  if (sources.length === 1 && sources[0] === "claude") {
    const ir = await parseClaudeProject({ root, scope: options.scope, homeDir });
    ir.sources = ["claude"];
    ir.protectedPaths = collectSourcePaths(ir);
    return { ir, sources };
  }

  const parts: Array<{ source: SourceId; ir: ProjectIR }> = [];
  const otherSourcesPresent = sources.some((source) => source !== "codex");
  for (const source of SOURCE_ORDER) {
    if (!sources.includes(source)) {
      continue;
    }
    parts.push({
      source,
      ir: await parseOne(source, { root, scope: options.scope, homeDir }, otherSourcesPresent),
    });
  }
  const ir = mergeProjectIrs(parts);
  ir.protectedPaths = collectSourcePaths(ir);
  return { ir, sources };
}

async function parseOne(
  source: SourceId,
  options: ParseOptions,
  otherSourcesPresent: boolean,
): Promise<ProjectIR> {
  switch (source) {
    case "claude":
      return parseClaudeProject(options);
    case "codex":
      return parseCodexProject({ ...options, otherSourcesPresent });
    case "cursor":
      return parseCursorProject(options);
    case "windsurf":
      return parseWindsurfProject(options);
    case "copilot":
      return parseCopilotProject(options);
    case "cline":
      return parseClineProject(options);
    case "continue":
      return parseContinueProject(options);
    case "goose":
      return parseGooseProject(options);
    default: {
      const exhaustive: never = source;
      return exhaustive;
    }
  }
}

export { parseClaudeProject } from "./claude.js";
export { parseCodexProject } from "./codex.js";
export { parseCursorProject } from "./cursor.js";
export { parseWindsurfProject } from "./windsurf.js";
export { parseCopilotProject } from "./copilot.js";
export { parseClineProject } from "./cline.js";
export { parseContinueProject } from "./continue.js";
export { parseGooseProject } from "./goose.js";
export { detectSources } from "./detect.js";
export type { ParseOptions };
