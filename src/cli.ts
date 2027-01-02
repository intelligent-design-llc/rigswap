#!/usr/bin/env node
import path from "node:path";
import { Command } from "commander";
import { runDemo } from "./demo.js";
import { diffPlan } from "./engine/diff.js";
import { detectDrift, formatDrift } from "./engine/drift.js";
import { formatDoctor, runDoctor } from "./engine/doctor.js";
import { relocatePlanForGlobal } from "./engine/global-paths.js";
import { initHarness } from "./engine/init.js";
import { formatInspect, inspectHarness } from "./engine/inspect.js";
import { migratePlan } from "./engine/migrate.js";
import { parseBackend, parseFrom, parseOpenCodeVersionFlag, parsePreset, parseScope } from "./engine/options.js";
import { mergeExistingManagedMarkdown, planMigration } from "./engine/plan.js";
import { formatPull, pullHarness } from "./engine/pull.js";
import { rollbackAll, rollbackMigration } from "./engine/rollback.js";
import { scanProject } from "./engine/scan.js";
import { syncHarness } from "./engine/sync.js";
import { startWatch, watchHarness } from "./engine/watch.js";
import { syncWorktrees } from "./engine/worktree.js";
import { verifyProject } from "./engine/verify.js";
import { isDirectory } from "./fsutil.js";
import { summarizeEnforcement } from "./permissions/enforce.js";
import { resolveWorkspace } from "./engine/workspace.js";
import { readSchemaText, writeSchema } from "./schema.js";
import { formatDiffs, formatFindings, formatPlan, formatScan, jsonDump } from "./report.js";
import type { BackendId, OpenCodeVersionRequest, PresetId, Scope } from "./types.js";
import { VERSION } from "./version.js";
import { isInteractiveTty, runWizard } from "./wizard.js";

interface SharedFlags {
  scope?: string;
  json?: boolean;
  target?: string;
  targets?: string;
  backend?: string;
  preset?: string;
  endpoint?: string;
  dryRun?: boolean;
  yes?: boolean;
  strict?: boolean;
  opencodeVersion?: string;
  from?: string;
  global?: boolean;
  home?: string;
  offline?: boolean;
  resolved?: boolean;
  out?: string;
  all?: boolean;
  removeManifest?: boolean;
  pull?: boolean;
  once?: boolean;
  worktrees?: boolean;
  debounce?: string;
  worktree?: string;
  rewriteTools?: boolean;
  force?: boolean;
}

