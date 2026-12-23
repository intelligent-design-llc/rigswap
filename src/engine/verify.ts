import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { parseFrontmatter } from "../frontmatter.js";
import { listFilesRecursive, pathExists, readTextIfExists } from "../fsutil.js";
import { findSecretsInText, looksLikeSecretValue } from "../secrets.js";
import type { LintFinding } from "../types.js";

export interface VerifyResult {
  ok: boolean;
  findings: LintFinding[];
}

const GENERATED_CANDIDATES = [
  "AGENTS.md",
  "opencode.json",
  ".codex/config.toml",
  "litellm-config.yaml",
  "llama-swap.yaml",
];

export async function verifyProject(root: string): Promise<VerifyResult> {
  const findings: LintFinding[] = [];
  const resolved = path.resolve(root);

  for (const relative of GENERATED_CANDIDATES) {
    const filePath = path.join(resolved, relative);
    if (!(await pathExists(filePath))) {
      continue;
    }
    const text = (await readTextIfExists(filePath)) ?? "";
    findings.push(...validateFile(relative, text));
    findings.push(...secretLeaks(relative, text));
  }

  const generatedDirs = [
    path.join(resolved, ".opencode"),
    path.join(resolved, ".agents"),
  ];
  for (const dir of generatedDirs) {
    for (const file of await listFilesRecursive(dir)) {
      const relative = path.relative(resolved, file);
      const text = (await readTextIfExists(file)) ?? "";
      if (file.endsWith(".md")) {
        const parsed = parseFrontmatter(text);
        if (parsed.error) {
          findings.push({
            id: "invalid-frontmatter",
            severity: "error",
            path: relative,
            message: parsed.error,
          });
        }
      }
      if (file.endsWith(".json")) {
        findings.push(...validateFile(relative, text));
      }
      findings.push(...secretLeaks(relative, text));
    }
  }

  const ok = findings.every((finding) => finding.severity !== "error");
  return { ok, findings };
}

function validateFile(relative: string, text: string): LintFinding[] {
  try {
    if (relative.endsWith(".json")) {
      JSON.parse(text);
    } else if (relative.endsWith(".toml")) {
      parseToml(text);
    } else if (relative.endsWith(".yaml") || relative.endsWith(".yml")) {
      parseYaml(text);
    }
    return [];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [
      {
        id: "invalid-generated-file",
        severity: "error",
        path: relative,
        message: `Generated file failed to parse: ${message}`,
      },
    ];
  }
}

function secretLeaks(relative: string, text: string): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const hit of findSecretsInText(relative, text)) {
    findings.push({
      id: "secret-leak",
      severity: "error",
      path: relative,
      message: `Plaintext secret leaked into emitted file: ${hit.redacted}`,
      hint: hit.hint,
    });
  }
  if (/"apiKey"\s*:\s*"(?!\{env:)[^"]+"/i.test(text) && looksLikeSecretValue(text)) {
    findings.push({
      id: "secret-leak",
      severity: "error",
      path: relative,
      message: "Emitted config appears to contain a literal API key.",
    });
  }
  return findings;
}
