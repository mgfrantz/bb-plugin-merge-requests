// The host entry: the only place that touches gh, glab, and git binaries.
//
// It runs inside the daemon of the machine that holds the checkouts and the
// CLI credentials (gh auth login / glab auth login / tokens in the daemon
// environment). The server calls it through the contract's RPC.
import { execFile, type ExecFileException } from "node:child_process";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { EXEC_MAX_BYTES, hostContract, type ExecTool } from "./contract.js";
import { parsePreCommitConfig, pyprojectDeclaresPreCommit } from "./src/hook-utils.js";
import {
  PROJECTION_ANNOTATIONS_FILE,
  PROJECTION_DIRECTORY,
  PROJECTION_LEGACY_DIRECTORY,
  projectionAnnotationSchema,
  starterProjectionDefinition,
  type ProjectionAnnotation,
  type ProjectionDefinitionInfo,
  type ProjectionHostWorkspace,
} from "./src/projection-shared.js";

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
  projections: [
    "projections",
    "gh-projections",
    "/opt/homebrew/bin/projections",
    "/usr/local/bin/projections",
    "/usr/bin/projections",
    "~/.local/bin/projections",
    "~/.projections/bin/projections",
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

async function requireCheckoutRoot(cwd: string, signal: AbortSignal): Promise<string> {
  const rootResult = await runGit(cwd, ["rev-parse", "--show-toplevel"], signal);
  if (rootResult === null || rootResult.exitCode !== 0 || rootResult.stdout.trim().length === 0) {
    throw new Error(`Not a Git checkout: ${cwd}`);
  }
  return rootResult.stdout.trim();
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

function parseProjectionDefinition(
  raw: string,
  expectedId: string,
  directory: string,
  definitionFile: string,
): ProjectionDefinitionInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Projection definition must be a JSON object");
  }
  if (!("id" in parsed) || typeof parsed.id !== "string") throw new Error("Missing projection id");
  const id = parsed.id.trim();
  if (id.length === 0) throw new Error("Missing projection id");
  if (id !== expectedId) {
    throw new Error(`Definition id "${id}" does not match its folder/file name "${expectedId}"`);
  }
  const rawExtractor = "extractor" in parsed ? parsed.extractor : undefined;
  const extractor =
    typeof rawExtractor === "string" && rawExtractor.trim().length > 0
      ? rawExtractor
      : rawExtractor !== null && typeof rawExtractor === "object"
        ? "custom"
        : null;
  if (extractor === null) throw new Error("Missing extractor");
  const rawRenderer = "renderer" in parsed ? parsed.renderer : undefined;
  const renderer =
    typeof rawRenderer === "string" && rawRenderer.trim().length > 0
      ? rawRenderer
      : rawRenderer !== null && typeof rawRenderer === "object"
        ? "custom"
        : "graph";
  const rawTitle = "title" in parsed ? parsed.title : undefined;
  return {
    id,
    title: typeof rawTitle === "string" && rawTitle.trim().length > 0 ? rawTitle : id,
    directory,
    definitionFile,
    extractor,
    renderer,
    // Command extractors run repository code; built-ins that execute a
    // toolchain are reported by the CLI's TRUST_REQUIRED error instead.
    needsTrust: typeof rawExtractor === "object" && rawExtractor !== null,
  };
}

async function readAnnotations(file: string): Promise<ProjectionAnnotation[]> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    let list: unknown = null;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "annotations" in parsed
    ) {
      list = parsed.annotations;
    }
    if (!Array.isArray(list)) return [];
    const annotations: ProjectionAnnotation[] = [];
    for (const entry of list) {
      const checked = projectionAnnotationSchema.safeParse(entry);
      if (checked.success) annotations.push(checked.data);
    }
    return annotations;
  } catch {
    return [];
  }
}