export async function runCli(argv = process.argv): Promise<number> {
  process.exitCode = 0;
  const program = new Command();
  program
    .name("rigswap")
    .description("Unify agent rigs into a portable harness with local model routing.")
    .version(VERSION)
    .exitOverride()
    .showHelpAfterError()
    .addHelpText(
      "after",
      "\nExit codes:\n  0  success\n  1  runtime error, verify failure, or scan found [error]-level lint findings\n  2  invalid CLI usage\n  3  --strict found warnings, or a deny rule is PARTIAL or UNENFORCED\n",
    );

  program
    .command("scan")
    .argument("[path]", "project path", ".")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--from <source>", "auto | all | claude | codex | cursor | windsurf | copilot | cline | continue | goose or CSV", "auto")
    .option("--target <csv>", "lint tool names against these target harnesses")
    .option("--targets <csv>", "alias for --target")
    .option("--json", "print JSON")
    .option("--strict", "exit 3 when warnings are present")
    .addHelpText(
      "after",
      "\nExit codes:\n  0  scan completed with no [error]-level findings\n  1  one or more [error]-level lint findings are present (for example plaintext secrets or invalid JSON)\n  3  --strict and one or more warnings are present\n",
    )
    .action(async (targetPath: string, flags: SharedFlags) => {
      const workspace = workspaceFrom(targetPath, flags);
      const scan = await scanProject(
        workspace.global ? workspace.homeDir : targetPath,
        workspace.global ? "global" : parseScope(flags.scope),
        workspace.homeDir,
        parseFrom(flags.from),
        scanTargets(flags),
      );
      if (flags.json) {
        process.stdout.write(
          jsonDump({
            root: scan.root,
            scope: scan.scope,
            sources: scan.sources,
            from: scan.from,
            score: scan.score,
            artifacts: scan.ir.artifacts,
            findings: scan.findings,
          }),
        );
      } else {
        process.stdout.write(formatScan(scan));
      }
      process.exitCode = exitForFindings(scan.findings, Boolean(flags.strict));
    });

  program
    .command("plan")
    .argument("[path]", "project path", ".")
    .option("--scope <scope>", "repo | global | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--from <source>", "auto | all | claude | codex | cursor | windsurf | copilot | cline | continue | goose or CSV", "auto")
    .option("--target <csv>", "agents-md,opencode,codex,litellm,cursor,aider,windsurf,cline,continue,goose,zed,amp")
    .option("--targets <csv>", "alias for --target")
    .option("--backend <backend>", "llama-swap | ollama | vllm | litellm | openrouter | venice | custom", "llama-swap")
    .option("--preset <preset>", "opencode-litellm | codex-local | portable-all | open-source | open-source-all | cursor | aider | windsurf | cline | continue | goose", "portable-all")
    .option("--endpoint <url>", "custom OpenAI-compatible base URL")
    .option("--opencode-version <version>", "auto | v1 | v2", "auto")
    .option("--resolved", "print the resolved rigswap.yaml after extends")
    .option("--offline", "resolve extends from local files and cache only")
    .option("--rewrite-tools", "rewrite harness-specific tool names in planned target files")
    .option("--strict", "exit 3 when any deny rule is PARTIAL or UNENFORCED")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags) => {
      if (flags.resolved) {
        const inspected = await inspectHarness(workspaceFrom(targetPath, flags), { offline: Boolean(flags.offline) });
        process.stdout.write(flags.json ? jsonDump(inspected) : formatInspect(inspected));
        return;
      }
      const plan = await planFromFlags(targetPath, flags);
      const diffs = await diffPlan(plan);
      if (flags.json) {
        process.stdout.write(jsonDump({ plan: summarizePlan(plan), diffs }));
      } else {
        writeOpenCodeNote(plan.opencodeVersionNote, Boolean(flags.json));
        process.stdout.write(formatPlan(plan));
        process.stdout.write("\n");
        process.stdout.write(formatDiffs(diffs));
        writeEnforcement(plan.enforcement, false);
      }
      applyStrictEnforcement(plan.enforcement, Boolean(flags.strict));
    });

  program
    .command("diff")
    .argument("[path]", "project path", ".")
    .option("--scope <scope>", "repo | global | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--from <source>", "auto | all | claude | codex | cursor | windsurf | copilot | cline | continue | goose or CSV", "auto")
    .option("--target <csv>", "agents-md,opencode,codex,litellm,cursor,aider,windsurf,cline,continue,goose,zed,amp")
    .option("--targets <csv>", "alias for --target")
    .option("--backend <backend>", "backend preset", "llama-swap")
    .option("--preset <preset>", "migration preset", "portable-all")
    .option("--endpoint <url>", "custom OpenAI-compatible base URL")
    .option("--opencode-version <version>", "auto | v1 | v2", "auto")
    .option("--rewrite-tools", "rewrite harness-specific tool names in planned target files")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags) => {
      const plan = await planFromFlags(targetPath, flags);
      const diffs = await diffPlan(plan);
      if (flags.json) {
        process.stdout.write(jsonDump(diffs));
      } else {
        writeOpenCodeNote(plan.opencodeVersionNote, false);
        process.stdout.write(formatDiffs(diffs));
      }
    });

  program
    .command("migrate")
    .argument("[path]", "project path", ".")
    .option("--scope <scope>", "repo | global | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--from <source>", "auto | all | claude | codex | cursor | windsurf | copilot | cline | continue | goose or CSV", "auto")
    .option("--target <csv>", "agents-md,opencode,codex,litellm,cursor,aider,windsurf,cline,continue,goose,zed,amp")
    .option("--targets <csv>", "alias for --target")
    .option("--backend <backend>", "backend preset", "llama-swap")
    .option("--preset <preset>", "migration preset", "portable-all")
    .option("--endpoint <url>", "custom OpenAI-compatible base URL")
    .option("--opencode-version <version>", "auto | v1 | v2", "auto")
    .option("--dry-run", "preview writes without changing disk")
    .option("--yes", "apply without prompting")
    .option("--rewrite-tools", "rewrite harness-specific tool names in generated target files")
    .option("--force", "overwrite generated files that were edited after the last write")
    .option("--strict", "exit 3 when any deny rule is PARTIAL or UNENFORCED")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags) => {
      if (!flags.dryRun && !flags.yes) {
        throw new UsageError("Refusing to migrate without --yes or --dry-run.");
      }
      const plan = await planFromFlags(targetPath, flags);
      writeOpenCodeNote(plan.opencodeVersionNote, Boolean(flags.json));
      const result = await migratePlan(plan, {
        dryRun: Boolean(flags.dryRun),
        skipGitignore: Boolean(flags.global) || parseScope(flags.scope) === "global",
        force: Boolean(flags.force),
      });
      if (flags.json) {
        process.stdout.write(jsonDump({ ...result, enforcement: plan.enforcement ?? [] }));
      } else if (result.dryRun) {
        writeSkippedSources(plan.skippedSourceFiles);
        process.stdout.write(`Dry run: ${result.written.length} file(s) would change.\n`);
        for (const file of result.written) {
          process.stdout.write(`  ${file}\n`);
        }
        const diffs = await diffPlan(plan);
        process.stdout.write("\n");
        process.stdout.write(formatDiffs(diffs));
      } else if (result.written.length === 0) {
        writeSkippedSources(plan.skippedSourceFiles);
        if (!plan.skippedSourceFiles?.length) {
          process.stdout.write("Already up to date. No files written.\n");
        } else {
          process.stdout.write("No files written.\n");
        }
      } else {
        writeSkippedSources(plan.skippedSourceFiles);
        process.stdout.write(
          `Backup: .rigswap/backups/${result.backupId}/ | Manifest: .rigswap/manifest.json\n`,
        );
        process.stdout.write(`Wrote ${result.written.length} file(s).\n`);
        if (plan.files.some((file) => file.path.includes(".opencode/plugins/"))) {
          process.stdout.write("Next: review generated plugin stubs, then run `rigswap verify`.\n");
        } else {
          process.stdout.write("Next: run `rigswap verify`.\n");
        }
        writeLiteLLMHint(plan);
      }
      if (!flags.json && plan.findings.length > 0) {
        process.stdout.write(formatFindings(plan.findings));
      }
      writeRewriteWarnings(plan, Boolean(flags.rewriteTools), Boolean(flags.json));
      writeEnforcement(plan.enforcement, Boolean(flags.json));
      applyStrictEnforcement(plan.enforcement, Boolean(flags.strict));
    });

  program
    .command("verify")
    .argument("[path]", "project path", ".")
    .option("--opencode-version <version>", "auto | v1 | v2", "auto")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--offline", "resolve extends from local files and cache only")
    .option("--strict", "exit 3 when any deny rule is PARTIAL or UNENFORCED")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags) => {
      const result = await verifyProject(targetPath, {
        opencodeVersion: parseOpenCodeVersionFlag(flags.opencodeVersion),
        workspace: workspaceFrom(targetPath, flags),
        offline: Boolean(flags.offline),
      });
      if (flags.json) {
        process.stdout.write(jsonDump(result));
      } else if (result.ok) {
        process.stdout.write("Verify passed: generated files parse and no plaintext secrets were found.\n");
        if (result.findings.length > 0) {
          process.stdout.write(formatFindings(result.findings));
        }
        writeEnforcement(result.enforcement, false);
      } else {
        process.stdout.write("Verify failed.\n");
        process.stdout.write(formatFindings(result.findings));
        writeEnforcement(result.enforcement, false);
      }
      process.exitCode = result.ok ? 0 : 1;
      if (result.ok) {
        applyStrictEnforcement(result.enforcement, Boolean(flags.strict));
      }
    });

  program
    .command("rollback")
    .argument("[backup-id]", "backup id under .rigswap/backups/")
    .option("--path <path>", "project path", ".")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("-y, --yes", "apply without prompting")
    .option("--force", "roll back even if generated files were edited after migration")
    .option("--all", "roll back every recorded snapshot")
    .option("--remove-manifest", "with --all, also remove rigswap.yaml and empty .rigswap state")
    .option("--json", "print JSON")
    .addHelpText(
      "after",
      "\nRestores the latest snapshot (or [backup-id]), then removes that backup. If no snapshots remain, `.rigswap/` is pruned so the working tree is clean. `--all` repeats that until no snapshots remain. `--all --remove-manifest` also deletes rigswap.yaml.\n",
    )
    .action(async (backupId: string | undefined, flags: SharedFlags & { path?: string }) => {
      const workspace = workspaceFrom(flags.path ?? ".", flags);
      const root = workspace.root;
      if (flags.all) {
        if (backupId) {
          throw new UsageError("Use either [backup-id] or --all, not both.");
        }
        const result = await rollbackAll(root, {
          removeManifest: Boolean(flags.removeManifest),
          manifestPath: workspace.manifestPath,
          homeDir: workspace.homeDir,
          force: Boolean(flags.force),
        });
        if (flags.json) {
          process.stdout.write(jsonDump(result));
        } else {
          process.stdout.write(`Rolled back ${result.backups.length} snapshot(s).\n`);
          for (const backup of result.backups) {
            process.stdout.write(`  ${backup.backupId}\n`);
          }
          if (result.removedManifest) {
            process.stdout.write(`Removed ${workspace.manifestLabel}.\n`);
          }
        }
        return;
      }
      if (flags.removeManifest) {
        throw new UsageError("--remove-manifest requires --all.");
      }
      const looksLikePath = backupId !== undefined && (backupId.includes("/") || backupId.includes("\\") || backupId === ".");
      const result = await rollbackMigration(
        looksLikePath ? backupId : root,
        looksLikePath ? undefined : backupId,
        workspace.homeDir,
        Boolean(flags.force),
      );
      if (flags.json) {
        process.stdout.write(jsonDump(result));
      } else {
        process.stdout.write(`Rolled back ${result.backupId}.\n`);
        for (const file of result.restored) {
          process.stdout.write(`  restored ${file}\n`);
        }
        for (const file of result.removed) {
          process.stdout.write(`  removed ${file}\n`);
        }
      }
    });

  program
    .command("init")
    .argument("[path]", "project path", ".")
    .option("--from <source>", "auto | all | claude | codex | cursor | windsurf | copilot | cline | continue | goose or CSV", "auto")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--backend <backend>", "backend preset", "llama-swap")
    .option("--preset <preset>", "migration preset", "portable-all")
    .option("--target <csv>", "enabled target harnesses")
    .option("--targets <csv>", "alias for --target")
    .option("--endpoint <url>", "custom OpenAI-compatible base URL")
    .option("--force", "overwrite an existing rigswap.yaml")
    .option("--yes", "write without prompting")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags & { force?: boolean }) => {
      if (!flags.yes && !flags.force) {
        throw new UsageError("Refusing to write rigswap.yaml without --yes or --force.");
      }
      const workspace = workspaceFrom(targetPath, flags);
      const result = await initHarness(targetPath, {
        from: parseFrom(flags.from),
        scope: workspace.global ? "global" : parseScope(flags.scope),
        backend: parseBackend(flags.backend),
        preset: parsePreset(flags.preset),
        force: Boolean(flags.force),
        homeDir: workspace.homeDir,
        workspace,
        ...(flags.targets || flags.target ? { target: flags.targets ?? flags.target } : {}),
        ...(flags.endpoint ? { endpoint: flags.endpoint } : {}),
      });
      if (flags.json) {
        process.stdout.write(jsonDump(result));
      } else {
        process.stdout.write(`Wrote ${result.path} from sources: ${result.sources.join(", ") || "none"}.\n`);
        process.stdout.write("Next: review rigswap.yaml, then run `rigswap sync --yes`.\n");
      }
    });

  program
    .command("sync")
    .argument("[path]", "project path", ".")
    .option("--dry-run", "preview writes without changing disk")
    .option("--plan", "alias for --dry-run")
    .option("--yes", "apply without prompting")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--offline", "resolve extends from local files and cache only")
    .option("--worktrees", "sync the canonical harness into every git worktree")
    .option("--rewrite-tools", "rewrite harness-specific tool names in generated target files")
    .option("--force", "overwrite generated files that were edited after the last write")
    .option("--opencode-version <version>", "auto | v1 | v2", "auto")
    .option("--strict", "exit 3 when any deny rule is PARTIAL or UNENFORCED")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags & { plan?: boolean }) => {
      const dryRun = Boolean(flags.dryRun || flags.plan);
      if (!dryRun && !flags.yes) {
        throw new UsageError("Refusing to sync without --yes, --dry-run, or --plan.");
      }
      if (flags.worktrees) {
        const result = await syncWorktrees(targetPath, {
          dryRun,
          ...(flags.home ? { homeDir: flags.home } : {}),
          offline: Boolean(flags.offline),
        });
        if (flags.json) {
          process.stdout.write(jsonDump(result));
        } else {
          process.stdout.write(`Synced ${result.worktrees.length} worktree(s).\n`);
          for (const item of result.worktrees) {
            process.stdout.write(`  ${item.path}: ${item.result.written.length} file(s)\n`);
          }
        }
        return;
      }
      const result = await syncHarness(targetPath, {
        dryRun,
        workspace: workspaceFrom(targetPath, flags),
        offline: Boolean(flags.offline),
        rewriteTools: Boolean(flags.rewriteTools),
        force: Boolean(flags.force),
        opencodeVersion: parseOpenCodeVersionFlag(flags.opencodeVersion),
      });
      if (flags.json) {
        process.stdout.write(jsonDump(result));
      } else if (result.dryRun) {
        process.stdout.write(`Dry run: ${result.written.length} file(s) would change.\n`);
        for (const file of result.written) {
          process.stdout.write(`  ${file}\n`);
        }
      } else if (result.written.length === 0) {
        process.stdout.write("Already up to date. No files written.\n");
      } else {
        process.stdout.write(`Backup: .rigswap/backups/${result.backupId}/ | State: ${result.statePath}\n`);
        process.stdout.write(`Wrote ${result.written.length} file(s) from rigswap.yaml.\n`);
      }
      if (!flags.json && result.findings.length > 0) {
        process.stdout.write(formatFindings(result.findings));
      }
      writeEnforcement(result.enforcement, Boolean(flags.json));
      applyStrictEnforcement(result.enforcement, Boolean(flags.strict));
    });

  program
    .command("drift")
    .argument("[path]", "project path", ".")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--offline", "resolve extends from local files and cache only")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags) => {
      const result = await detectDrift(targetPath, {
        workspace: workspaceFrom(targetPath, flags),
        offline: Boolean(flags.offline),
      });
      if (flags.json) {
        process.stdout.write(jsonDump(result));
      } else {
        process.stdout.write(formatDrift(result));
      }
      process.exitCode = result.ok ? 0 : 1;
    });

  program
    .command("doctor")
    .argument("[path]", "project path", ".")
    .option("--live", "probe the OpenAI-compatible /v1/models endpoint")
    .option("--backend <backend>", "backend preset")
    .option("--endpoint <url>", "override probe endpoint")
    .option("--timeout <ms>", "live probe timeout in milliseconds", "2500")
    .option("--apply", "write recommended role mappings into rigswap.yaml and LiteLLM config")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags & { live?: boolean; timeout?: string; apply?: boolean }) => {
      const timeoutMs = Number.parseInt(flags.timeout ?? "2500", 10);
      const result = await runDoctor(targetPath, {
        live: Boolean(flags.live),
        apply: Boolean(flags.apply),
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 2500,
        ...(flags.backend ? { backend: flags.backend } : {}),
        ...(flags.endpoint ? { endpoint: flags.endpoint } : {}),
      });
      if (flags.json) {
        process.stdout.write(jsonDump(result));
      } else {
        process.stdout.write(formatDoctor(result));
      }
      if (flags.live && result.live && !result.live.ok) {
        process.exitCode = 1;
      }
    });

  program
    .command("schema")
    .option("--out <path>", "write the schema to this path instead of stdout")
    .action(async (flags: SharedFlags) => {
      if (flags.out) {
        const written = await writeSchema(flags.out);
        process.stdout.write(`Wrote ${written}\n`);
        return;
      }
      process.stdout.write(await readSchemaText());
      if (!(await readSchemaText()).endsWith("\n")) {
        process.stdout.write("\n");
      }
    });

  program
    .command("inspect")
    .argument("[path]", "project path", ".")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--offline", "resolve extends from local files and cache only")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags) => {
      const result = await inspectHarness(workspaceFrom(targetPath, flags), { offline: Boolean(flags.offline) });
      process.stdout.write(flags.json ? jsonDump(result) : formatInspect(result));
      if (result.findings.some((finding) => finding.severity === "error")) {
        process.exitCode = 1;
      }
    });

  program
    .command("pull")
    .argument("[path]", "project path", ".")
    .option("--from <target>", "limit pull to one target or path fragment")
    .option("--dry-run", "preview manifest updates without writing")
    .option("--yes", "apply without prompting")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--offline", "resolve extends from local files and cache only")
    .option("--json", "print JSON")
    .action(async (targetPath: string, flags: SharedFlags) => {
      if (!flags.dryRun && !flags.yes) {
        throw new UsageError("Refusing to pull without --yes or --dry-run.");
      }
      const result = await pullHarness(workspaceFrom(targetPath, flags), {
        dryRun: Boolean(flags.dryRun),
        yes: Boolean(flags.yes),
        offline: Boolean(flags.offline),
        ...(flags.from ? { from: flags.from } : {}),
      });
      if (flags.json) {
        process.stdout.write(jsonDump(result));
      } else {
        process.stdout.write(formatPull(result));
      }
      process.exitCode = result.conflicts.length > 0 ? 1 : 0;
    });

  program
    .command("watch")
    .argument("[path]", "project path", ".")
    .option("--yes", "apply without prompting")
    .option("--pull", "also watch managed AGENTS.md and pull edits before syncing")
    .option("--once", "sync once and exit")
    .option("--debounce <ms>", "debounce filesystem events", "300")
    .option("--scope <scope>", "repo | project | global | user | all", "repo")
    .option("--global", "operate on the user-level machine rig")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--offline", "resolve extends from local files and cache only")
    .action(async (targetPath: string, flags: SharedFlags) => {
      if (!flags.yes && !flags.once) {
        throw new UsageError("Refusing to watch without --yes or --once.");
      }
      const debounceMs = Number.parseInt(flags.debounce ?? "300", 10);
      const workspace = workspaceFrom(targetPath, flags);
      if (flags.once) {
        await watchHarness(targetPath, {
          workspace,
          once: true,
          pull: Boolean(flags.pull),
          offline: Boolean(flags.offline),
          debounceMs: Number.isFinite(debounceMs) ? debounceMs : 300,
        });
        return;
      }
      const controller = new AbortController();
      const handle = startWatch(targetPath, {
        workspace,
        pull: Boolean(flags.pull),
        offline: Boolean(flags.offline),
        debounceMs: Number.isFinite(debounceMs) ? debounceMs : 300,
        signal: controller.signal,
      });
      const shutdown = () => {
        controller.abort();
        void handle.stop();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      try {
        await handle.done;
      } finally {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
      }
    });

  program
    .command("worktree")
    .argument("[action]", "sync", "sync")
    .argument("[path]", "project path or named worktree", ".")
    .option("--yes", "apply without prompting")
    .option("--dry-run", "preview writes without changing disk")
    .option("--worktree <path>", "sync only this worktree path or folder name")
    .option("--home <dir>", "override home directory (or RIGSWAP_HOME)")
    .option("--offline", "resolve extends from local files and cache only")
    .option("--json", "print JSON")
    .action(async (action: string, targetPath: string, flags: SharedFlags) => {
      if (action !== "sync") {
        throw new UsageError("Unknown worktree action. Use `rigswap worktree sync`.");
      }
      if (!flags.dryRun && !flags.yes) {
        throw new UsageError("Refusing to sync worktrees without --yes or --dry-run.");
      }
      const result = await syncWorktrees(targetPath, {
        dryRun: Boolean(flags.dryRun),
        ...(flags.home ? { homeDir: flags.home } : {}),
        offline: Boolean(flags.offline),
        ...(flags.worktree ? { only: flags.worktree } : {}),
      });
      if (flags.json) {
        process.stdout.write(jsonDump(result));
      } else {
        process.stdout.write(`Synced ${result.worktrees.length} worktree(s).\n`);
        for (const item of result.worktrees) {
          process.stdout.write(`  ${item.path}: ${item.result.written.length} file(s)\n`);
        }
      }
    });

  program
    .command("wizard")
    .argument("[path]", "project path", ".")
    .action(async (targetPath: string) => {
      process.exitCode = await runWizard(targetPath);
    });

  program
    .command("demo")
    .option("--dir <path>", "copy the sandbox into this directory instead of a temp dir")
    .action(async (flags: { dir?: string }) => {
      const result = await runDemo(flags.dir ? { dir: flags.dir } : {});
      process.stdout.write(result.log);
      process.exitCode = result.ok ? 0 : 1;
    });

  program.action(async () => {
    if (isInteractiveTty()) {
      process.exitCode = await runWizard(".");
      return;
    }
    process.stdout.write(program.helpInformation());
    process.stdout.write("Non-interactive shells print this help. Use `rigswap scan` to inventory a repo.\n");
  });

  try {
    await program.parseAsync(argv);
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 2;
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && "code" in error) {
      const commanderCode = String((error as { code?: string }).code);
      if (commanderCode === "commander.helpDisplayed" || commanderCode === "commander.version") {
        return 0;
      }
    }
    if (
      /Invalid --/.test(message) ||
      /too many arguments|unknown option|unknown command/i.test(message) ||
      (error instanceof Error && "code" in error && String((error as { code?: string }).code).startsWith("commander."))
    ) {
      process.stderr.write(`${message}\n`);
      process.exitCode = 2;
      return 2;
    }
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
    return 1;
  }
}

