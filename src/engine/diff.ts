import { createTwoFilesPatch } from "diff";
import { readTextIfExists } from "../fsutil.js";
import type { MigrationPlan } from "../types.js";

export interface FileDiff {
  path: string;
  status: "create" | "update" | "unchanged";
  patch: string;
}

export async function diffPlan(plan: MigrationPlan): Promise<FileDiff[]> {
  const diffs: FileDiff[] = [];
  for (const file of plan.files) {
    const current = (await readTextIfExists(file.absolutePath)) ?? "";
    if (current === file.content) {
      diffs.push({ path: file.path, status: "unchanged", patch: "" });
      continue;
    }
    const patch = createTwoFilesPatch(
      current ? `a/${file.path}` : "/dev/null",
      `b/${file.path}`,
      current,
      file.content,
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
