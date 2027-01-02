import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { chmod, cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const fixturesRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

export async function copyFixture(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `rigswap-${name}-`));
  await cp(path.join(fixturesRoot, name), dir, { recursive: true });
  return dir;
}

export async function cleanupDir(dir: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

export async function packageVersion(): Promise<string> {
  const pkg = JSON.parse(await readFile(path.join(process.cwd(), "package.json"), "utf8")) as { version: string };
  return pkg.version;
}

export async function runNpm(
  args: string[],
  options: { cwd?: string; timeout?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    ...options,
    windowsHide: true,
    ...(process.platform === "win32" ? { shell: true } : {}),
  });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
}

export async function writeFakeBinary(
  dir: string,
  name: string,
  version: string,
  acceptDebug = false,
): Promise<void> {
  const body = `const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
${acceptDebug ? 'if (args[0] === "debug" && args[1] === "config") { console.log("{\\"ok\\":true}"); process.exit(0); }' : ""}
console.error("unexpected " + args.join(" "));
process.exit(1);
`;
  if (process.platform === "win32") {
    const script = path.join(dir, `${name}.js`);
    await writeFile(script, body);
    await writeFile(path.join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0${name}.js" %*\r\n`);
    return;
  }
  const file = path.join(dir, name);
  await writeFile(file, `#!${process.execPath}\n${body}`);
  await chmod(file, 0o755);
}