class UsageError extends Error {}

function workspaceFrom(targetPath: string, flags: SharedFlags) {
  return resolveWorkspace(targetPath, {
    ...(flags.global ? { global: true } : {}),
    ...(flags.scope ? { scope: flags.scope } : {}),
    ...(flags.home ? { home: flags.home } : {}),
  });
}

async function planFromFlags(targetPath: string, flags: SharedFlags) {
  const workspace = workspaceFrom(targetPath, flags);
  const scope = workspace.global ? "global" : parseScope(flags.scope);
  const scanRoot = workspace.global ? workspace.homeDir : targetPath;
  await assertProjectDirectory(scanRoot);
  const scan = await scanProject(scanRoot, scope, workspace.homeDir, parseFrom(flags.from));
  refuseMalformedSources(scan.findings);
  refuseInvalidPermissions(scan.findings);
  if (scan.ir.artifacts.length === 0 && scan.ir.instructions.length === 0) {
    throw new Error(`No source rig found in ${path.resolve(scanRoot)}. Try \`rigswap demo\` to run the bundled sandbox.`);
  }
  let plan = await planMigration(scan, planOptions(flags));
  if (workspace.global || scope === "global") {
    plan = relocatePlanForGlobal(plan, workspace.homeDir);
    plan = { ...plan, files: await mergeExistingManagedMarkdown(plan.files), homeDir: workspace.homeDir };
  } else if (scope === "all") {
    plan = { ...plan, homeDir: workspace.homeDir };
  }
  return plan;
}

