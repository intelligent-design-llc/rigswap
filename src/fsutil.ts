import { createHash } from "node:crypto";
import {
  access,
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readTextIfExists(filePath: string): Promise<string | undefined> {
  if (!(await pathExists(filePath))) {
    return undefined;
  }
  return normalizeText(await readFile(filePath, "utf8"));
}

export async function readBytesIfExists(filePath: string): Promise<Buffer | undefined> {
  if (!(await pathExists(filePath))) {
    return undefined;
  }
  return readFile(filePath);
}

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".wasm",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp3",
  ".mp4",
  ".bin",
]);

export function isBinaryPath(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  if (buffer.includes(0)) {
    return true;
  }
  const decoded = buffer.toString("utf8");
  return Buffer.from(decoded, "utf8").compare(buffer) !== 0;
}

export async function readSkillAsset(
  filePath: string,
): Promise<{ encoding: "utf8" | "binary"; content: string }> {
  const bytes = await readFile(filePath);
  if (isBinaryPath(filePath) || isBinaryBuffer(bytes)) {
    return { encoding: "binary", content: bytes.toString("base64") };
  }
  return { encoding: "utf8", content: normalizeText(bytes.toString("utf8")) };
}

export function plannedFileBytes(file: { encoding: "utf8" | "binary"; content: string }): Buffer {
  return file.encoding === "binary" ? Buffer.from(file.content, "base64") : Buffer.from(normalizeText(file.content), "utf8");
}

export function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export async function readJsonIfExists(filePath: string): Promise<unknown | undefined> {
  const text = await readTextIfExists(filePath);
  if (text === undefined) {
    return undefined;
  }
  return JSON.parse(text) as unknown;
}

export async function ensureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true });
}

export async function writeText(filePath: string, content: string, mode?: number): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await writeFile(filePath, normalizeText(content), "utf8");
  if (mode !== undefined) {
    await chmod(filePath, mode);
  }
}

export async function writeBytes(filePath: string, content: Buffer, mode?: number): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await writeFile(filePath, content);
  if (mode !== undefined) {
    await chmod(filePath, mode);
  }
}

export async function writePlannedFile(
  filePath: string,
  file: { encoding: "utf8" | "binary"; content: string },
  mode?: number,
): Promise<void> {
  if (file.encoding === "binary") {
    await writeBytes(filePath, Buffer.from(file.content, "base64"), mode);
    return;
  }
  await writeText(filePath, file.content, mode);
}

export async function missingAncestors(root: string, targetPath: string): Promise<string[]> {
  const resolvedRoot = path.resolve(root);
  const missing: string[] = [];
  let current = path.resolve(path.dirname(targetPath));
  while (current.startsWith(resolvedRoot) && current !== resolvedRoot) {
    if (await pathExists(current)) {
      break;
    }
    missing.push(current);
    current = path.dirname(current);
  }
  return missing;
}

export async function removeEmptyDir(dirPath: string): Promise<boolean> {
  if (!(await pathExists(dirPath))) {
    return false;
  }
  try {
    const entries = await readdir(dirPath);
    if (entries.length > 0) {
      return false;
    }
    await rmdir(dirPath);
    return true;
  } catch {
    return false;
  }
}

export async function listFilesRecursive(dirPath: string): Promise<string[]> {
  if (!(await pathExists(dirPath))) {
    return [];
  }
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files.sort();
}

export async function listDirs(dirPath: string): Promise<string[]> {
  if (!(await pathExists(dirPath))) {
    return [];
  }
  const entries = await readdir(dirPath, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

export async function listMarkdownFiles(dirPath: string): Promise<string[]> {
  return listFilesBySuffix(dirPath, [".md"]);
}

export async function listFilesBySuffix(dirPath: string, suffixes: string[]): Promise<string[]> {
  if (!(await pathExists(dirPath))) {
    return [];
  }
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesBySuffix(full, suffixes)));
    } else if (entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix))) {
      files.push(full);
    }
  }
  return files.sort();
}

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function toPosix(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

export function relativePosix(root: string, filePath: string): string {
  return toPosix(path.relative(root, filePath));
}

export async function copyFileEnsuringDir(from: string, to: string): Promise<void> {
  await ensureDir(path.dirname(to));
  await copyFile(from, to);
}

export async function removeIfExists(filePath: string): Promise<void> {
  if (await pathExists(filePath)) {
    await rm(filePath, { recursive: true, force: true });
  }
}

export async function isDirectory(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}

export const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  ".rigswap",
  ".opencode",
  ".codex",
  ".agents",
  ".cursor",
  ".windsurf",
]);
