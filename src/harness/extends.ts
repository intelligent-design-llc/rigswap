import { createHash } from "node:crypto";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { ensureDir, pathExists, readTextIfExists, writeText } from "../fsutil.js";
import { validateManifestText } from "../schema.js";
import { findSecretsInText } from "../secrets.js";
import type { LintFinding } from "../types.js";
import { STATE_DIR } from "../version.js";
import { parseManifest, type HarnessManifest } from "./manifest.js";

export const MAX_EXTENDS_DEPTH = 8;
export const EXTENDS_FETCH_TIMEOUT_MS = 8_000;

export interface ResolveExtendsOptions {
  root: string;
  manifestPath: string;
  offline?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ResolvedHarness {
  local: HarnessManifest;
  resolved: HarnessManifest;
  localText: string;
  findings: LintFinding[];
  inheritedDeny: string[];
}

interface LoadedPack {
  id: string;
  manifest: HarnessManifest;
  text: string;
}

export async function resolveHarnessManifest(
  localText: string,
  options: ResolveExtendsOptions,
): Promise<ResolvedHarness> {
  const local = parseManifest(localText);
  const findings: LintFinding[] = [];
  const inheritedDeny: string[] = [];
  const stack: string[] = [];
  const resolved = await resolveNode(local, localText, options.manifestPath, options, 0, stack, findings, inheritedDeny);
  if (local.extends) {
    resolved.extends = local.extends;
  }
  warnIfDenyStripped(local, inheritedDeny, findings, options.manifestPath);
  return { local, resolved, localText, findings, inheritedDeny };
}

async function resolveNode(
  manifest: HarnessManifest,
  text: string,
  id: string,
  options: ResolveExtendsOptions,
  depth: number,
  stack: string[],
  findings: LintFinding[],
  inheritedDeny: string[],
): Promise<HarnessManifest> {
  if (depth > MAX_EXTENDS_DEPTH) {
    throw new Error(`extends depth exceeded the limit of ${MAX_EXTENDS_DEPTH} at ${id}.`);
  }
  if (stack.includes(id)) {
    throw new Error(`extends cycle detected: ${[...stack, id].join(" -> ")}`);
  }
  const parents = normalizeExtends(manifest.extends);
  if (parents.length === 0) {
    return cloneManifest(manifest);
  }

  stack.push(id);
  let merged = emptyInherited();
  for (const parentRef of parents) {
    const loaded = await loadParent(parentRef, id, options);
    await validateInheritedPack(loaded, findings);
    const parentResolved = await resolveNode(
      loaded.manifest,
      loaded.text,
      loaded.id,
      options,
      depth + 1,
      stack,
      findings,
      inheritedDeny,
    );
    for (const rule of parentResolved.permissions.deny) {
      if (!inheritedDeny.includes(rule)) inheritedDeny.push(rule);
    }
    merged = mergeManifests(merged, parentResolved);
  }
  stack.pop();
  return mergeManifests(merged, stripExtends(manifest));
}

async function loadParent(
  ref: string,
  fromId: string,
  options: ResolveExtendsOptions,
): Promise<LoadedPack> {
  const resolved = resolveExtendsRef(ref, fromId, options.root);
  if (resolved.kind === "file") {
    const text = await readTextIfExists(resolved.location);
    if (text === undefined) {
      throw new Error(`extends parent not found: ${ref} (${resolved.location})`);
    }
    return packFromText(resolved.location, text);
  }

  if (resolved.kind === "npm-file") {
    const text = await readTextIfExists(resolved.location);
    if (text !== undefined) {
      return packFromText(resolved.location, text);
    }
    if (options.offline) {
      throw new Error(`--offline could not resolve ${ref}; ${resolved.location} is missing.`);
    }
  }

  const cacheKey = resolved.kind === "npm-file" ? resolved.fetchUrl ?? resolved.location : resolved.location;
  const cachePath = cacheFile(options.root, cacheKey);
  if (options.offline) {
    const cached = await readTextIfExists(cachePath);
    if (cached === undefined) {
      throw new Error(`--offline could not resolve ${ref}; no cache entry at ${cachePath}.`);
    }
    return packFromText(resolved.location, cached);
  }

  const fetchUrl = resolved.kind === "npm-file" ? resolved.fetchUrl : resolved.location;
  if (!fetchUrl) {
    throw new Error(`extends parent not found: ${ref} (${resolved.location})`);
  }
  const text = await fetchRemote(fetchUrl, options);
  await ensureDir(path.dirname(cachePath));
  await writeText(cachePath, text);
  return packFromText(fetchUrl, text);
}

function packFromText(id: string, text: string): LoadedPack {
  return { id, manifest: parseManifest(text), text };
}

export function resolveExtendsRef(
  ref: string,
  fromId: string,
  root: string,
): { kind: "file" | "url" | "npm-file"; location: string; fetchUrl?: string } {
  const trimmed = ref.trim();
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    assertSafeRemoteUrl(trimmed);
    return { kind: "url", location: trimmed };
  }
  if (trimmed.startsWith("github:")) {
    return { kind: "url", location: githubToUrl(trimmed) };
  }
  if (trimmed.startsWith("npm:")) {
    return resolveNpmRef(trimmed, root);
  }
  const baseDir = fromId.startsWith("http://") || fromId.startsWith("https://") ? root : path.dirname(fromId);
  return { kind: "file", location: path.resolve(baseDir, trimmed) };
}

