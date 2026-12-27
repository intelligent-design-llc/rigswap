import path from "node:path";
import {
  isRemoteTransport,
  mapMcpArgs,
  mapMcpEnv,
  mapMcpHeaders,
  mapMcpUrl,
} from "../mcp.js";
import type { PlanItem, PlannedFile, ProjectIR } from "../types.js";
import { MANAGED_END, MANAGED_START } from "../version.js";

export interface ClineEmission {
  files: PlannedFile[];
  items: PlanItem[];
}

export function emitCline(ir: ProjectIR): ClineEmission {
  const files: PlannedFile[] = [];
  const items: PlanItem[] = [];

  const rootInstructions = ir.instructions.filter(
    (doc) => doc.source.scope === "repo" && !doc.relativePath.includes("/") && !doc.local,
  );
  if (rootInstructions.length > 0) {
    const body = managed(rootInstructions.map((doc) => doc.content.trimEnd()).join("\n\n"));
    files.push(planned(ir, ".clinerules/00-project.md", body, "exact", "instructions", "Cline project rules"));
    files.push(planned(ir, ".roo/rules/00-project.md", body, "exact", "instructions", "Roo Code project rules"));
    items.push({
      source: "instructions",
      destination: ".clinerules/00-project.md",
      fidelity: "exact",
      notes: "Root instructions become Cline and Roo Code always-on rules.",
    });
  }

  for (const rule of ir.rules) {
    const body = managed(rule.body);
    files.push(planned(ir, `.clinerules/${safeName(rule.name)}.md`, body, "exact", rule.source.path, "Cline rule"));
    files.push(planned(ir, `.roo/rules/${safeName(rule.name)}.md`, body, "exact", rule.source.path, "Roo Code rule"));
    items.push({
      source: path.relative(ir.root, rule.source.path) || rule.source.path,
      destination: `.clinerules/${safeName(rule.name)}.md`,
      fidelity: rule.paths.length > 0 ? "partial" : "exact",
      notes:
        rule.paths.length > 0
          ? `Path-scoped rule (${rule.paths.join(", ")}) is emitted as an always-on Cline/Roo rule.`
          : "Rule copied into Cline and Roo Code rule directories.",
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
        mcpServers[server.id] = {
          url: mapMcpUrl(server, "cursor"),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        };
      }
    }
    files.push(
      planned(
        ir,
        ".roo/mcp.json",
        `${JSON.stringify({ mcpServers }, null, 2)}\n`,
        "partial",
        "mcp",
        "Roo Code MCP servers",
      ),
    );
    items.push({
      source: "mcp",
      destination: ".roo/mcp.json",
      fidelity: "partial",
      notes: "Roo MCP servers use ${env:VAR} placeholders. Plaintext secrets are never written.",
    });
  }

  return { files, items };
}

function managed(body: string): string {
  const trimmed = body.trimEnd();
  if (trimmed.includes(MANAGED_START)) {
    return `${trimmed}\n`;
  }
  return `${MANAGED_START}\n${trimmed}\n${MANAGED_END}\n`;
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "rule";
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
    target: "cline",
    reason,
  };
}
