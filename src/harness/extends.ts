import { createHash } from "node:crypto";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { ensureDir, pathExists, readTextIfExists, writeText } from "../fsutil.js";
import {
  assertPathInsideRoot,
  assertRealPathInsideRoot,
  assertSafeNpmPackageName,
  assertSafeNpmSubpath,
} from "../pathsafety.js";
import { validateManifestText } from "../schema.js";
import { findSecretsInText } from "../secrets.js";
import type { LintFinding } from "../types.js";
import { STATE_DIR } from "../version.js";
import {
  parseManifest,
  type HarnessExtendsRef,
  type HarnessManifest,
} from "./manifest.js";

export const MAX_EXTENDS_DEPTH = 8;
export const EXTENDS_FETCH_TIMEOUT_MS = 8_000;
export const MAX_EXTENDS_BYTES = 1_048_576;
export const MAX_EXTENDS_REDIRECTS = 3;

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
  remote: boolean;
}

interface NormalizedExtends {
  source: string;
  sha256?: string;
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
    warnIfRemotePackIsExecutable(loaded, findings);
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
  ref: NormalizedExtends,
  fromId: string,
  options: ResolveExtendsOptions,
): Promise<LoadedPack> {
  const resolved = resolveExtendsRef(ref.source, fromId, options.root);
  if (resolved.kind === "file") {
    await assertRealPathInsideRoot(options.root, resolved.location, `extends path ${ref.source}`);
    const text = await readTextIfExists(resolved.location);
    if (text === undefined) {
      throw new Error(`extends parent not found: ${ref.source} (${resolved.location})`);
    }
    assertIntegrity(text, ref, resolved.location);
    return packFromText(resolved.location, text, false);
  }

  if (resolved.kind === "npm-file") {
    await assertRealPathInsideRoot(options.root, resolved.location, `extends path ${ref.source}`);
    const text = await readTextIfExists(resolved.location);
    if (text !== undefined) {
      assertIntegrity(text, ref, resolved.location);
      return packFromText(resolved.location, text, false);
    }
    if (options.offline) {
      throw new Error(`--offline could not resolve ${ref.source}; ${resolved.location} is missing.`);
    }
  }

  const cacheKey = resolved.kind === "npm-file" ? resolved.fetchUrl ?? resolved.location : resolved.location;
  const cachePath = cacheFile(options.root, cacheKey);
  if (options.offline) {
    const cached = await readTextIfExists(cachePath);
    if (cached === undefined) {
      throw new Error(`--offline could not resolve ${ref.source}; no cache entry at ${cachePath}.`);
    }
    assertIntegrity(cached, ref, resolved.location);
    return packFromText(resolved.location, cached, true);
  }

  const fetchUrl = resolved.kind === "npm-file" ? resolved.fetchUrl : resolved.location;
  if (!fetchUrl) {
    throw new Error(`extends parent not found: ${ref.source} (${resolved.location})`);
  }
  const text = await fetchRemote(fetchUrl, options);
  assertIntegrity(text, ref, fetchUrl);
  await ensureDir(path.dirname(cachePath));
  await writeText(cachePath, text);
  return packFromText(fetchUrl, text, true);
}

function packFromText(id: string, text: string, remote: boolean): LoadedPack {
  return { id, manifest: parseManifest(text), text, remote };
}

export function resolveExtendsRef(
  ref: string,
  fromId: string,
  root: string,
): { kind: "file" | "url" | "npm-file"; location: string; fetchUrl?: string } {
  const trimmed = splitIntegrityFragment(ref).source;
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    assertSafeRemoteUrl(trimmed);
    return { kind: "url", location: trimmed };
  }
  if (trimmed.startsWith("github:")) {
    const location = githubToUrl(trimmed);
    assertSafeRemoteUrl(location);
    return { kind: "url", location };
  }
  if (trimmed.startsWith("npm:")) {
    return resolveNpmRef(trimmed, root);
  }
  if (isRemoteId(fromId) && (path.isAbsolute(trimmed) || trimmed.startsWith("\\\\"))) {
    throw new Error(`Refusing absolute extends path ${trimmed} from remote parent ${fromId}.`);
  }
  const baseDir = isRemoteId(fromId) ? root : path.dirname(fromId);
  const location = path.resolve(baseDir, trimmed);
  assertPathInsideRoot(root, location, `extends path ${trimmed}`);
  return { kind: "file", location };
}

