import path from "node:path";
import { parse as parseYaml } from "yaml";
import { parseFrontmatter } from "../frontmatter.js";
import { pathExists, readBytesIfExists, readTextIfExists, sha256, writeText } from "../fsutil.js";
import { loadHarness } from "../harness/load.js";
import {
  stringifyManifest,
  type HarnessCommand,
  type HarnessManifest,
  type HarnessMcpServer,
  type HarnessRule,
  type HarnessSkill,
  type HarnessSubagent,
} from "../harness/manifest.js";
import { MANAGED_END, MANAGED_START, STATE_DIR } from "../version.js";
import { relocatePlanForGlobal } from "./global-paths.js";
import { migratePlan } from "./migrate.js";
import { mergeExistingManagedMarkdown, planMigration } from "./plan.js";
import { readSyncState, scanFromManifest, writeSyncState } from "./sync.js";
import type { Workspace } from "./workspace.js";

export interface PullChange {
  field: string;
  from: string;
  summary: string;
}

export interface PullConflict {
  path: string;
  message: string;
}

export interface PullResult {
  dryRun: boolean;
  changed: boolean;
  changes: PullChange[];
  conflicts: PullConflict[];
  backupId?: string;
  manifestPath: string;
}

export async function pullHarness(
  workspace: Workspace,
  options: { from?: string; dryRun?: boolean; yes?: boolean; offline?: boolean } = {},
): Promise<PullResult> {
  if (!options.dryRun && !options.yes) {
    throw new Error("Refusing to pull without --yes or --dry-run.");
  }
  const loaded = await loadHarness(workspace.manifestPath, {
    root: workspace.root,
    ...(options.offline ? { offline: true } : {}),
  });
  const schemaErrors = loaded.findings.filter((finding) => finding.severity === "error");
  if (schemaErrors.length > 0) {
    throw new Error(schemaErrors.map((finding) => finding.message).join("\n"));
  }

  const scan = await scanFromManifest(workspace.root, loaded.resolved, workspace.homeDir, {
    manifestPath: workspace.manifestPath,
    scope: workspace.global ? "global" : workspace.scanScope,
  });
  let plan = await planMigration(scan, {
    preset: loaded.resolved.preset,
    backend: loaded.resolved.backend.id,
    target: loaded.resolved.targets.join(","),
    endpoint: loaded.resolved.backend.endpoint,
    modelOverrides: {
      "local-reasoning": loaded.resolved.models["local-reasoning"],
      "local-coder": loaded.resolved.models["local-coder"],
      "local-fast": loaded.resolved.models["local-fast"],
    },
  });
  plan = { ...plan, homeDir: workspace.homeDir };
  if (workspace.global) {
    plan = relocatePlanForGlobal(plan, workspace.homeDir);
    plan = { ...plan, files: await mergeExistingManagedMarkdown(plan.files) };
  }

  const state = await readSyncState(workspace.root);
  const manifestChanged = Boolean(state && state.manifestHash !== sha256(loaded.text));
  const next = cloneManifest(loaded.local);
  const changes: PullChange[] = [];
  const conflicts: PullConflict[] = [];
  const from = options.from?.trim();

  for (const file of plan.files) {
    if (from && !matchesFrom(file.path, file.target, from)) {
      continue;
    }
    const absolute = file.absolutePath;
    if (!(await pathExists(absolute))) {
      continue;
    }
    const actual = (await readTextIfExists(absolute)) ?? "";
    if (actual === file.content) {
      continue;
    }
    const recorded = state?.files[file.path];
    const targetEdited = !recorded || sha256(actual) !== recorded;
    if (!targetEdited) {
      continue;
    }
    if (manifestChanged) {
      conflicts.push({
        path: file.path,
        message: `${file.path} was edited and rigswap.yaml also changed since the last sync.`,
      });
      continue;
    }
    applyTargetEdit(next, file.path, actual, changes);
  }

  if (conflicts.length > 0) {
    return {
      dryRun: Boolean(options.dryRun),
      changed: false,
      changes,
      conflicts,
      manifestPath: workspace.manifestPath,
    };
  }

  const changed = changes.length > 0;
  if (!changed || options.dryRun) {
    return {
      dryRun: Boolean(options.dryRun),
      changed,
      changes,
      conflicts,
      manifestPath: workspace.manifestPath,
    };
  }

  const snapshot = await migratePlan(
    {
      root: workspace.root,
      preset: next.preset,
      backend: next.backend.id,
      targets: next.targets,
      items: [],
      files: [
        {
          path: path.basename(workspace.manifestPath),
          absolutePath: workspace.manifestPath,
          content: stringifyManifest(next),
          encoding: "utf8",
          fidelity: "exact",
          source: "pull",
          target: "state",
          reason: "Pulled target edits into rigswap.yaml",
        },
      ],
      findings: [],
      score: 100,
      opencodeVersion: "v2",
    },
    { dryRun: false, skipGitignore: true },
  );

  await writeText(workspace.manifestPath, stringifyManifest(next));
  const refreshed = await loadHarness(workspace.manifestPath, {
    root: workspace.root,
    ...(options.offline ? { offline: true } : {}),
  });
  const refreshedScan = await scanFromManifest(workspace.root, refreshed.resolved, workspace.homeDir, {
    manifestPath: workspace.manifestPath,
    scope: workspace.global ? "global" : workspace.scanScope,
  });
  let refreshedPlan = await planMigration(refreshedScan, {
    preset: refreshed.resolved.preset,
    backend: refreshed.resolved.backend.id,
    target: refreshed.resolved.targets.join(","),
    endpoint: refreshed.resolved.backend.endpoint,
  });
  if (workspace.global) {
    refreshedPlan = relocatePlanForGlobal(refreshedPlan, workspace.homeDir);
    refreshedPlan = { ...refreshedPlan, files: await mergeExistingManagedMarkdown(refreshedPlan.files) };
  }
  const diskFiles = [];
  for (const file of refreshedPlan.files) {
    const content = (await readTextIfExists(file.absolutePath)) ?? file.content;
    diskFiles.push({ path: file.path, content });
  }
  await writeSyncState(workspace.root, stringifyManifest(next), diskFiles);
  await refreshGeneratedHashes(workspace.root, diskFiles);

  return {
    dryRun: false,
    changed: true,
    changes,
    conflicts,
    ...(snapshot.backupId ? { backupId: snapshot.backupId } : {}),
    manifestPath: workspace.manifestPath,
  };
}