function planOptions(flags: SharedFlags): {
  preset: PresetId;
  backend: BackendId;
  target?: string;
  endpoint?: string;
  opencodeVersion: OpenCodeVersionRequest;
  rewriteTools?: boolean;
} {
  const options: {
    preset: PresetId;
    backend: BackendId;
    target?: string;
    endpoint?: string;
    opencodeVersion: OpenCodeVersionRequest;
    rewriteTools?: boolean;
  } = {
    preset: parsePreset(flags.preset),
    backend: parseBackend(flags.backend),
    opencodeVersion: parseOpenCodeVersionFlag(flags.opencodeVersion),
  };
  if (flags.targets) options.target = flags.targets;
  else if (flags.target) options.target = flags.target;
  if (flags.endpoint) options.endpoint = flags.endpoint;
  if (flags.rewriteTools) options.rewriteTools = true;
  return options;
}

function scanTargets(flags: SharedFlags): { targets?: string[] } {
  const csv = flags.targets ?? flags.target;
  if (!csv) {
    return {};
  }
  return { targets: csv.split(",").map((part) => part.trim()).filter(Boolean) };
}

function writeSkippedSources(skipped: string[] | undefined): void {
  if (!skipped || skipped.length === 0) {
    return;
  }
  process.stdout.write(`Skipped source files (left untouched): ${skipped.join(", ")}\n`);
  process.stdout.write(
    "The source rig is left untouched, including when a target path is a symlink, hard link, or case-insensitive match for a source file.\n",
  );
}

