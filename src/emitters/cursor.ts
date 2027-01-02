import path from "node:path";
import { stringifyFrontmatter } from "../frontmatter.js";
import {
  isRemoteTransport,
  mapMcpArgs,
  mapMcpEnv,
  mapMcpHeaders,
  mapMcpUrl,
  mapOauthPlaceholders,
} from "../mcp.js";
import { assertSafeEmittedName } from "../pathsafety.js";
import type { PlanItem, PlannedFile, ProjectIR } from "../types.js";

export interface CursorEmission {
  files: PlannedFile[];
  items: PlanItem[];
}

export function emitCursor(ir: ProjectIR): CursorEmission {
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
        ".cursor/rules/project.mdc",
        stringifyFrontmatter(
          {
            description: `Project instructions migrated from ${sourceLabel}`,
            alwaysApply: true,
          },
          body,
        ),
        "exact",
        sourceLabel,
        "Cursor always-on project rule",
      ),
    );
    items.push({
      source: sourceLabel,
      destination: ".cursor/rules/project.mdc",
      fidelity: "exact",
      notes: `Root ${sourceLabel} becomes an always-applied Cursor project rule.`,
    });
  }

  for (const rule of ir.rules) {
    const globs = rule.paths.join(", ");
    const frontmatter: Record<string, unknown> = {
      description: rule.name,
      alwaysApply: rule.paths.length === 0,
    };
    if (globs) {
      frontmatter.globs = globs;
      frontmatter.alwaysApply = false;
    }
    const ruleFile = `${assertSafeEmittedName(rule.name, "rule name")}.mdc`;
    files.push(
      planned(
        ir,
        `.cursor/rules/${ruleFile}`,
        stringifyFrontmatter(frontmatter, rule.body),
        rule.frontmatterError ? "partial" : "exact",
        rule.source.path,
        "Cursor path-scoped rule",
      ),
    );
    items.push({
      source: path.relative(ir.root, rule.source.path) || rule.source.path,
      destination: `.cursor/rules/${ruleFile}`,
      fidelity: rule.frontmatterError ? "partial" : "exact",
      notes: globs ? `Claude paths mapped to Cursor globs: ${globs}` : "Rule applies to every Cursor session.",
    });
  }

  for (const command of ir.commands) {
    const commandFile = `${assertSafeEmittedName(command.name, "command name")}.md`;
    files.push(
      planned(
        ir,
        `.cursor/commands/${commandFile}`,
        stringifyFrontmatter(
          command.description ? { description: command.description } : {},
          command.body,
        ),
        command.body.includes("$ARGUMENTS") ? "partial" : "exact",
        command.source.path,
        "Cursor slash command",
      ),
    );
    items.push({
      source: path.relative(ir.root, command.source.path) || command.source.path,
      destination: `.cursor/commands/${commandFile}`,
      fidelity: command.body.includes("$ARGUMENTS") ? "partial" : "exact",
      notes: command.body.includes("$ARGUMENTS")
        ? "Cursor commands do not expand $ARGUMENTS; review the prompt after migration."
        : "Claude slash command copied to .cursor/commands.",
    });
  }

  if (ir.permissions.deny.length + ir.permissions.allow.length > 0) {
    files.push(
      planned(
        ir,
        ".cursor/cli.json",
        `${JSON.stringify({ permissions: { allow: ir.permissions.allow, deny: ir.permissions.deny } }, null, 2)}\n`,
        "partial",
        "permission sources",
        "Cursor CLI permissions",
      ),
    );
    items.push({
      source: "permission sources",
      destination: ".cursor/cli.json",
      fidelity: "partial",
      notes: "Claude permission rules mapped to Cursor CLI permission tokens where the syntax overlaps.",
    });
  }

  if (ir.mcpServers.length > 0) {
    const mcpServers: Record<string, unknown> = {};
    for (const server of ir.mcpServers) {
      if (!isRemoteTransport(server.transport) && (server.transport === "stdio" || server.command)) {
        const env = mapMcpEnv(server, "cursor");
        mcpServers[server.id] = {
          command: server.command ?? "",
          args: mapMcpArgs(server, "cursor"),
          ...(Object.keys(env).length > 0 ? { env } : {}),
        };
      } else {
        const headers = mapMcpHeaders(server, "cursor");
        const oauth = mapOauthPlaceholders(server, "cursor");
        mcpServers[server.id] = {
          url: mapMcpUrl(server, "cursor"),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(oauth ? { auth: oauth } : {}),
        };
      }
    }
    files.push(
      planned(
        ir,
        ".cursor/mcp.json",
        `${JSON.stringify({ mcpServers }, null, 2)}\n`,
        "partial",
        ".mcp.json",
        "Cursor project MCP servers",
      ),
    );
    items.push({
      source: ".mcp.json",
      destination: ".cursor/mcp.json",
      fidelity: "partial",
      notes: "MCP servers use ${env:VAR} placeholders. Plaintext secrets are never written.",
    });
  }

  if (ir.hooks.length > 0) {
    items.push({
      source: ".claude/settings.json hooks",
      destination: "manual Cursor review",
      fidelity: "manual",
      notes: "Cursor does not execute Claude Code hooks. Port required hooks after migration.",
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
    target: "cursor",
    reason,
  };
}
