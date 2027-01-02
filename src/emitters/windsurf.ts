import path from "node:path";
import { stringifyFrontmatter } from "../frontmatter.js";
import {
  isRemoteTransport,
  mapMcpArgs,
  mapMcpEnv,
  mapMcpHeaders,
  mapMcpUrl,
} from "../mcp.js";
import { assertSafeEmittedName } from "../pathsafety.js";
import type { PlanItem, PlannedFile, ProjectIR } from "../types.js";
import { WINDSURF_RULE_CHAR_LIMIT } from "../version.js";

export interface WindsurfEmission {
  files: PlannedFile[];
  items: PlanItem[];
}

export function emitWindsurf(ir: ProjectIR): WindsurfEmission {
  const files: PlannedFile[] = [];
  const items: PlanItem[] = [];

  const rootInstructions = ir.instructions.filter(
    (doc) => doc.source.scope === "repo" && !doc.relativePath.includes("/") && !doc.local,
  );
  if (rootInstructions.length > 0) {
    const body = rootInstructions.map((doc) => doc.content.trimEnd()).join("\n\n");
    const sourceLabel = rootInstructions[0]?.relativePath ?? "project instructions";
    files.push(
      planned(
        ir,
        ".windsurf/rules/project.md",
        stringifyFrontmatter(
          {
            description: `Project instructions migrated from ${sourceLabel}`,
            trigger: "always_on",
          },
          body,
        ),
        body.length > WINDSURF_RULE_CHAR_LIMIT ? "partial" : "exact",
        sourceLabel,
        "Windsurf always-on rule",
      ),
    );
    items.push({
      source: sourceLabel,
      destination: ".windsurf/rules/project.md",
      fidelity: body.length > WINDSURF_RULE_CHAR_LIMIT ? "partial" : "exact",
      notes:
        body.length > WINDSURF_RULE_CHAR_LIMIT
          ? `Rule exceeds Windsurf's ${WINDSURF_RULE_CHAR_LIMIT} character limit and needs splitting.`
          : `Root ${sourceLabel} becomes an always-on Windsurf rule.`,
    });
  }

  for (const rule of ir.rules) {
    const globs = rule.paths.join(", ");
    const frontmatter: Record<string, unknown> = {
      description: rule.name,
      trigger: globs ? "glob" : "always_on",
    };
    if (globs) {
      frontmatter.globs = globs;
    }
    const oversized = rule.body.length > WINDSURF_RULE_CHAR_LIMIT;
    const ruleFile = `${assertSafeEmittedName(rule.name, "rule name")}.md`;
    files.push(
      planned(
        ir,
        `.windsurf/rules/${ruleFile}`,
        stringifyFrontmatter(frontmatter, rule.body),
        oversized || rule.frontmatterError ? "partial" : "exact",
        rule.source.path,
        "Windsurf workspace rule",
      ),
    );
    items.push({
      source: path.relative(ir.root, rule.source.path) || rule.source.path,
      destination: `.windsurf/rules/${ruleFile}`,
      fidelity: oversized || rule.frontmatterError ? "partial" : "exact",
      notes: oversized
        ? `Rule exceeds Windsurf's ${WINDSURF_RULE_CHAR_LIMIT} character limit.`
        : globs
          ? `Claude paths mapped to Windsurf globs: ${globs}`
          : "Rule is always on.",
    });
  }

  for (const command of ir.commands) {
    const commandFile = `${assertSafeEmittedName(command.name, "command name")}.md`;
    files.push(
      planned(
        ir,
        `.windsurf/workflows/${commandFile}`,
        command.body.endsWith("\n") ? command.body : `${command.body}\n`,
        "partial",
        command.source.path,
        "Windsurf workflow",
      ),
    );
    items.push({
      source: path.relative(ir.root, command.source.path) || command.source.path,
      destination: `.windsurf/workflows/${commandFile}`,
      fidelity: "partial",
      notes: "Claude slash commands map to Windsurf workflows.",
    });
  }

  if (ir.mcpServers.length > 0) {
    const mcpServers: Record<string, unknown> = {};
    for (const server of ir.mcpServers) {
      if (!isRemoteTransport(server.transport) && (server.transport === "stdio" || server.command)) {
        const env = mapMcpEnv(server, "windsurf");
        mcpServers[server.id] = {
          command: server.command ?? "",
          args: mapMcpArgs(server, "windsurf"),
          ...(Object.keys(env).length > 0 ? { env } : {}),
        };
      } else {
        const headers = mapMcpHeaders(server, "windsurf");
        mcpServers[server.id] = {
          serverUrl: mapMcpUrl(server, "windsurf"),
          url: mapMcpUrl(server, "windsurf"),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        };
      }
    }
    files.push(
      planned(
        ir,
        ".windsurf/mcp_config.json",
        `${JSON.stringify({ mcpServers }, null, 2)}\n`,
        "partial",
        ".mcp.json",
        "Windsurf MCP servers",
      ),
    );
    items.push({
      source: ".mcp.json",
      destination: ".windsurf/mcp_config.json",
      fidelity: "partial",
      notes: "Windsurf MCP config uses ${env:VAR} placeholders. Copy into the user MCP file if the install only reads the global config.",
    });
  }

  if (ir.hooks.length > 0) {
    items.push({
      source: ".claude/settings.json hooks",
      destination: "manual Windsurf review",
      fidelity: "manual",
      notes: "Windsurf does not execute Claude Code hooks.",
    });
  }

  return { files, items };
}

function planned(
  ir: ProjectIR,
  relativePath: string,
  content: string,
  fidelity: PlannedFile["fidelity"],
  source: string,
  reason: string,
): PlannedFile {
  return {
    path: relativePath,
    absolutePath: path.join(ir.root, relativePath),
    content,
    encoding: "utf8",
    fidelity,
    source,
    target: "windsurf",
    reason,
  };
}
