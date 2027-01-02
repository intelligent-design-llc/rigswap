import path from "node:path";
import { emitAgentsMd } from "../emitters/agents-md.js";
import { emitAider } from "../emitters/aider.js";
import { emitCline } from "../emitters/cline.js";
import { emitCodex, mergeCodexToml } from "../emitters/codex.js";
import { emitContinue } from "../emitters/continue.js";
import { emitCursor } from "../emitters/cursor.js";
import { emitAmp } from "../emitters/amp.js";
import { emitGoose } from "../emitters/goose.js";
import { emitLiteLLM } from "../emitters/litellm.js";
import {
  collectOpenCodePermissionRules,
  mergeJsonSettingsFileDetailed,
  normalizeOpenCodeConfig,
  v1WebfetchCollapseWarnings,
} from "../emitters/json-settings.js";
import { parseFrontmatter, stringifyFrontmatter } from "../frontmatter.js";
import { relocatePlanForGlobal } from "./global-paths.js";
import {
  classifyRule,
  enforcementFindings,
  mapOpenCodeRules,
  orderOpenCodePermissions,
  parsePermissionRule,
  permissionRules,
  type EnforcementResult,
  type OpenCodePermissionRule,
  type PermissionRule,
} from "../permissions/enforce.js";
import { codexFilesystemPaths, type PathScope } from "../permissions/paths.js";
import { pathExists } from "../fsutil.js";
import { mergeManagedOpenCode } from "./managed-state.js";
import { mapClaudePermissionToCodex } from "../codex-rules.js";
import { emitOpenCode } from "../emitters/opencode.js";
import { emitWindsurf } from "../emitters/windsurf.js";
import { emitZed } from "../emitters/zed.js";
import { resolveBackend } from "../mappers.js";
import { detectOpenCodeVersion } from "../opencode-version.js";
import { readTextIfExists } from "../fsutil.js";
import { parse as parseToml } from "smol-toml";
import { lintProject, scoreCompatibility } from "../lint.js";
import { mergeUnmanagedAgentsMd } from "../managed.js";
import { collectSourcePaths } from "../parsers/merge.js";
import { targetCollidesWithProtected } from "../samefile.js";
import { isRewritableToolFile, rewriteToolNames } from "../tool-names.js";
import type {
  BackendId,
  MigrationPlan,
  OpenCodeVersion,
  OpenCodeVersionRequest,
  PermissionSet,
  PlanItem,
  PlannedFile,
  PresetId,
  ProjectIR,
  ScanResult,
  LintFinding,
  TargetId,
} from "../types.js";
import { resolveTargets } from "./options.js";

type ProjectIRModelAliases = NonNullable<ProjectIR["modelAliases"]>;