async function readProjectionWorkspace(root: string): Promise<ProjectionHostWorkspace> {
  const definitions: ProjectionDefinitionInfo[] = [];
  const invalidDefinitions: { path: string; error: string }[] = [];
  for (const dir of [PROJECTION_LEGACY_DIRECTORY, PROJECTION_DIRECTORY]) {
    const dirPath = path.join(root, dir);
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const definitionPath = path.join(entryPath, "projection.json");
        let raw: string;
        try {
          raw = await readFile(definitionPath, "utf8");
        } catch {
          continue; // A folder without projection.json is shared code or plugin data.
        }
        const relativeFile = `${dir}/${entry.name}/projection.json`;
        try {
          definitions.push(
            parseProjectionDefinition(raw, entry.name, `${dir}/${entry.name}`, relativeFile),
          );
        } catch (error) {
          invalidDefinitions.push({
            path: relativeFile,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (entry.isFile() && entry.name.endsWith(".json") && entry.name !== "environment.json") {
        // Deprecated flat layout: <id>.json directly in the definition directory.
        const id = entry.name.slice(0, -".json".length);
        const relativeFile = `${dir}/${entry.name}`;
        try {
          const raw = await readFile(entryPath, "utf8");
          definitions.push(parseProjectionDefinition(raw, id, dir, relativeFile));
        } catch (error) {
          invalidDefinitions.push({
            path: relativeFile,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
  definitions.sort((a, b) => a.id.localeCompare(b.id));
  invalidDefinitions.sort((a, b) => a.path.localeCompare(b.path));

  const hasPreferred = await directoryExists(path.join(root, PROJECTION_DIRECTORY));
  const hasLegacy = await directoryExists(path.join(root, PROJECTION_LEGACY_DIRECTORY));
  const definitionDirectory = hasPreferred
    ? PROJECTION_DIRECTORY
    : hasLegacy
      ? PROJECTION_LEGACY_DIRECTORY
      : null;
  const annotationDirectory = hasPreferred || !hasLegacy ? PROJECTION_DIRECTORY : PROJECTION_LEGACY_DIRECTORY;
  const annotationsFile = `${annotationDirectory}/${PROJECTION_ANNOTATIONS_FILE}`;
  return {
    root,
    definitionDirectory,
    definitions,
    invalidDefinitions,
    annotations: await readAnnotations(path.join(root, annotationsFile)),
    annotationsFile,
  };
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

    projectionsWorkspace: async (input, context) => {
      const root = await requireCheckoutRoot(input.cwd, context.signal);
      return await readProjectionWorkspace(root);
    },

    projectionsSetup: async (input, context) => {
      const root = await requireCheckoutRoot(input.cwd, context.signal);
      const relativeFile = `${PROJECTION_DIRECTORY}/${input.id}/projection.json`;
      const target = path.join(root, relativeFile);
      let exists = false;
      try {
        await stat(target);
        exists = true;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
          throw error;
        }
      }
      if (exists) {
        throw new Error(`${relativeFile} already exists; refusing to overwrite it.`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      try {
        await writeFile(target, starterProjectionDefinition(input.id, input.title), {
          encoding: "utf8",
          flag: "wx",
        });
      } catch (error) {
        throw new Error(
          `Could not create ${relativeFile}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return await readProjectionWorkspace(root);
    },

    projectionsSaveAnnotations: async (input, context) => {
      const root = await requireCheckoutRoot(input.cwd, context.signal);
      const hasPreferred = await directoryExists(path.join(root, PROJECTION_DIRECTORY));
      const hasLegacy = await directoryExists(path.join(root, PROJECTION_LEGACY_DIRECTORY));
      const directory =
        hasPreferred || !hasLegacy ? PROJECTION_DIRECTORY : PROJECTION_LEGACY_DIRECTORY;
      const relativeFile = `${directory}/${PROJECTION_ANNOTATIONS_FILE}`;
      const target = path.join(root, relativeFile);
      await mkdir(path.dirname(target), { recursive: true });
      const body = `${JSON.stringify(
        { format: "bb.projections.annotations", version: 0, annotations: input.annotations },
        null,
        2,
      )}\n`;
      const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temporary, body, "utf8");
      await rename(temporary, target);
      return { annotations: input.annotations, annotationsFile: relativeFile };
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
