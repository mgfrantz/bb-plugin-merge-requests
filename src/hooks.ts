// Server-side pre-commit hook discovery and execution. Every subprocess goes
// through HostRunner so hooks run on the machine that holds the checkout.
import type { HostRunner } from "./exec.js";
import {
  combineHookOutput,
  summarizeHookOutput,
  tailOutput,
  type HookDefinition,
  type HookRunResult,
} from "./hook-utils.js";

const HOOK_TIMEOUT_MS = 300_000;
const MAX_FILES_ARG = 150;

/** Discover hooks from the checkout. Discovery failures never block git UI. */
export async function discoverCheckoutHooks(
  runner: HostRunner,
  cwd: string,
): Promise<HookDefinition[]> {
  try {
    return await runner.discoverHooks(cwd);
  } catch {
    return [];
  }
}

export interface RunHookOptions {
  /** Run pre-commit against these working-tree paths instead of the index. */
  readonly filePaths?: readonly string[] | undefined;
  /** Run pre-commit against the whole repo (`--all-files`). */
  readonly allFiles?: boolean | undefined;
}

export async function runHook(
  runner: HostRunner,
  cwd: string,
  hook: HookDefinition,
  options: RunHookOptions = {},
): Promise<HookRunResult> {
  const startedAtMs = Date.now();
  try {
    let result: { exitCode: number; stdout: string; stderr: string };
    if (hook.source === "pre-commit") {
      const args = ["run", hook.id];
      if (options.allFiles === true) {
        args.push("--all-files");
      } else if (options.filePaths != null && options.filePaths.length > 0) {
        if (options.filePaths.length > MAX_FILES_ARG) {
          args.push("--all-files");
        } else {
          args.push("--files", ...options.filePaths);
        }
      }
      const preCommitRunner = await runner.resolvePreCommit(cwd);
      result =
        preCommitRunner === "uv"
          ? await runner.run({
              tool: "uv",
              args: ["run", "--offline", "--no-sync", "pre-commit", ...args],
              cwd,
              timeoutMs: HOOK_TIMEOUT_MS,
            })
          : await runner.run({
              tool: "pre-commit",
              args,
              cwd,
              timeoutMs: HOOK_TIMEOUT_MS,
            });
    } else {
      result = await runner.run({
        tool: "git",
        args: ["hook", "run", "pre-commit"],
        cwd,
        timeoutMs: HOOK_TIMEOUT_MS,
      });
    }

    const output = tailOutput(combineHookOutput(result.stdout, result.stderr));
    const status =
      result.exitCode === 0
        ? "pass"
        : hook.source === "pre-commit" && /files were modified by this hook/i.test(output)
          ? "fixed"
          : "fail";
    return {
      hookId: hook.id,
      status,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      summary: summarizeHookOutput(status, output),
      outputTail: output,
      filesChanged: [],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const output = tailOutput(message);
    return {
      hookId: hook.id,
      status: "fail",
      durationMs: Math.max(0, Date.now() - startedAtMs),
      summary: message.length <= 120 ? message : `${message.slice(0, 119).trimEnd()}…`,
      outputTail: output,
      filesChanged: [],
    };
  }
}
