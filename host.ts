// The host entry: the only place that touches gh, glab, and git binaries.
//
// It runs inside the daemon of the machine that holds the checkouts and the
// CLI credentials (gh auth login / glab auth login / tokens in the daemon
// environment). The server calls it through the contract's RPC.
import { execFile, type ExecFileException } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { EXEC_MAX_BYTES, hostContract, type ExecTool } from "./contract.js";
import { parsePreCommitConfig, pyprojectDeclaresPreCommit } from "./src/hook-utils.js";

/** Common install locations probed when the daemon PATH lacks the tool. */
const SEARCH_PATHS: Record<ExecTool, readonly string[]> = {
  gh: ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh", "/snap/bin/gh"],
  glab: ["glab", "/opt/homebrew/bin/glab", "/usr/local/bin/glab", "/usr/bin/glab", "/snap/bin/glab"],
  git: ["git", "/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"],
  "pre-commit": [
    "pre-commit",
    "/opt/homebrew/bin/pre-commit",
    "/usr/local/bin/pre-commit",
    "/usr/bin/pre-commit",
    "~/.local/bin/pre-commit",
    "~/.local/pipx/venvs/pre-commit/bin/pre-commit",
  ],
  uv: [
    "uv",
    "/opt/homebrew/bin/uv",
    "/usr/local/bin/uv",
    "/usr/bin/uv",
    "~/.local/bin/uv",
    "~/.cargo/bin/uv",
  ],
};

/** A child that never ran to completion. Its result says nothing about the tool. */
function isUnfinishedRun(error: ExecFileException): boolean {
  return (
    error.killed === true ||
    (error.signal !== undefined && error.signal !== null) ||
    (typeof error.code === "string" && error.code !== "ENOENT" && error.code !== "EACCES")
  );
}

interface RunOutcome {
  error: ExecFileException | null;
  stdout: string;
  stderr: string;
}

function run(
  file: string,
  args: readonly string[],
  options: {
    cwd?: string | undefined;
    stdin?: string | undefined;
    env?: Record<string, string> | undefined;
    timeoutMs: number;
    signal: AbortSignal;
  },
): Promise<RunOutcome> {
  const { promise, resolve, reject } = Promise.withResolvers<RunOutcome>();
  const child = execFile(
    file,
    [...args],
    {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: EXEC_MAX_BYTES,
      killSignal: "SIGTERM",
      windowsHide: true,
      env: options.env === undefined ? undefined : { ...process.env, ...options.env },
    },
    (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== "number" && !isUnfinishedRun(error)) {
        // Missing binary or unreadable: not a tool answer.
        reject(new Error(`${file} did not run: ${error.message}`, { cause: error }));
        return;
      }
      resolve({ error, stdout, stderr });
    },
  );
  const onAbort = () => child.kill("SIGTERM");
  options.signal.addEventListener("abort", onAbort, { once: true });
  if (options.stdin !== undefined) child.stdin?.end(options.stdin);
  return promise.finally(() => options.signal.removeEventListener("abort", onAbort));
}

/** Parse `gh 2.81.0 (…)` / `glab 1.50.0 (…)` / `git version 2.43.0`. */
function parseVersion(output: string): string | null {
  const match = /(?:version\s+)?v?(\d+\.\d+(?:\.\d+)?)/.exec(output.trim());
  return match === null ? null : match[1] ?? null;
}

interface ResolvedBinary {
  readonly path: string;
  readonly version: string | null;
}

/**
 * Probe the common install locations once per worker and remember the winner.
 * An override (a plugin setting) is honored verbatim and never cached, so a
 * correction takes effect on the next call.
 */
const resolvedCache = new Map<ExecTool, ResolvedBinary>();

