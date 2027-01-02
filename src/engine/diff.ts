import { createTwoFilesPatch } from "diff";
import { plannedFileBytes, readBytesIfExists } from "../fsutil.js";
import type { MigrationPlan } from "../types.js";

export interface FileDiff {
  path: string;
  status: "create" | "update" | "unchanged";
  patch: string;
}

export async function diffPlan(plan: MigrationPlan): Promise<FileDiff[]> {
  const diffs: FileDiff[] = [];
  for (const file of plan.files) {
    const currentBytes = await readBytesIfExists(file.absolutePath);
    const nextBytes = plannedFileBytes(file);
    if (currentBytes && currentBytes.equals(nextBytes)) {
      diffs.push({ path: file.path, status: "unchanged", patch: "" });
      continue;
    }
    const current = file.encoding === "binary" ? (currentBytes ? `<binary ${currentBytes.length} bytes>` : "") : (currentBytes?.toString("utf8") ?? "");
    const next = file.encoding === "binary" ? `<binary ${nextBytes.length} bytes>` : file.content;
    const patch = createTwoFilesPatch(
      current ? `a/${file.path}` : "/dev/null",
      `b/${file.path}`,
      current,
      next,
      "",
      "",
      { context: 3 },
    );
    diffs.push({
      path: file.path,
      status: current ? "update" : "create",
      patch,
    });
  }
  return diffs;
}
