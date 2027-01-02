import { realpath } from "node:fs/promises";
import path from "node:path";

/** Filename / directory segment: no separators, `..`, or NUL. */
export const SAFE_PATH_SEGMENT_PATTERN = "^(?!\\.\\.?$)(?!.*\\.\\.)[^/\\\\\\u0000]+$";

export const SAFE_PATH_SEGMENT_RE = new RegExp(SAFE_PATH_SEGMENT_PATTERN);

export const NPM_PACKAGE_NAME_RE =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

export function isSafePathSegment(value: string): boolean {
  if (!value || value === "." || value === "..") {
    return false;
  }
  if (value.includes("\0") || value.includes("/") || value.includes("\\") || value.includes("..")) {
    return false;
  }
  return SAFE_PATH_SEGMENT_RE.test(value);
}

export function assertSafePathSegment(value: string, label: string): string {
  if (!isSafePathSegment(value)) {
    throw new Error(
      `Refusing unsafe ${label} ${JSON.stringify(value)}. Use a single path segment without "/", "\\", "..", or null bytes.`,
    );
  }
  return value;
}

export function toSafePathSegment(value: string, fallback = "unnamed"): string {
  const cleaned = value
    .replace(/\0/g, "")
    .replace(/[\\/]+/g, "-")
    .replace(/\.\./g, "")
    .replace(/^\.+/, "")
    .trim();
  return isSafePathSegment(cleaned) ? cleaned : fallback;
}

export function assertSafeEmittedName(value: string, label: string): string {
  if (!value || value.includes("\0") || value.includes("\\") || path.isAbsolute(value)) {
    throw new Error(
      `Refusing unsafe ${label} ${JSON.stringify(value)}. Names used as filenames cannot contain "\\", null bytes, or absolute paths.`,
    );
  }
  const parts = value.split("/").filter((part) => part.length > 0);
  if (parts.length === 0 || parts.some((part) => part === "." || part === ".." || part.includes("\0"))) {
    throw new Error(
      `Refusing unsafe ${label} ${JSON.stringify(value)}. Path traversal segments are not allowed.`,
    );
  }
  return parts.join("/");
}

export function isSafeRelativeAssetPath(value: string): boolean {
  if (!value || value.includes("\0") || path.isAbsolute(value)) {
    return false;
  }
  const parts = value.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.length > 0 && parts.every((part) => isSafePathSegment(part));
}

export function assertSafeRelativeAssetPath(value: string, label: string): string {
  if (!isSafeRelativeAssetPath(value)) {
    throw new Error(
      `Refusing unsafe ${label} ${JSON.stringify(value)}. Asset paths must stay inside the skill directory.`,
    );
  }
  return value.replace(/\\/g, "/");
}

export function isPathInsideRoot(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function assertPathInsideRoot(root: string, target: string, label: string): string {
  const resolved = path.resolve(target);
  if (!isPathInsideRoot(root, resolved)) {
    throw new Error(
      `Refusing ${label} outside the allowed root: ${resolved} is not inside ${path.resolve(root)}.`,
    );
  }
  return resolved;
}

export async function assertRealPathInsideRoot(root: string, target: string, label: string): Promise<string> {
  const resolved = assertPathInsideRoot(root, target, label);
  const resolvedRoot = await realpath(root).catch(() => path.resolve(root));
  let current = resolved;
  while (true) {
    try {
      const real = await realpath(current);
      if (!isPathInsideRoot(resolvedRoot, real)) {
        throw new Error(
          `Refusing ${label} outside the allowed root: ${real} resolves outside ${resolvedRoot} through a symlink.`,
        );
      }
      return resolved;
    } catch (error) {
      if (error instanceof Error && /outside the allowed root/.test(error.message)) {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      current = parent;
    }
  }
}

export function isSafeNpmPackageName(name: string): boolean {
  if (!name || name.includes("..") || name.includes("\\") || name.includes("\0")) {
    return false;
  }
  if (name.startsWith(".") || name.includes("/.") || name.endsWith("/")) {
    return false;
  }
  return NPM_PACKAGE_NAME_RE.test(name);
}

export function assertSafeNpmPackageName(name: string): string {
  if (!isSafeNpmPackageName(name)) {
    throw new Error(
      `Refusing unsafe npm package name ${JSON.stringify(name)}. Use a strict npm package name with no ".." segments.`,
    );
  }
  return name;
}

export function assertSafeNpmSubpath(subpath: string): string {
  if (!subpath || subpath.includes("\0") || path.isAbsolute(subpath)) {
    throw new Error(`Refusing unsafe npm subpath ${JSON.stringify(subpath)}.`);
  }
  const parts = subpath.split(/[\\/]/).filter((part) => part.length > 0);
  if (parts.length === 0 || parts.some((part) => part === "." || part === ".." || part.includes("\0"))) {
    throw new Error(
      `Refusing npm subpath ${JSON.stringify(subpath)} because it escapes the package directory.`,
    );
  }
  return parts.join("/");
}