async function resolveBinary(
  tool: ExecTool,
  pathOverride: string | null,
  signal: AbortSignal,
): Promise<ResolvedBinary | null> {
  if (pathOverride !== null && pathOverride.length > 0) {
    const result = await run(pathOverride, ["--version"], { timeoutMs: 8_000, signal });
    if (result.error !== null) {
      throw new Error(`The configured ${tool} path "${pathOverride}" did not run: ${result.error.message}`, {
        cause: result.error,
      });
    }
    return { path: pathOverride, version: parseVersion(result.stdout) };
  }
  const cached = resolvedCache.get(tool);
  if (cached !== undefined) return cached;
  let failed: unknown = null;
  for (const rawCandidate of SEARCH_PATHS[tool]) {
    const candidate =
      rawCandidate.startsWith("~/") && process.env.HOME != null
        ? path.join(process.env.HOME, rawCandidate.slice(2))
        : rawCandidate;
    try {
      const result = await run(candidate, ["--version"], { timeoutMs: 8_000, signal });
      if (result.error === null) {
        const resolved: ResolvedBinary = { path: candidate, version: parseVersion(result.stdout) };
        resolvedCache.set(tool, resolved);
        return resolved;
      }
    } catch (error) {
      failed = error;
    }
  }
  // A probe that timed out under load may well be the tool; only candidates
  // that are missing or broken count against it, and a search with no result
  // must not poison the cache for the next call.
  void failed;
  return null;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<{ exitCode: number; stdout: string } | null> {
  let git: ResolvedBinary | null;
  try {
    git = await resolveBinary("git", null, signal);
  } catch {
    return null;
  }
  if (git === null) return null;
  try {
    const result = await run(git.path, args, { cwd, timeoutMs: 10_000, signal });
    const exitCode =
      result.error === null
        ? 0
        : typeof result.error.code === "number"
          ? result.error.code
          : 1;
    return { exitCode, stdout: result.stdout };
  } catch {
    return null;
  }
}

async function resolveCheckoutRoot(cwd: string, signal: AbortSignal): Promise<string> {
  const rootResult = await runGit(cwd, ["rev-parse", "--show-toplevel"], signal);
  return rootResult !== null && rootResult.exitCode === 0 && rootResult.stdout.trim().length > 0
    ? rootResult.stdout.trim()
    : cwd;
}

/** A uv-managed checkout whose pyproject declares pre-commit. */
async function isUvManagedPreCommitProject(root: string): Promise<boolean> {
  let pyproject: string;
  try {
    pyproject = await readFile(path.join(root, "pyproject.toml"), "utf8");
  } catch {
    return false;
  }
  if (!pyprojectDeclaresPreCommit(pyproject)) return false;
  try {
    const lock = await stat(path.join(root, "uv.lock"));
    if (lock.isFile()) return true;
  } catch {
    // No lockfile.
  }
  if (/^\s*\[tool\.uv(?:[.\]\s]|$)/m.test(pyproject)) return true;
  try {
    const venvConfig = await readFile(path.join(root, ".venv", "pyvenv.cfg"), "utf8");
    if (/^\s*uv\s*=/m.test(venvConfig)) return true;
  } catch {
    // No local uv venv.
  }
  return false;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    probe: async ({ tool }, context) => {
      const resolved = await resolveBinary(tool, null, context.signal);
      return resolved === null
        ? { path: null, version: null }
        : { path: resolved.path, version: resolved.version };
    },

    resolvePreCommit: async (input, context) => {
      const root = await resolveCheckoutRoot(input.cwd, context.signal);
      const runner: "host" | "uv" = (await isUvManagedPreCommitProject(root)) ? "uv" : "host";
      return { runner };
    },

    discoverHooks: async (input, context) => {
      const root = await resolveCheckoutRoot(input.cwd, context.signal);

      for (const filename of [".pre-commit-config.yaml", ".pre-commit-config.yml"]) {
        try {
          const content = await readFile(path.join(root, filename), "utf8");
          const parsed = parsePreCommitConfig(content);
          if (parsed.length > 0) return { hooks: parsed };
        } catch {
          // Missing or unreadable config: try the next source.
        }
      }

      const hooksPathResult = await runGit(
        input.cwd,
        ["rev-parse", "--git-path", "hooks"],
        context.signal,
      );
      if (hooksPathResult !== null && hooksPathResult.exitCode === 0) {
        const raw = hooksPathResult.stdout.trim();
        if (raw.length > 0) {
          const hookFile = path.join(path.resolve(input.cwd, raw), "pre-commit");
          try {
            const info = await stat(hookFile);
            if (info.isFile()) {
              return {
                hooks: [{ id: "pre-commit", name: "pre-commit", source: "git-hook" as const }],
              };
            }
          } catch {
            // No raw git hook.
          }
        }
      }
      return { hooks: [] };
    },

    exec: async (input, context) => {
      const resolved = await resolveBinary(input.tool, input.pathOverride, context.signal);
      if (resolved === null) {
        throw new Error(`The ${input.tool} CLI is not installed on this machine.`);
      }
      const result = await run(resolved.path, input.args, {
        cwd: input.cwd ?? undefined,
        stdin: input.stdin ?? undefined,
        env: input.env ?? undefined,
        timeoutMs: Math.max(input.timeoutMs, 1),
        signal: context.signal,
      });
      if (result.error !== null && isUnfinishedRun(result.error)) {
        throw new Error(
          `${resolved.path} ${input.args.slice(0, 3).join(" ")} did not finish: ${result.error.message}`,
          { cause: result.error },
        );
      }
      return {
        exitCode:
          result.error === null
            ? 0
            : typeof result.error.code === "number"
              ? result.error.code
              : 1,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
  },
  dispose: async () => {
    // execFile children are bounded by their timeouts and the per-call signal;
    // nothing long-lived to close here.
  },
});
