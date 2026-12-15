// Server-side wrapper over the host contract: run gh/glab/git on the host
// that holds the checkout and credentials, with timeouts, stdin, and exit
// codes preserved.
import { hostContract, type ExecTool } from "../contract.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  ProjectionAnnotation,
  ProjectionHostWorkspace,
} from "./projection-shared.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const SLOW_TIMEOUT_MS = 180_000;

export type ToolPaths = Partial<Record<ExecTool, string>>;

export interface RunInput {
  readonly tool: ExecTool;
  readonly args: readonly string[];
  /** Working directory on the target host, for git/gh/glab cwd-dependent work. */
  readonly cwd?: string | undefined;
  readonly stdin?: string | undefined;
  readonly env?: Record<string, string> | undefined;
  /** Slow operations (create, merge) get the long timeout unless told otherwise. */
  readonly slow?: boolean;
  readonly timeoutMs?: number | undefined;
}

export interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Where subprocesses run. `ctx.threadId` names the invoking thread's host;
 * without one (or when the thread has no environment) the server's primary
 * host is used, which is where the checkouts and CLI credentials usually live.
 * Hosted servers have no local enrolled host at all, so as a last resort the
 * first connected machine is used.
 */
export async function resolveHostId(
  bb: BbPluginApi,
  threadId?: string | null,
): Promise<string> {
  if (threadId != null && threadId.length > 0) {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.environmentId != null) {
        const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
        return environment.hostId;
      }
    } catch (error) {
      bb.log.warn(
        `merge-requests: could not resolve the thread's host: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const config = await bb.sdk.system.config();
  if (config.primaryHostId != null) {
    return config.primaryHostId;
  }
  const connected = (await bb.sdk.hosts.list()).filter(
    (host) => host.status === "connected" && host.lifecycle.phase === "active",
  );
  const chosen = connected.find((host) => host.type === "persistent") ?? connected[0];
  if (chosen == null) {
    throw new Error(
      "No connected BB host is available to run the source-control CLIs. " +
        "Enroll a machine with gh/glab installed (bb machine enroll), or open the panel from a thread that has a checkout.",
    );
  }
  bb.log.info(
    `merge-requests: the primary host is not initialized; running the source-control CLIs on connected host ${chosen.name} (${chosen.id})`,
  );
  return chosen.id;
}

export class HostRunner {
  constructor(
    private readonly bb: BbPluginApi,
    private readonly hostId: string,
    private readonly paths: ToolPaths = {},
  ) {}

  async projectionsWorkspace(cwd: string): Promise<ProjectionHostWorkspace> {
    return await this.bb.hosts.experimental_client({
      contract: hostContract,
    }).call("projectionsWorkspace", { cwd }, { hostId: this.hostId, timeoutMs: 20_000 });
  }

  async projectionsSetup(cwd: string, id: string, title: string): Promise<ProjectionHostWorkspace> {
    return await this.bb.hosts.experimental_client({
      contract: hostContract,
    }).call("projectionsSetup", { cwd, id, title }, { hostId: this.hostId, timeoutMs: 20_000 });
  }

  async projectionsSaveAnnotations(
    cwd: string,
    annotations: readonly ProjectionAnnotation[],
  ): Promise<{ annotations: ProjectionAnnotation[]; annotationsFile: string }> {
    return await this.bb.hosts.experimental_client({
      contract: hostContract,
    }).call(
      "projectionsSaveAnnotations",
      { cwd, annotations: [...annotations] },
      { hostId: this.hostId, timeoutMs: 20_000 },
    );
  }

  async run(input: RunInput): Promise<RunResult> {
    const timeoutMs = input.timeoutMs ?? (input.slow ? SLOW_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const result = await this.bb.hosts.experimental_client({
      contract: hostContract,
    }).call(
      "exec",
      {
        tool: input.tool,
        pathOverride: this.paths[input.tool] ?? null,
        args: [...input.args],
        cwd: input.cwd ?? null,
        stdin: input.stdin ?? null,
        env: input.env ?? null,
        timeoutMs,
      },
      { hostId: this.hostId, timeoutMs: timeoutMs + 30_000 },
    );
    return result;
  }

  async discoverHooks(cwd: string): Promise<
    { id: string; name: string; source: "pre-commit" | "git-hook" }[]
  > {
    const result = await this.bb.hosts.experimental_client({
      contract: hostContract,
    }).call("discoverHooks", { cwd }, { hostId: this.hostId, timeoutMs: 15_000 });
    return result.hooks;
  }

  /** Resolve per-checkout pre-commit invocation; fall back to host lookup. */
  async resolvePreCommit(cwd: string): Promise<"host" | "uv"> {
    try {
      const result = await this.bb.hosts.experimental_client({
        contract: hostContract,
      }).call("resolvePreCommit", { cwd }, { hostId: this.hostId, timeoutMs: 15_000 });
      return result.runner;
    } catch {
      return "host";
    }
  }

  /** Run a tool that answers with JSON on stdout; the caller owns failure mapping. */
  async runJson<T>(input: RunInput): Promise<T> {
    const result = await this.run(input);
    if (result.exitCode !== 0) {
      throw new Error(
        `${input.tool} ${input.args.slice(0, 3).join(" ")} failed (exit ${result.exitCode}): ${
          result.stderr.trim() || result.stdout.trim() || "no output"
        }`,
      );
    }
    return JSON.parse(result.stdout) as T;
  }
}