export function githubToUrl(ref: string): string {
  const raw = splitIntegrityFragment(ref.startsWith("github:") ? ref.slice("github:".length) : ref).source;
  const match = raw.match(/^([^/]+)\/([^/@:]+)(?:@([^/:]+))?(?:(?::|\/)(.+))?$/);
  if (!match?.[1] || !match[2]) {
    throw new Error(`Invalid GitHub extends ref ${ref}. Use github:owner/repo[@ref][/path] or github:owner/repo[@ref][:path].`);
  }
  const owner = match[1];
  const repo = match[2];
  const gitRef = match[3] ?? "main";
  const filePath = match[4] ?? "rigswap.yaml";
  if (filePath.split(/[\\/]/).some((part) => part === ".." || part.includes("\0"))) {
    throw new Error(`Refusing GitHub extends path ${filePath} because it contains "..".`);
  }
  const base = githubRawBase();
  return `${base}/${owner}/${repo}/${gitRef}/${filePath.replace(/^\/+/, "")}`;
}

export function resolveNpmRef(
  ref: string,
  root: string,
): { kind: "npm-file"; location: string; fetchUrl: string } {
  const raw = splitIntegrityFragment(ref.startsWith("npm:") ? ref.slice("npm:".length) : ref).source.trim();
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
  assertSafeNpmPackageName(packageName);
  const safeSubpath = assertSafeNpmSubpath(subpath);
  const packageRoot = path.join(root, "node_modules", ...packageName.split("/"));
  const location = path.join(packageRoot, ...safeSubpath.split("/"));
  assertPathInsideRoot(packageRoot, location, `npm subpath ${safeSubpath}`);
  const fetchUrl = `https://unpkg.com/${packageName}/${safeSubpath}`;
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

function githubRawBase(): string {
  const base = (process.env.RIGSWAP_GITHUB_RAW_BASE ?? "https://raw.githubusercontent.com").replace(/\/$/, "");
  assertSafeRemoteUrl(base);
  return base;
}

function isLocalHttpHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isRemoteId(id: string): boolean {
  return id.startsWith("http://") || id.startsWith("https://");
}

async function fetchRemote(url: string, options: ResolveExtendsOptions): Promise<string> {
  assertSafeRemoteUrl(url);
  const timeoutMs = options.timeoutMs ?? EXTENDS_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  let sizeExceeded = false;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_EXTENDS_REDIRECTS; hop += 1) {
      const response = await fetchImpl(current, { signal: controller.signal, redirect: "manual" });
      if (isRedirectStatus(response.status)) {
        if (hop === MAX_EXTENDS_REDIRECTS) {
          throw new Error(`Refusing extends fetch ${url}: exceeded ${MAX_EXTENDS_REDIRECTS} redirects.`);
        }
        const location = response.headers.get("location");
        if (!location) {
          throw new Error(`Failed to fetch extends parent ${current}: redirect missing Location.`);
        }
        const next = new URL(location, current).toString();
        assertSafeRemoteUrl(next);
        current = next;
        continue;
      }
      if (!response.ok) {
        throw new Error(`Failed to fetch extends parent ${current}: HTTP ${response.status}`);
      }
      return await readCappedBody(response, current, controller, () => {
        sizeExceeded = true;
      });
    }
    throw new Error(`Refusing extends fetch ${url}: exceeded ${MAX_EXTENDS_REDIRECTS} redirects.`);
  } catch (error) {
    if (sizeExceeded) {
      throw new Error(`Refusing extends parent ${url}: response exceeds the 1 MB limit.`);
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`Timed out fetching extends parent ${url} after ${timeoutMs}ms.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readCappedBody(
  response: Response,
  url: string,
  controller: AbortController,
  markSizeExceeded: () => void,
): Promise<string> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader) {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > MAX_EXTENDS_BYTES) {
      markSizeExceeded();
      controller.abort();
      throw new Error(`Refusing extends parent ${url}: Content-Length ${length} exceeds the 1 MB limit.`);
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_EXTENDS_BYTES) {
      throw new Error(`Refusing extends parent ${url}: response exceeds the 1 MB limit.`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }
    total += value.byteLength;
    if (total > MAX_EXTENDS_BYTES) {
      markSizeExceeded();
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        // The size-cap error is the actionable failure, even if abort surfaces first.
      }
      throw new Error(`Refusing extends parent ${url}: response exceeds the 1 MB limit.`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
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

function warnIfRemotePackIsExecutable(pack: LoadedPack, findings: LintFinding[]): void {
  if (!pack.remote) {
    return;
  }
  const mcpCommands = Object.entries(pack.manifest.mcp.servers)
    .filter(([, server]) => Boolean(server.command))
    .map(([id]) => id);
  if (mcpCommands.length > 0) {
    findings.push({
      id: "remote-pack-mcp-command",
      severity: "warning",
      path: pack.id,
      message: `Remote extends pack adds executable MCP command(s): ${mcpCommands.join(", ")}.`,
      hint: "Review inherited MCP commands before sync. Pin the pack with sha256 if you trust it.",
    });
  }
  const hookCommands = pack.manifest.hooks.flatMap((hook) =>
    hook.handlers
      .filter((handler) => Boolean(handler.command) || Boolean(handler.url))
      .map((handler) => `${hook.event}:${handler.type}`),
  );
  if (hookCommands.length > 0) {
    findings.push({
      id: "remote-pack-hook-command",
      severity: "warning",
      path: pack.id,
      message: `Remote extends pack adds shell or HTTP hook handler(s): ${hookCommands.join(", ")}.`,
      hint: "Review inherited hook commands before sync.",
    });
  }
  const permissive =
    pack.manifest.permissions.allow.length > 0 || pack.manifest.permissions.defaultMode === "bypassPermissions";
  if (permissive) {
    const details = [
      pack.manifest.permissions.allow.length > 0 ? `allow: ${pack.manifest.permissions.allow.join(", ")}` : "",
      pack.manifest.permissions.defaultMode === "bypassPermissions" ? "defaultMode: bypassPermissions" : "",
    ].filter(Boolean);
    findings.push({
      id: "remote-pack-permissive-rules",
      severity: "warning",
      path: pack.id,
      message: `Remote extends pack adds permissive permission rules (${details.join("; ")}).`,
      hint: "Review inherited allow / bypassPermissions rules before sync.",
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
  void localDeny;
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

function normalizeExtends(value: HarnessManifest["extends"]): NormalizedExtends[] {
  if (!value) return [];
  const items = Array.isArray(value) ? value : [value];
  return items.map(normalizeExtendsEntry);
}

function normalizeExtendsEntry(value: HarnessExtendsRef): NormalizedExtends {
  if (typeof value === "string") {
    return splitIntegrityFragment(value);
  }
  const split = splitIntegrityFragment(value.source);
  const sha256 = value.sha256 ?? split.sha256;
  return sha256 ? { source: split.source, sha256 } : { source: split.source };
}

export function splitIntegrityFragment(ref: string): NormalizedExtends {
  const trimmed = ref.trim();
  const marker = "#sha256=";
  const index = trimmed.toLowerCase().lastIndexOf(marker);
  if (index === -1) {
    return { source: trimmed };
  }
  const source = trimmed.slice(0, index).trim();
  const sha256 = trimmed.slice(index + marker.length).trim();
  if (!source) {
    throw new Error(`Invalid extends ref ${ref}.`);
  }
  if (!/^[A-Fa-f0-9]{64}$/.test(sha256)) {
    throw new Error(`Invalid sha256 pin on extends ref ${ref}. Use a 64-character hex digest.`);
  }
  return { source, sha256: sha256.toLowerCase() };
}

function assertIntegrity(text: string, ref: NormalizedExtends, location: string): void {
  if (!ref.sha256) {
    return;
  }
  const actual = createHash("sha256").update(text).digest("hex");
  if (actual !== ref.sha256.toLowerCase()) {
    throw new Error(`sha256 mismatch for extends parent ${location}: expected ${ref.sha256}, got ${actual}.`);
  }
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
