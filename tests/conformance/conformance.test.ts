import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const suiteDir = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.RIGSWAP_CONFORMANCE === "1";

describe.skipIf(!enabled)("conformance", () => {
  it("passes against the built or installed CLI", () => {
    const result = spawnSync(process.execPath, [path.join(suiteDir, "run.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        RIGSWAP: process.env.RIGSWAP ?? path.resolve("dist/cli.js"),
      },
      maxBuffer: 20 * 1024 * 1024,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  }, 900_000);
});