function writeRewriteWarnings(
  plan: Awaited<ReturnType<typeof planMigration>>,
  rewriteTools: boolean,
  json: boolean,
): void {
  if (!rewriteTools || json) {
    return;
  }
  const leftover = leftoverGeneratedToolHits(plan);
  if (leftover.length === 0) {
    return;
  }
  process.stdout.write("Tool-name rewrites left unchanged where no natural phrasing was safe:\n");
  for (const finding of leftover) {
    process.stdout.write(`  ${finding.path}${finding.line ? `:${finding.line}` : ""}: ${finding.message}\n`);
  }
}

async function assertProjectDirectory(targetPath: string): Promise<void> {
  if (!(await isDirectory(path.resolve(targetPath)))) {
    throw new Error(`Project directory does not exist: ${path.resolve(targetPath)}`);
  }
}

function refuseMalformedSources(findings: Array<{ id: string; severity: string; path: string; message: string }>): void {
  const errors = findings.filter((finding) => finding.severity === "error" && (finding.id === "invalid-json" || finding.id === "invalid-toml"));
  if (errors.length > 0) {
    throw new Error(errors.map((finding) => `${finding.path}: ${finding.message}`).join("\n"));
  }
}

function writeEnforcement(
  enforcement: Array<{ rule: string; effect?: string; target: string; status: string; note: string; unblocked: string[] }> | undefined,
  json: boolean,
): void {
  if (json) {
    return;
  }
  process.stdout.write(summarizeEnforcement((enforcement ?? []).map((item) => ({
    rule: item.rule,
    effect: item.effect === "allow" || item.effect === "ask" || item.effect === "deny" ? item.effect : "deny",
    target: item.target as "opencode",
    status: item.status as "ENFORCED",
    unblocked: item.unblocked,
    note: item.note,
  }))));
}