export function githubToUrl(ref: string): string {
  const raw = ref.slice("github:".length);
  const match = raw.match(/^([^/]+)\/([^/@:]+)(?:@([^/:]+))?(?:(?::|\/)(.+))?$/);
  if (!match?.[1] || !match[2]) {
    throw new Error(`Invalid GitHub extends ref ${ref}. Use github:owner/repo[@ref][/path] or github:owner/repo[@ref][:path].`);
  }
  const owner = match[1];
  const repo = match[2];
  const gitRef = match[3] ?? "main";
  const filePath = match[4] ?? "rigswap.yaml";
  const base = (process.env.RIGSWAP_GITHUB_RAW_BASE ?? "https://raw.githubusercontent.com").replace(/\/$/, "");
  return `${base}/${owner}/${repo}/${gitRef}/${filePath.replace(/^\/+/, "")}`;
}

export function resolveNpmRef(
  ref: string,
  root: string,
): { kind: "npm-file"; location: string; fetchUrl: string } {
  const raw = ref.slice("npm:".length).trim();
  if (!raw) {
    throw new Error(`Invalid npm extends ref ${ref}. Use npm:<package>[/<subpath.yaml>].`);
  }
  const scoped = raw.startsWith("@");
  const parts = raw.split("/").filter(Boolean);
  let packageName: string;
  let subpath: string;
  if (scoped) {
    if (parts.length < 2) {
      throw new Error(`Invalid npm extends ref ${ref}. Use npm:@scope/name[/<subpath.yaml>].`);
    }
    packageName = `${parts[0]}/${parts[1]}`;
    subpath = parts.slice(2).join("/") || "rigswap.yaml";
  } else {
    packageName = parts[0] ?? "";
    subpath = parts.slice(1).join("/") || "rigswap.yaml";
  }
  if (!packageName) {
    throw new Error(`Invalid npm extends ref ${ref}. Use npm:<package>[/<subpath.yaml>].`);
  }
  const location = path.join(root, "node_modules", ...packageName.split("/"), ...subpath.split("/"));
  const fetchUrl = `https://unpkg.com/${packageName}/${subpath}`;
  return { kind: "npm-file", location, fetchUrl };
}

export function assertSafeRemoteUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid extends URL ${url}.`);
  }
  if (parsed.protocol === "https:") {
    return;
  }
  if (parsed.protocol === "http:" && isLocalHttpHost(parsed.hostname)) {
    return;
  }
  throw new Error(`Refusing insecure extends URL ${url}. Use https://, or http://localhost / http://127.0.0.1 for local fixtures.`);
}

function isLocalHttpHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