function applyTargetEdit(manifest: HarnessManifest, relativePath: string, content: string, changes: PullChange[]): void {
  const normalized = relativePath.replace(/\\/g, "/");
  if (
    normalized.endsWith("AGENTS.md") ||
    normalized.endsWith("CONVENTIONS.md") ||
    normalized.endsWith(".goosehints") ||
    normalized.endsWith(".rules")
  ) {
    const extracted = extractManagedMarkdown(content);
    if (extracted.instructions && extracted.instructions !== manifest.instructions) {
      manifest.instructions = extracted.instructions;
      changes.push({ field: "instructions", from: relativePath, summary: "Updated instructions from target file." });
    }
    for (const rule of extracted.rules) {
      upsertRule(manifest, rule);
      changes.push({ field: `rules.${rule.name}`, from: relativePath, summary: `Updated rule ${rule.name}.` });
    }
    return;
  }

  const ruleMatch = normalized.match(/(?:\.cursor\/rules\/|\.clinerules\/|\.roo\/rules\/|\.continue\/rules\/|\.windsurf\/rules\/)([^/]+)\.(?:mdc|md)$/);
  if (ruleMatch?.[1]) {
    const parsed = parseFrontmatter(content);
    const name = ruleMatch[1] === "00-project" || ruleMatch[1] === "project" ? undefined : ruleMatch[1];
    if (!name) {
      const body = stripManaged(parsed.body).trim();
      if (body && body !== manifest.instructions) {
        manifest.instructions = body;
        changes.push({ field: "instructions", from: relativePath, summary: "Updated instructions from target rule." });
      }
      return;
    }
    const rule: HarnessRule = {
      name,
      paths: pathsFromFrontmatter(parsed.data),
      body: stripManaged(parsed.body).trim(),
    };
    upsertRule(manifest, rule);
    changes.push({ field: `rules.${name}`, from: relativePath, summary: `Updated rule ${name}.` });
    return;
  }

  const commandMatch = normalized.match(/(?:\.opencode\/commands\/|\.config\/opencode\/commands\/|\.cursor\/commands\/|\.windsurf\/workflows\/)(.+)\.md$/);
  if (commandMatch?.[1]) {
    const parsed = parseFrontmatter(content);
    const command: HarnessCommand = {
      name: commandMatch[1],
      body: parsed.body,
    };
    if (typeof parsed.data.description === "string") command.description = parsed.data.description;
    upsertNamed(manifest.commands, command);
    changes.push({ field: `commands.${command.name}`, from: relativePath, summary: `Updated command ${command.name}.` });
    return;
  }

  const skillMatch = normalized.match(/(?:\.opencode\/skills\/|\.config\/opencode\/skills\/)([^/]+)\/SKILL\.md$/);
  if (skillMatch?.[1]) {
    const parsed = parseFrontmatter(content);
    const skill: HarnessSkill = {
      name: typeof parsed.data.name === "string" ? parsed.data.name : skillMatch[1],
      dirName: skillMatch[1],
      body: parsed.body,
    };
    if (typeof parsed.data.description === "string") skill.description = parsed.data.description;
    upsertNamed(manifest.skills, skill);
    changes.push({ field: `skills.${skill.name}`, from: relativePath, summary: `Updated skill ${skill.name}.` });
    return;
  }

  const agentMatch = normalized.match(/(?:\.opencode\/agents\/|\.config\/opencode\/agents\/)([^/]+)\.md$/);
  if (agentMatch?.[1]) {
    const parsed = parseFrontmatter(content);
    const agent: HarnessSubagent = { name: agentMatch[1], body: parsed.body };
    if (typeof parsed.data.description === "string") agent.description = parsed.data.description;
    upsertNamed(manifest.subagents, agent);
    changes.push({ field: `subagents.${agent.name}`, from: relativePath, summary: `Updated subagent ${agent.name}.` });
    return;
  }

  if (normalized.endsWith("opencode.json") || normalized.endsWith("mcp.json") || normalized.endsWith("mcp_config.json")) {
    const servers = parseMcpServers(content);
    if (servers) {
      manifest.mcp.servers = { ...manifest.mcp.servers, ...servers };
      changes.push({ field: "mcp.servers", from: relativePath, summary: "Updated MCP servers from target config." });
    }
    return;
  }

  if (normalized.endsWith(".continue/config.yaml") || normalized.endsWith("config.yaml")) {
    try {
      const parsed = parseYaml(content) as { mcpServers?: unknown };
      if (Array.isArray(parsed?.mcpServers)) {
        changes.push({ field: "mcp.servers", from: relativePath, summary: "Detected Continue MCP edits; review mcp.servers in rigswap.yaml." });
      }
    } catch {
      // ignore unreadable yaml; verify will catch it
    }
  }
}

