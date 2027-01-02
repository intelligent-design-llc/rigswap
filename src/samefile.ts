import { realpath, stat } from "node:fs/promises";
import path from "node:path";

export function isCaseInsensitiveFs(): boolean {
  return process.platform === "win32" || process.platform === "darwin";
}

export async function pathsReferToSameFile(left: string, right: string): Promise<boolean> {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (resolvedLeft === resolvedRight) {
    return true;
  }
  if (isCaseInsensitiveFs() && resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()) {
    return true;
  }

  const [leftStat, rightStat] = await Promise.all([statIfExists(resolvedLeft), statIfExists(resolvedRight)]);
  if (leftStat && rightStat && leftStat.ino !== 0 && leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino) {
    return true;
  }

  const [leftReal, rightReal] = await Promise.all([realpathIfExists(resolvedLeft), realpathIfExists(resolvedRight)]);
  if (leftReal && rightReal) {
    if (leftReal === rightReal) {
      return true;
    }
    if (isCaseInsensitiveFs() && leftReal.toLowerCase() === rightReal.toLowerCase()) {
      return true;
    }
  }
  return false;
}

export async function targetCollidesWithProtected(
  targetPath: string,
  protectedPaths: string[],
): Promise<boolean> {
  for (const protectedPath of protectedPaths) {
    if (await pathsReferToSameFile(targetPath, protectedPath)) {
      return true;
    }
  }
  return false;
}

async function statIfExists(filePath: string): Promise<{ dev: number; ino: number } | undefined> {
  try {
    const info = await stat(filePath);
    return { dev: info.dev, ino: info.ino };
  } catch {
    return undefined;
  }
}

async function realpathIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await realpath(filePath);
  } catch {
    return undefined;
  }
}