async function fetchRemote(url: string, options: ResolveExtendsOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? EXTENDS_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: "follow" });
    if (!response.ok) {
      throw new Error(`Failed to fetch extends parent ${url}: HTTP ${response.status}`);
    }
    return await response.text();
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`Timed out fetching extends parent ${url} after ${timeoutMs}ms.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function cacheFile(root: string, url: string): string {
  const hash = createHash("sha256").update(url).digest("hex");
  return path.join(root, STATE_DIR, "cache", `${hash}.yaml`);
}

function lintInheritedPack(pack: LoadedPack, findings: LintFinding[]): void {
  for (const hit of findSecretsInText(pack.id, pack.text)) {
    findings.push({
      id: "inherited-secret",
      severity: "error",
      path: pack.id,
      message: `Inherited rig contains a plaintext secret: ${hit.redacted}`,
      hint: hit.hint,
    });
  }
  try {
    parseYaml(pack.text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    findings.push({
      id: "inherited-invalid-yaml",
      severity: "error",
      path: pack.id,
      message: `Inherited rig failed to parse: ${message}`,
    });
  }
}

async function validateInheritedPack(pack: LoadedPack, findings: LintFinding[]): Promise<void> {
  lintInheritedPack(pack, findings);
  const schemaFindings = await validateManifestText(pack.text, pack.id);
  for (const finding of schemaFindings) {
    findings.push({
      ...finding,
      id: finding.id === "invalid-manifest-schema" ? "inherited-invalid-schema" : finding.id,
    });
  }
}

function warnIfDenyStripped(
  local: HarnessManifest,
  inheritedDeny: string[],
  findings: LintFinding[],
  manifestPath: string,
): void {
  if (inheritedDeny.length === 0) {
    return;
  }
  const localDeny = new Set(local.permissions.deny);
  const stripped = inheritedDeny.filter((rule) => !localDeny.has(rule) && local.permissions.deny.length >= 0);
  const missing = inheritedDeny.filter((rule) => !local.permissions.deny.includes(rule));
  if (local.permissions.deny.length === 0 && inheritedDeny.length > 0) {
    return;
  }
  if (missing.length > 0 && local.permissions.deny.length > 0) {
    findings.push({
      id: "inherited-deny-stripped",
      severity: "warning",
      path: manifestPath,
      message: `Local rigswap.yaml omitted inherited deny rule(s): ${missing.join(", ")}.`,
      hint: "Keep inherited deny rules unless you intentionally override them.",
    });
  }
  void stripped;
}

export function mergeManifests(base: HarnessManifest, overlay: HarnessManifest): HarnessManifest {
  return {
    version: 1,
    generator: overlay.generator || base.generator,
    sources: overlay.sources.length > 0 ? unique([...base.sources, ...overlay.sources]) : [...base.sources],
    instructions: overlay.instructions.trim() ? overlay.instructions : base.instructions,
    rules: mergeNamed(base.rules, overlay.rules),
    skills: mergeNamed(base.skills, overlay.skills),
    commands: mergeNamed(base.commands, overlay.commands),
    subagents: mergeNamed(base.subagents, overlay.subagents),
    mcp: { servers: { ...base.mcp.servers, ...overlay.mcp.servers } },
    hooks: overlay.hooks.length > 0 ? mergeHooks(base.hooks, overlay.hooks) : [...base.hooks],
    permissions: {
      allow: overlay.permissions.allow.length > 0 ? unique([...base.permissions.allow, ...overlay.permissions.allow]) : [...base.permissions.allow],
      ask: overlay.permissions.ask.length > 0 ? unique([...base.permissions.ask, ...overlay.permissions.ask]) : [...base.permissions.ask],
      deny: overlay.permissions.deny.length > 0 ? [...overlay.permissions.deny] : [...base.permissions.deny],
      ...(overlay.permissions.defaultMode || base.permissions.defaultMode
        ? { defaultMode: overlay.permissions.defaultMode ?? base.permissions.defaultMode }
        : {}),
    },
    models: {
      "local-reasoning": overlay.models["local-reasoning"] || base.models["local-reasoning"],
      "local-coder": overlay.models["local-coder"] || base.models["local-coder"],
      "local-fast": overlay.models["local-fast"] || base.models["local-fast"],
    },
    backend: {
      id: overlay.backend.id || base.backend.id,
      endpoint: overlay.backend.endpoint || base.backend.endpoint,
      apiKeyEnv: overlay.backend.apiKeyEnv || base.backend.apiKeyEnv,
    },
    targets: overlay.targets.length > 0 ? [...overlay.targets] : [...base.targets],
    preset: overlay.preset || base.preset,
    ...(overlay.extends || base.extends ? { extends: overlay.extends ?? base.extends } : {}),
  };
}

function mergeNamed<T extends { name: string }>(base: T[], overlay: T[]): T[] {
  const map = new Map<string, T>();
  for (const item of base) map.set(item.name, item);
  for (const item of overlay) map.set(item.name, item);
  return [...map.values()];
}

function mergeHooks(base: HarnessManifest["hooks"], overlay: HarnessManifest["hooks"]): HarnessManifest["hooks"] {
  const key = (hook: HarnessManifest["hooks"][number]) => `${hook.event}::${hook.matcher ?? ""}`;
  const map = new Map<string, HarnessManifest["hooks"][number]>();
  for (const hook of base) map.set(key(hook), hook);
  for (const hook of overlay) map.set(key(hook), hook);
  return [...map.values()];
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function normalizeExtends(value: HarnessManifest["extends"]): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value.filter(Boolean) : [value];
}

function stripExtends(manifest: HarnessManifest): HarnessManifest {
  const next = cloneManifest(manifest);
  delete next.extends;
  return next;
}

function cloneManifest(manifest: HarnessManifest): HarnessManifest {
  return parseManifest(JSON.stringify(manifest));
}

function emptyInherited(): HarnessManifest {
  return parseManifest("version: 1\n");
}

export async function parentExists(filePath: string): Promise<boolean> {
  return pathExists(filePath);
}