function extractManagedMarkdown(content: string): { instructions: string; rules: HarnessRule[] } {
  const stripped = stripManaged(content);
  const rulesIndex = stripped.search(/^## Rules\s*$/m);
  const instructionPart = normalizePulledMarkdown(
    stripGeneratedGuidance(rulesIndex === -1 ? stripped : stripped.slice(0, rulesIndex)).replace(
      /^# (?:Project|User|Local|.+?) instructions\n+/,
      "",
    ),
  );
  const rules: HarnessRule[] = [];
  if (rulesIndex !== -1) {
    const ruleBlock = stripped.slice(rulesIndex).replace(/^## Rules\s*/, "");
    const sections = ruleBlock.split(/^### /m).slice(1);
    for (const section of sections) {
      const newline = section.indexOf("\n");
      const heading = (newline === -1 ? section : section.slice(0, newline)).trim();
      const body = normalizePulledMarkdown(newline === -1 ? "" : section.slice(newline + 1));
      const named = heading.match(/^(.*?)(?:\s+\((.+)\))?$/);
      rules.push({
        name: named?.[1]?.trim() || heading,
        paths: named?.[2] ? named[2].split(",").map((item) => item.trim()).filter(Boolean) : [],
        body,
      });
    }
  }
  return { instructions: instructionPart, rules };
}

export function normalizePulledMarkdown(content: string): string {
  return content
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripGeneratedGuidance(content: string): string {
  return content.replace(/\n## (?:Permissions|Subagents|Commands)\n[\s\S]*?(?=\n## |\n*$)/g, "\n");
}

function stripManaged(content: string): string {
  const start = content.indexOf(MANAGED_START);
  const end = content.indexOf(MANAGED_END);
  if (start !== -1 && end !== -1 && end > start) {
    return content.slice(start + MANAGED_START.length, end).trim();
  }
  return content.replace(MANAGED_START, "").replace(MANAGED_END, "").trim();
}

function pathsFromFrontmatter(data: Record<string, unknown>): string[] {
  if (Array.isArray(data.paths)) {
    return data.paths.filter((item): item is string => typeof item === "string");
  }
  if (typeof data.globs === "string") {
    return data.globs.split(",").map((item) => item.trim()).filter(Boolean);
  }
  if (Array.isArray(data.globs)) {
    return data.globs.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function parseMcpServers(content: string): Record<string, HarnessMcpServer> | undefined {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const raw = (parsed.mcp && typeof parsed.mcp === "object" ? (parsed.mcp as { servers?: unknown }).servers : undefined)
      ?? parsed.mcpServers
      ?? parsed.mcp;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return undefined;
    }
    const servers: Record<string, HarnessMcpServer> = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const item = value as Record<string, unknown>;
      const server: HarnessMcpServer = {
        transport: typeof item.transport === "string" ? item.transport : item.url || item.serverUrl ? "http" : "stdio",
      };
      if (typeof item.command === "string") server.command = item.command;
      if (Array.isArray(item.command) && typeof item.command[0] === "string") {
        server.command = item.command[0];
        server.args = item.command.slice(1).filter((part): part is string => typeof part === "string");
      }
      if (Array.isArray(item.args)) server.args = item.args.filter((part): part is string => typeof part === "string");
      if (typeof item.url === "string") server.url = item.url;
      if (typeof item.serverUrl === "string") server.url = item.serverUrl;
      servers[id] = server;
    }
    return servers;
  } catch {
    return undefined;
  }
}

function upsertRule(manifest: HarnessManifest, rule: HarnessRule): void {
  upsertNamed(manifest.rules, rule);
}

function upsertNamed<T extends { name: string }>(list: T[], item: T): void {
  const index = list.findIndex((entry) => entry.name === item.name);
  if (index === -1) {
    list.push(item);
  } else {
    list[index] = item;
  }
}

function matchesFrom(filePath: string, target: string, from: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  if (from === target) return true;
  if (from === "agents-md") return normalized.endsWith("AGENTS.md");
  return normalized.includes(from);
}

function cloneManifest(manifest: HarnessManifest): HarnessManifest {
  return JSON.parse(JSON.stringify(manifest)) as HarnessManifest;
}

async function refreshGeneratedHashes(
  root: string,
  files: Array<{ path: string; content: string }>,
): Promise<void> {
  const manifestPath = path.join(root, STATE_DIR, "manifest.json");
  const text = await readTextIfExists(manifestPath);
  if (!text) {
    return;
  }
  const parsed = JSON.parse(text) as { files?: Record<string, string>; version?: string; updatedAt?: string; lastBackupId?: string };
  const nextFiles = { ...(parsed.files ?? {}) };
  for (const file of files) {
    const absolute = path.isAbsolute(file.path) ? file.path : path.join(root, file.path);
    const bytes = await readBytesIfExists(absolute);
    if (bytes) {
      nextFiles[file.path] = sha256(bytes);
    }
  }
  await writeText(manifestPath, `${JSON.stringify({ ...parsed, files: nextFiles, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

export function formatPull(result: PullResult): string {
  if (result.conflicts.length > 0) {
    const lines = ["rigswap pull found conflicts:", ""];
    for (const conflict of result.conflicts) {
      lines.push(`  ${conflict.path}: ${conflict.message}`);
    }
    lines.push("", "Resolve the conflicts, then re-run `rigswap pull --yes`.");
    return `${lines.join("\n")}\n`;
  }
  if (!result.changed) {
    return "No target edits to pull.\n";
  }
  const lines = [result.dryRun ? "Dry run: pull would update rigswap.yaml:" : "Pulled target edits into rigswap.yaml:"];
  for (const change of result.changes) {
    lines.push(`  ${change.field} from ${change.from}: ${change.summary}`);
  }
  if (result.backupId) {
    lines.push(`Backup: ${STATE_DIR}/backups/${result.backupId}/`);
  }
  return `${lines.join("\n")}\n`;
}
