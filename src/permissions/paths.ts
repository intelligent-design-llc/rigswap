export type PathEffect = "allow" | "ask" | "deny";
export type PathScope = "project" | "user";

export interface ResolvedClaudePath {
  kind: "workspace" | "absolute" | "home" | "invalid";
  anchored: boolean;
  pattern: string;
  reason?: string;
}

export function resolveClaudePath(pattern: string, scope: PathScope = "project"): ResolvedClaudePath {
  const trimmed = pattern.trim().replace(/\\/g, "/");
  if (!trimmed) {
    return { kind: "invalid", anchored: true, pattern: "", reason: "Empty path pattern." };
  }
  if (trimmed.startsWith("//")) {
    const absolute = normalizePosix(trimmed.slice(2));
    if (!absolute || absolute.includes("..")) {
      return { kind: "invalid", anchored: true, pattern: trimmed, reason: "Absolute path could not be normalized." };
    }
    return { kind: "absolute", anchored: true, pattern: `/${absolute}` };
  }
  if (trimmed.startsWith("~/")) {
    return { kind: "home", anchored: true, pattern: trimmed };
  }
  if (trimmed.startsWith("/")) {
    const relative = normalizePosix(trimmed.slice(1));
    if (!relative || relative.startsWith("..")) {
      return { kind: "invalid", anchored: true, pattern: trimmed, reason: "Settings-root path escapes its anchor." };
    }
    if (scope === "user") {
      return { kind: "home", anchored: true, pattern: `~/.claude/${relative}` };
    }
    return { kind: "workspace", anchored: true, pattern: relative };
  }
  const relative = normalizePosix(trimmed.replace(/^\.\//, ""));
  if (!relative || relative.startsWith("..")) {
    return { kind: "invalid", anchored: false, pattern: trimmed, reason: "Path escapes the project root." };
  }
  return { kind: "workspace", anchored: isAnchoredWorkspacePattern(relative), pattern: relative };
}

export function claudePathMatches(
  pattern: string,
  sample: string,
  options: { effect?: PathEffect; scope?: PathScope } = {},
): boolean {
  const resolved = resolveClaudePath(pattern, options.scope ?? "project");
  if (resolved.kind === "invalid") {
    return false;
  }
  const value = sample.replace(/\\/g, "/").replace(/^\.\//, "");
  if (resolved.kind === "absolute") {
    return globMatch(resolved.pattern, value.startsWith("/") ? value : `/${value}`);
  }
  if (resolved.kind === "home") {
    return globMatch(resolved.pattern, value) || globMatch(resolved.pattern.replace(/^~\//, ""), value.replace(/^~\//, ""));
  }
  if (value.startsWith("/") || value.startsWith("~/")) {
    return false;
  }
  const candidates = expandGitignore(resolved, options.effect ?? "deny");
  return candidates.some(
    (candidate) =>
      globMatch(candidate, value) || (!resolved.anchored && !candidate.includes("/") && basename(value) === candidate),
  );
}

export function openCodePathResources(pattern: string, effect: PathEffect, scope: PathScope = "project"): string[] {
  const resolved = resolveClaudePath(pattern, scope);
  if (resolved.kind !== "workspace") {
    return [];
  }
  return unique(expandGitignore(resolved, effect));
}

export function codexFilesystemPaths(
  pattern: string,
  scope: PathScope = "project",
): { absolute: string[]; workspace: string[]; skipped?: string } {
  const resolved = resolveClaudePath(pattern, scope);
  if (resolved.kind === "invalid") {
    return { absolute: [], workspace: [], skipped: resolved.reason ?? "Path cannot be mapped safely." };
  }
  if (resolved.kind === "home") {
    return { absolute: [], workspace: [resolved.pattern] };
  }
  if (resolved.kind === "absolute") {
    return { absolute: [resolved.pattern], workspace: [] };
  }
  return { absolute: [], workspace: unique(expandGitignore(resolved, "deny")) };
}

export function pathMatchMatrix(pattern: string, effect: PathEffect = "deny", scope: PathScope = "project"): string[] {
  const resolved = resolveClaudePath(pattern, scope);
  if (resolved.kind === "home") {
    const expanded = resolved.pattern.replace(/\/\*\*$/, "/id_rsa").replace(/\*\*/g, "id_rsa").replace(/\*/g, "x");
    return unique([
      expanded,
      resolved.pattern.replace(/\/\*\*$/, "/id_rsa"),
      "~/.ssh/id_rsa",
      "~/.claude/src/s",
      ".env",
      "src/s",
      "nested/.env",
    ]);
  }
  const base = resolved.pattern.replace(/\/\*\*$/, "").replace(/^\*\*\//, "") || "file";
  const leaf = base.includes("/") ? base.slice(base.lastIndexOf("/") + 1) : base;
  const samples = [
    resolved.pattern.replace(/\*\*/g, "nested/file").replace(/\*/g, "x"),
    leaf,
    "src/s",
    ".env",
    "secrets/key.txt",
    "/etc/shadow",
  ];
  if (!resolved.anchored) {
    samples.push(`nested/${leaf}`, `vendor/${base}`, `vendor/${base}/file`, "nested/.env", "vendor/secrets/key.txt");
  }
  return unique(samples);
}

function isAnchoredWorkspacePattern(pattern: string): boolean {
  return pattern.includes("/") && !pattern.startsWith("**/");
}

function expandGitignore(resolved: ResolvedClaudePath, effect: PathEffect): string[] {
  const pattern = resolved.pattern;
  const forms = [pattern];
  if (pattern.startsWith("**/")) {
    const rootForm = pattern.slice(3);
    if (rootForm) {
      forms.unshift(rootForm);
    }
  }
  if (!resolved.anchored && !pattern.startsWith("**/")) {
    forms.push(`**/${pattern}`);
  }
  if ((effect === "deny" || effect === "ask") && pattern.endsWith("/**") && !pattern.startsWith("**/")) {
    forms.push(`**/${pattern}`);
  }
  return unique(forms);
}

function normalizePosix(value: string): string | undefined {
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      if (parts.length === 0) {
        return undefined;
      }
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function basename(value: string): string {
  const parts = value.split("/").filter(Boolean);
  return parts.at(-1) ?? value;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