function applyStrictEnforcement(
  enforcement: Array<{ effect?: string; status: string }> | undefined,
  strict: boolean,
): void {
  if (!strict) {
    return;
  }
  const denies = (enforcement ?? []).filter((item) => (item.effect ?? "deny") === "deny" && item.status !== "ENFORCED");
  if (denies.length > 0) {
    process.exitCode = 3;
  }
}

function refuseInvalidPermissions(findings: Array<{ id: string; severity: string; path: string; message: string }>): void {
  const errors = findings.filter((finding) => finding.severity === "error" && finding.id === "invalid-permissions");
  if (errors.length > 0) {
    throw new Error(errors.map((finding) => `${finding.path}: ${finding.message}`).join("\n"));
  }
}

function leftoverGeneratedToolHits(plan: Awaited<ReturnType<typeof planMigration>>): Array<{ path: string; line?: number; message: string }> {
  const leftover: Array<{ path: string; line?: number; message: string }> = [];
  for (const file of plan.files) {
    if (!/\.(md|mdc|txt)$/i.test(file.path)) {
      continue;
    }
    for (const finding of plan.findings.filter((item) => item.id === "harness-tool-name")) {
      if (finding.tool && file.content.includes(finding.tool)) {
        leftover.push({
          path: file.path,
          ...(finding.line ? { line: finding.line } : {}),
          message: finding.message,
        });
      }
    }
  }
  return leftover;
}