export async function planMigration(
  scan: ScanResult,
  options: {
    preset: PresetId;
    backend: BackendId;
    target?: string;
    endpoint?: string;
    opencodeVersion?: OpenCodeVersionRequest;
    pathEnv?: string;
    modelOverrides?: ProjectIRModelAliases;
    rewriteTools?: boolean;
  },
): Promise<MigrationPlan> {
  const targets = resolveTargets(options.preset, options.target);
  const backend = resolveBackend(options.backend, options.endpoint);
  if (options.modelOverrides) {
    backend.models = { ...backend.models, ...options.modelOverrides };
  } else if (scan.ir.modelAliases) {
    backend.models = { ...backend.models, ...scan.ir.modelAliases };
  }
  const detection = await detectOpenCodeVersion({
    requested: options.opencodeVersion ?? "auto",
    ...(options.pathEnv ? { pathEnv: options.pathEnv } : {}),
  });
  if (!targets.includes("opencode")) {
    delete detection.note;
  }
  const files = [];
  const items = [];

  if (
    targets.includes("agents-md") ||
    targets.includes("opencode") ||
    targets.includes("codex") ||
    targets.includes("cursor") ||
    targets.includes("aider") ||
    targets.includes("windsurf") ||
    targets.includes("cline") ||
    targets.includes("continue") ||
    targets.includes("goose") ||
    targets.includes("zed") ||
    targets.includes("amp")
  ) {
    const emitted = emitAgentsMd(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("opencode")) {
    const emitted = await emitOpenCode(scan.ir, backend, detection.version);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("codex")) {
    const emitted = await emitCodex(scan.ir, backend);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("litellm")) {
    const emitted = emitLiteLLM(scan.ir, backend);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("cursor")) {
    const emitted = emitCursor(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("aider")) {
    const emitted = emitAider(scan.ir, backend);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("windsurf")) {
    const emitted = emitWindsurf(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("cline")) {
    const emitted = emitCline(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("continue")) {
    const emitted = emitContinue(scan.ir, backend);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("goose")) {
    const emitted = emitGoose(scan.ir, backend);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("zed")) {
    const emitted = await emitZed(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("amp")) {
    const emitted = await emitAmp(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }

  const guarded = await guardSourceOverwrites(scan, dedupeFiles(files), items);
  const locatedFiles =
    scan.scope === "global" || scan.ir.scope === "global"
      ? relocatePlanForGlobal(
          {
            root: scan.root,
            preset: options.preset,
            backend: options.backend,
            targets,
            items: guarded.items,
            files: guarded.files,
            findings: [],
            score: 0,
            opencodeVersion: detection.version,
          },
          scan.ir.homeDir,
        ).files
      : guarded.files;
  const mergedMarkdown = await mergeExistingManagedMarkdown(locatedFiles);
  const mergedAgents = await mergeExistingOpenCodeAgents(mergedMarkdown, detection.version);
  const managed = managedFromGeneratedFiles(mergedAgents);
  const mergedJson = await mergeExistingJsonConfigs(mergedAgents, scan.root, detection.version);
  const mergedFiles = await mergeExistingTomlConfigs(mergedJson, scan.root);
  const plannedFiles = options.rewriteTools ? rewritePlannedToolNames(mergedFiles) : mergedFiles;
  const findings = await retargetToolFindings(scan, targets);
  findings.push(...targetFidelityFindings(scan, targets, plannedFiles));
  const scopedRules = scopedPermissionRules(scan.ir);
  const webfetchAllows = scopedRules.some(({ rule }) => rule.tool === "WebFetch" && rule.effect === "allow");
  let enforcement = scopedRules.flatMap(({ rule, scope }) =>
    targets
      .filter((target): target is "opencode" | "codex" | "cursor" => target === "opencode" || target === "codex" || target === "cursor")
      .map((target) => classifyRule(rule, target, { scope, opencodeVersion: detection.version, webfetchAllows })),
  );
  if (targets.includes("codex") && scan.ir.scope !== "global") {
    const userCodex = await readUserCodexConflicts(scan.ir.homeDir);
    if (userCodex) {
      findings.push({
        id: "codex-user-sandbox-conflict",
        severity: "warning",
        path: userCodex.path,
        message: `User-level Codex config ${userCodex.path} sets ${userCodex.key}; migrated filesystem denies may not be enforced.`,
        hint: "Review the user-level Codex sandbox or permission profile. rigswap does not modify ~/.codex/config.toml unless --global is passed.",
      });
      enforcement = enforcement.map((item) =>
        item.target === "codex" && (item.rule.startsWith("Read(") || item.rule.startsWith("Edit(") || item.rule.startsWith("Write("))
          ? {
              ...item,
              status: "PARTIAL",
              note: `${item.note} User-level ${userCodex.key} in ${userCodex.path} can override project filesystem denies.`,
            }
          : item,
      );
    }
  }
  enforcement = reclassifyV1Webfetch(enforcement, plannedFiles, detection.version);
  enforcement = requireEmittedDenies(enforcement, plannedFiles, scan.ir);
  findings.push(...enforcementFindings(enforcement));
  for (const warning of mergeWarnings) {
    findings.push({
      id: "config-merge-kept-existing",
      severity: "warning",
      path: scan.root,
      message: warning,
    });
  }
  if ((targets.includes("opencode") || targets.includes("codex")) && !targets.includes("litellm")) {
    findings.push({
      id: "litellm-config-needed",
      severity: "warning",
      path: scan.root,
      message: "OpenCode and Codex configs point at LiteLLM on http://127.0.0.1:4000, but litellm is not a selected target.",
      hint: "Re-run with --target including litellm, or start LiteLLM with a generated litellm-config.yaml.",
    });
  }

  return {
    root: scan.root,
    preset: options.preset,
    backend: options.backend,
    targets,
    items: guarded.items,
    files: plannedFiles,
    findings,
    score: scoreCompatibility(scan.ir, findings),
    opencodeVersion: detection.version,
    sources: scan.sources,
    ...(guarded.skipped.length > 0 ? { skippedSourceFiles: guarded.skipped } : {}),
    enforcement: enforcement.map((item) => ({
      rule: item.rule,
      effect: item.effect,
      target: item.target,
      status: item.status,
      note: item.note,
      unblocked: item.unblocked,
    })),
    managed,
    protectedPaths: scan.ir.protectedPaths ?? collectSourcePaths(scan.ir),
    ...(detection.note ? { opencodeVersionNote: detection.note } : {}),
  };
}

async function guardSourceOverwrites(
  scan: ScanResult,
  files: PlannedFile[],
  items: PlanItem[],
): Promise<{ files: PlannedFile[]; items: PlanItem[]; skipped: string[] }> {
  const protectedPaths = scan.ir.protectedPaths ?? collectSourcePaths(scan.ir);
  const skipped: string[] = [];
  const kept: PlannedFile[] = [];
  for (const file of files) {
    if (await targetCollidesWithProtected(file.absolutePath, protectedPaths)) {
      skipped.push(file.path);
      continue;
    }
    kept.push(file);
  }
  const nextItems = [...items];
  for (const skippedPath of skipped) {
    nextItems.push({
      source: skippedPath,
      destination: skippedPath,
      fidelity: "exact",
      notes: `Skipped writing ${skippedPath} because it is an original source file for ${scan.sources.join(", ")}, or it resolves to the same file as a source through a symlink, hard link, or case-insensitive path. The source rig is left untouched.`,
    });
  }
  return { files: kept, items: nextItems, skipped };
}

const mergeWarnings: string[] = [];

function isOpenCodeRule(value: unknown): value is OpenCodePermissionRule {
  return Boolean(value) && typeof value === "object" && typeof (value as OpenCodePermissionRule).action === "string";
}

async function mergeExistingTomlConfigs(files: PlannedFile[], root: string): Promise<PlannedFile[]> {
  const merged: PlannedFile[] = [];
  for (const file of files) {
    if (!file.path.endsWith("config.toml") || !file.path.includes(".codex")) {
      merged.push(file);
      continue;
    }
    merged.push({
      ...file,
      content: await mergeCodexToml(file.absolutePath, file.content, root),
    });
  }
  return merged;
}

function managedFromGeneratedFiles(files: PlannedFile[]): { mcpServers: string[]; permissions: unknown[] } {
  const mcpServers = new Set<string>();
  const permissions: unknown[] = [];
  for (const file of files) {
    if (path.basename(file.path) === "opencode.json") {
      try {
        const parsed = JSON.parse(file.content) as {
          mcp?: { servers?: Record<string, unknown> } | Record<string, unknown>;
          permissions?: unknown[];
          permission?: unknown;
        };
        const servers = parsed.mcp && typeof parsed.mcp === "object" && "servers" in parsed.mcp && parsed.mcp.servers
          ? parsed.mcp.servers
          : parsed.mcp && typeof parsed.mcp === "object"
            ? parsed.mcp
            : {};
        for (const id of Object.keys(servers)) {
          if (id !== "servers") mcpServers.add(id);
        }
        permissions.push(...collectOpenCodePermissionRules(parsed));
      } catch {
        // Generated JSON is produced by rigswap.
      }
    }
    if (file.path.endsWith("config.toml") && file.path.includes(".codex")) {
      for (const match of file.content.matchAll(/\[mcp_servers\.([^\]]+)\]/g)) {
        if (match[1]) mcpServers.add(match[1]);
      }
    }
  }
  return { mcpServers: [...mcpServers], permissions };
}

async function mergeExistingJsonConfigs(
  files: PlannedFile[],
  root: string,
  fallbackVersion: OpenCodeVersion,
): Promise<PlannedFile[]> {
  const merged: PlannedFile[] = [];
  mergeWarnings.length = 0;
  for (const file of files) {
    if (!file.path.endsWith(".json") && !file.path.endsWith("opencode.json")) {
      merged.push(file);
      continue;
    }
    if (!file.path.endsWith("opencode.json") && path.basename(file.path) !== "opencode.json") {
      merged.push(file);
      continue;
    }
    const generated = JSON.parse(file.content) as Record<string, unknown>;
    const jsoncPath = file.absolutePath.replace(/opencode\.json$/, "opencode.jsonc");
    if (path.basename(file.path) === "opencode.json" && !(await pathExists(file.absolutePath)) && (await pathExists(jsoncPath))) {
      throw new Error(`Found existing ${jsoncPath}. rigswap writes opencode.json and will not ignore opencode.jsonc. Move or merge that file first.`);
    }
    const mergedFile = await mergeManagedOpenCode(file.absolutePath, generated, root);
    mergeWarnings.push(...mergedFile.warnings);
    let content = mergedFile.content;
    if (path.basename(file.path) === "opencode.json") {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const version = file.opencodeVersion ?? fallbackVersion;
      const beforeRules = collectOpenCodePermissionRules(parsed);
      const normalized = normalizeOpenCodeConfig(parsed, version);
      if (version === "v2" && Array.isArray(normalized.permissions)) {
        normalized.permissions = orderOpenCodePermissions(
          [],
          (normalized.permissions as OpenCodePermissionRule[]).filter(isOpenCodeRule),
        );
      }
      if (version === "v1") {
        reportDroppedAllows(generated, normalized, mergeWarnings);
        const permission = normalized.permission;
        const written =
          permission && typeof permission === "object" && !Array.isArray(permission)
            ? (permission as { webfetch?: unknown }).webfetch
            : undefined;
        mergeWarnings.push(...v1WebfetchCollapseWarnings(beforeRules, written));
      }
      content = `${JSON.stringify(normalized, null, 2)}\n`;
    }
    merged.push({ ...file, content });
  }
  return merged;
}

function targetFidelityFindings(scan: ScanResult, targets: TargetId[], files: PlannedFile[]): LintFinding[] {
  const findings: LintFinding[] = [];
  if (targets.includes("codex") && (scan.ir.permissions.deny.length > 0 || scan.ir.agents.length > 0)) {
    findings.push({
      id: "codex-permissions-partial",
      severity: "warning",
      path: scan.root,
      message: "Codex cannot enforce every Claude permission or subagent tool list exactly.",
      hint: "Review AGENTS.md, .codex/config.toml, .codex/rules, and .codex/agents after migration. Deny rules are preserved as guidance and Codex policy where possible.",
    });
  }
  if (targets.includes("codex")) {
    for (const rule of [...scan.ir.permissions.deny, ...scan.ir.permissions.ask, ...scan.ir.permissions.allow]) {
      const mapped = mapClaudePermissionToCodex(rule, "forbidden");
      if (!mapped.enforceable) {
        findings.push({
          id: "codex-rule-unenforced",
          severity: "warning",
          path: scan.root,
          message: `Codex cannot enforce permission rule ${rule}.`,
          hint: mapped.reason ?? "The rule is preserved as AGENTS.md guidance.",
        });
      }
    }
  }
  if (scan.sources.includes("codex") && (targets.includes("opencode") || targets.includes("cursor"))) {
    for (const agent of scan.ir.agents) {
      findings.push({
        id: "codex-subagent-carried",
        severity: "info",
        path: agent.source.path,
        message: `Codex subagent ${agent.name} is carried into the target as guidance or a native subagent.`,
      });
    }
    if (scan.ir.permissions.deny.length > 0) {
      findings.push({
        id: "codex-exec-rules-carried",
        severity: "warning",
        path: scan.root,
        message: `Codex execpolicy rules were imported: ${scan.ir.permissions.deny.join(", ")}.`,
      });
    }
  }
  for (const command of scan.ir.commands) {
    if (/!`[^`]+`/.test(command.body)) {
      findings.push({
        id: "claude-bang-command",
        severity: "warning",
        path: command.source.path,
        message: "Claude inline dynamic shell syntax (!`cmd`) is not portable.",
        hint: "Rewrite the command to a normal instruction or an OpenCode/Codex-supported hook.",
      });
    }
  }
  void files;
  return findings;
}

async function mergeExistingOpenCodeAgents(files: PlannedFile[], version: OpenCodeVersion): Promise<PlannedFile[]> {
  const merged: PlannedFile[] = [];
  for (const file of files) {
    if (!file.path.includes("/agents/") || !file.path.endsWith(".md") || file.target !== "opencode") {
      merged.push(file);
      continue;
    }
    const existing = await readTextIfExists(file.absolutePath);
    if (existing === undefined) {
      merged.push(file);
      continue;
    }
    const current = parseFrontmatter(existing);
    const generated = parseFrontmatter(file.content);
    const existingRules = collectOpenCodePermissionRules(current.data);
    const generatedRules = collectOpenCodePermissionRules(generated.data);
    const generatedKeys = new Set(generatedRules.map((rule) => `${rule.action}\0${rule.resource}\0${rule.effect}`));
    const extra = existingRules.filter((rule) => !generatedKeys.has(`${rule.action}\0${rule.resource}\0${rule.effect}`));
    const dialectMatches =
      version === "v1"
        ? current.data.permissions === undefined && (existingRules.length === 0 || current.data.permission !== undefined)
        : current.data.permission === undefined && (existingRules.length === 0 || current.data.permissions !== undefined);
    if (extra.length === 0 && dialectMatches) {
      merged.push(file);
      continue;
    }
    const rules = [...existingRules, ...generatedRules];
    const nextData = { ...current.data, ...generated.data };
    delete nextData.permission;
    delete nextData.permissions;
    if (rules.length > 0) {
      const normalized = normalizeOpenCodeConfig({ permissions: rules }, version);
      if (version === "v1") {
        nextData.permission = normalized.permission;
      } else {
        nextData.permissions = normalized.permissions;
      }
    }
    merged.push({ ...file, content: stringifyFrontmatter(nextData, generated.body || current.body) });
  }
  return merged;
}

export async function mergeExistingManagedMarkdown(files: PlannedFile[]): Promise<PlannedFile[]> {
  const merged: PlannedFile[] = [];
  for (const file of files) {
    const base = path.basename(file.path);
    if (base !== "AGENTS.md" && base !== ".rules") {
      merged.push(file);
      continue;
    }
    const existing = await readTextIfExists(file.absolutePath);
    if (existing === undefined) {
      merged.push(file);
      continue;
    }
    merged.push({ ...file, content: mergeUnmanagedAgentsMd(existing, file.content) });
  }
  return merged;
}

function dedupeFiles<T extends { path: string }>(files: T[]): T[] {
  const seen = new Map<string, T>();
  for (const file of files) {
    seen.set(file.path, file);
  }
  return [...seen.values()];
}

export function wantsTarget(targets: TargetId[], target: TargetId): boolean {
  return targets.includes(target);
}

function reportDroppedAllows(
  generated: Record<string, unknown>,
  merged: Record<string, unknown>,
  warnings: string[],
): void {
  const generatedPermission = generated.permission;
  const mergedPermission = merged.permission;
  if (!generatedPermission || typeof generatedPermission !== "object" || !mergedPermission || typeof mergedPermission !== "object") {
    return;
  }
  for (const [action, value] of Object.entries(generatedPermission as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const mergedAction = (mergedPermission as Record<string, unknown>)[action];
    if (!mergedAction || typeof mergedAction !== "object" || Array.isArray(mergedAction)) {
      continue;
    }
    for (const [resource, effect] of Object.entries(value as Record<string, unknown>)) {
      const kept = (mergedAction as Record<string, unknown>)[resource];
      if (effect === "allow" && kept === "deny") {
        warnings.push(`Dropped migrated allow ${action} ${resource} because an existing deny for the same pattern wins.`);
      }
    }
  }
}

async function readUserCodexConflicts(homeDir: string): Promise<{ path: string; key: string } | undefined> {
  const configPath = path.join(homeDir, ".codex", "config.toml");
  const text = await readTextIfExists(configPath);
  if (!text) {
    return undefined;
  }
  try {
    const parsed = parseToml(text) as Record<string, unknown>;
    if (typeof parsed.sandbox_mode === "string") {
      return { path: configPath, key: "sandbox_mode" };
    }
    if (typeof parsed.default_permissions === "string" && parsed.default_permissions !== "rigswap") {
      return { path: configPath, key: "default_permissions" };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function rewritePlannedToolNames(files: PlannedFile[]): PlannedFile[] {
  return files.map((file) => {
    if (!isRewritableToolFile(file.path)) {
      return file;
    }
    const rewritten = rewriteToolNames(file.content, file.target);
    if (rewritten.rewritten === 0) {
      return file;
    }
    return { ...file, content: rewritten.text };
  });
}

async function retargetToolFindings(scan: ScanResult, targets: TargetId[]): Promise<ScanResult["findings"]> {
  const retained = scan.findings.filter((finding) => finding.id !== "harness-tool-name");
  const relinted = await lintProject(scan.ir, { targets });
  return [...retained, ...relinted.filter((finding) => finding.id === "harness-tool-name")];
}

function emptyPermissions(): PermissionSet {
  return { allow: [], ask: [], deny: [] };
}

function permissionCount(permissions: PermissionSet | undefined): number {
  if (!permissions) {
    return 0;
  }
  return permissions.allow.length + permissions.ask.length + permissions.deny.length;
}

function scopedPermissionRules(ir: ProjectIR): Array<{ rule: PermissionRule; scope: PathScope }> {
  if (ir.scope === "all") {
    const repo = ir.repoPermissions ?? emptyPermissions();
    const global = ir.globalPermissions ?? emptyPermissions();
    if (permissionCount(repo) + permissionCount(global) === 0) {
      return permissionRules(ir.permissions).map((rule) => ({ rule, scope: "project" as const }));
    }
    return [
      ...permissionRules(repo).map((rule) => ({ rule, scope: "project" as const })),
      ...permissionRules(global).map((rule) => ({ rule, scope: "user" as const })),
    ];
  }
  const scope: PathScope = ir.scope === "global" ? "user" : "project";
  return permissionRules(ir.permissions).map((rule) => ({ rule, scope }));
}

function requireEmittedDenies(
  results: EnforcementResult[],
  files: PlannedFile[],
  ir: ProjectIR,
): EnforcementResult[] {
  return results.map((item) => {
    if (item.effect !== "deny" || item.status !== "ENFORCED") {
      return item;
    }
    if (denyWasEmitted(item, files, ir)) {
      return item;
    }
    return {
      ...item,
      status: "UNENFORCED",
      note: "No deny entry was written to the target config.",
    };
  });
}

function reclassifyV1Webfetch(
  results: EnforcementResult[],
  files: PlannedFile[],
  version: "v1" | "v2",
): EnforcementResult[] {
  if (version !== "v1") {
    return results;
  }
  return results.map((item) => {
    if (item.target !== "opencode") {
      return item;
    }
    const parsed = parsePermissionRule(item.rule, item.effect);
    if ((parsed.tool !== "WebFetch" && parsed.tool !== "webfetch") || !parsed.pattern || parsed.pattern === "*") {
      return item;
    }
    const written = writtenWebfetchAction(files);
    if (item.effect === "deny" && written === "deny") {
      return {
        ...item,
        status: "PARTIAL",
        unblocked: [],
        note: "OpenCode V1 webfetch accepts only a single action, so this domain deny is broadened to webfetch deny.",
      };
    }
    if (item.effect === "deny" && written === "allow") {
      return {
        ...item,
        status: "UNENFORCED",
        note: "existing webfetch: allow kept; V1 can't express a domain deny",
      };
    }
    if (item.effect === "deny") {
      return {
        ...item,
        status: "UNENFORCED",
        note: "OpenCode V1 webfetch cannot express a domain-specific rule without emitting an invalid object.",
      };
    }
    return item;
  });
}

function writtenWebfetchAction(files: PlannedFile[]): string | undefined {
  for (const file of files) {
    if (!file.path.endsWith("opencode.json") && path.basename(file.path) !== "opencode.json") {
      continue;
    }
    try {
      const parsed = JSON.parse(file.content) as {
        permission?: { webfetch?: unknown };
        permissions?: Array<{ action?: string; effect?: string }>;
      };
      if (typeof parsed.permission?.webfetch === "string") {
        return parsed.permission.webfetch;
      }
      const deny = parsed.permissions?.find((rule) => rule.action === "webfetch" && rule.effect === "deny");
      if (deny) {
        return "deny";
      }
      const allow = parsed.permissions?.find((rule) => rule.action === "webfetch" && rule.effect === "allow");
      if (allow) {
        return "allow";
      }
    } catch {
      // Planned JSON is produced by rigswap.
    }
  }
  return undefined;
}

export function denyWasEmitted(item: EnforcementResult, files: PlannedFile[], ir: ProjectIR): boolean {
  const scope = scopeForRule(item.rule, ir);
  const parsed = parsePermissionRule(item.rule, "deny");
  const haystack = files
    .filter((file) => fileBelongsToTarget(file, item.target))
    .map((file) => file.content)
    .join("\n");
  if (!haystack) {
    return false;
  }
  if (item.target === "opencode") {
    if ((parsed.tool === "WebFetch" || parsed.tool === "webfetch") && /"webfetch"\s*:\s*"deny"/.test(haystack)) {
      return true;
    }
    const mapped = mapOpenCodeRules(parsed, scope).filter((rule) => rule.effect === "deny");
    if (mapped.length === 0) {
      return false;
    }
    return mapped.every((rule) => haystack.includes(rule.resource) && /deny/.test(haystack));
  }
  if (item.target === "codex") {
    if (parsed.tool === "Read" || parsed.tool === "Edit" || parsed.tool === "Write") {
      if (!parsed.pattern) {
        return false;
      }
      const mapped = codexFilesystemPaths(parsed.pattern, scope);
      const paths = [...mapped.absolute, ...mapped.workspace];
      return paths.length > 0 && paths.every((entry) => haystack.includes(entry) && haystack.includes("deny"));
    }
    return /forbidden/.test(haystack);
  }
  return /deny/.test(haystack);
}

function scopeForRule(rule: string, ir: ProjectIR): PathScope {
  if (ir.scope === "global") {
    return "user";
  }
  if (ir.scope === "all" && (ir.globalPermissions?.deny.includes(rule) || ir.globalPermissions?.ask.includes(rule) || ir.globalPermissions?.allow.includes(rule))) {
    if (!(ir.repoPermissions?.deny.includes(rule) || ir.repoPermissions?.ask.includes(rule) || ir.repoPermissions?.allow.includes(rule))) {
      return "user";
    }
  }
  return "project";
}

function fileBelongsToTarget(file: PlannedFile, target: string): boolean {
  if (file.target === target) {
    return true;
  }
  if (target === "opencode") {
    return file.path.includes("opencode") || file.path.includes(".opencode/");
  }
  if (target === "codex") {
    return file.path.includes(".codex") || file.path.includes("codex");
  }
  return file.path.includes(target);
}