function writeLiteLLMHint(plan: Awaited<ReturnType<typeof planMigration>>): void {
  if ((plan.targets.includes("opencode") || plan.targets.includes("codex")) && !plan.targets.includes("litellm")) {
    process.stdout.write(
      "LiteLLM config is needed for local model routing. Re-run with --target including litellm, or add litellm-config.yaml.\n",
    );
  }
}

function writeOpenCodeNote(note: string | undefined, json: boolean): void {
  if (!note || json) {
    return;
  }
  process.stderr.write(`${note}\n`);
}

function exitForFindings(findings: { severity: string }[], strict: boolean): number {
  if (findings.some((finding) => finding.severity === "error")) {
    return 1;
  }
  if (strict && findings.some((finding) => finding.severity === "warning")) {
    return 3;
  }
  return 0;
}

function summarizePlan(plan: Awaited<ReturnType<typeof planMigration>>) {
  return {
    root: plan.root,
    preset: plan.preset,
    backend: plan.backend,
    targets: plan.targets,
    score: plan.score,
    items: plan.items,
    files: plan.files.map((file) => ({
      path: file.path,
      fidelity: file.fidelity,
      source: file.source,
      reason: file.reason,
    })),
    findings: plan.findings,
    enforcement: plan.enforcement,
    opencodeVersion: plan.opencodeVersion,
    sources: plan.sources,
    skippedSourceFiles: plan.skippedSourceFiles,
  };
}

const entry = process.argv[1] ? path.basename(process.argv[1]) : "";
if (entry === "cli.js" || entry === "cli.ts" || entry === "rigswap") {
  const code = await runCli(process.argv);
  process.exit(code);
}
