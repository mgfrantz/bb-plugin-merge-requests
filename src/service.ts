// The service layer: one entry point per operation for both the CLI and the
// agent tools. It resolves the repo target, picks the provider, and refuses
// operations the provider has not declared.
import { HostRunner, resolveHostId } from "./exec.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HINT_GH_SETUP, HINT_GLAB_SETUP, MrError } from "./errors.js";
import { GitHubProvider } from "./github.js";
import { GitLabProvider } from "./gitlab.js";
import { resolveTarget, resolveTargetFromRemoteUrl, type TargetInput } from "./resolve.js";
import { GITHUB_CAPABILITIES, GITLAB_CAPABILITIES } from "./types.js";
import type {
  CrComment,
  CrDetail,
  CrLabel,
  CrMentionCandidate,
  CrMergeMethod,
  CrSummary,
  ProviderCapabilities,
  ProviderKind,
  RepoTarget,
  ToolAuth,
} from "./types.js";

export interface ServiceContext {
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly hostId?: string | null;
  readonly cwd?: string | null;
  /** Optional observer invoked after a repository target is resolved for an operation. */
  readonly onTargetUsed?: ((target: RepoTarget, contributed: boolean) => void | Promise<void>) | undefined;
}

export interface DetectedRepo {
  readonly target: RepoTarget;
  readonly hostId: string;
}

export interface CheckoutContext {
  readonly hostId: string;
  readonly cwd: string;
  readonly environmentId: string | null;
  readonly isEnvironmentRoot: boolean;
  readonly threadTitle: string | null;
  readonly target: RepoTarget;
}

function normalizeCompareHost(provider: ProviderKind, host: string | null | undefined): string {
  const trimmed = host?.trim().toLowerCase() ?? "";
  if (trimmed.length === 0) return provider === "github" ? "github.com" : "gitlab.com";
  return trimmed;
}

function sameRepoTarget(a: RepoTarget, b: RepoTarget): boolean {
  return (
    a.provider === b.provider &&
    normalizeCompareHost(a.provider, a.host) === normalizeCompareHost(b.provider, b.host) &&
    a.repository.trim().replace(/\.git$/, "").toLowerCase() ===
      b.repository.trim().replace(/\.git$/, "").toLowerCase()
  );
}

export interface ListInput {
  readonly state: "open" | "closed" | "merged" | "all";
  readonly author?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly limit: number;
}

export interface CreateInput {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly base?: string | undefined;
  readonly head?: string | undefined;
  readonly draft: boolean;
  /** Derive title/body from the branch's commits instead of asking for them. */
  readonly fill: boolean;
}

export interface UpdateInput {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
}

export interface MergeInput {
  readonly method: CrMergeMethod;
  readonly auto: boolean;
  readonly deleteBranch: boolean;
  readonly disableAuto: boolean;
  readonly expectedHeadSha?: string | undefined;
}

export interface ReviewInput {
  readonly verdict: "approve" | "request-changes" | "comment";
  readonly body?: string | undefined;
}

export interface TagInput {
  readonly add: readonly string[];
  readonly remove: readonly string[];
}

export class MrService {
  private readonly hostIdPromise: Promise<string>;
  private readonly runnerPromise: Promise<HostRunner>;

  constructor(
    private readonly bb: BbPluginApi,
    private readonly context: ServiceContext,
    private readonly paths: Partial<Record<"gh" | "glab", string>> = {},
  ) {
    this.hostIdPromise =
      context.hostId != null && context.hostId.length > 0
        ? Promise.resolve(context.hostId)
        : resolveHostId(bb, context.threadId);
    this.runnerPromise = this.hostIdPromise.then(
      (hostId) => new HostRunner(bb, hostId, paths),
    );
  }

  private async runner(): Promise<HostRunner> {
    return await this.runnerPromise;
  }

  runnerForHost(hostId: string): HostRunner {
    return new HostRunner(this.bb, hostId, this.paths);
  }

  private detectionDeps(runner: HostRunner, timeoutMs?: number) {
    return {
      remoteUrl: async (cwd: string): Promise<string | null> => {
        const result = await runner.run({
          tool: "git",
          args: ["remote", "get-url", "origin"],
          cwd,
          timeoutMs,
        });
        if (result.exitCode !== 0) return null;
        return result.stdout.trim() || null;
      },
      glabHosts: async (): Promise<string[]> => {
        try {
          return (await GitLabAuth.hosts(runner)).map((entry) => entry.host);
        } catch {
          return [];
        }
      },
      ghHosts: async (): Promise<string[]> => {
        try {
          return (await GitHubAuth.hosts(runner)).map((entry) => entry.host);
        } catch {
          return [];
        }
      },
    };
  }

  private async target(input: TargetInput, contributed = false): Promise<RepoTarget> {
    const runner = await this.runner();
    const resolved = await resolveTarget(
      { github: input.github, gitlab: input.gitlab, host: input.host, cwd: this.context.cwd ?? undefined },
      this.detectionDeps(runner),
    );
    await this.context.onTargetUsed?.(resolved, contributed);
    return resolved;
  }

  private async github(target: RepoTarget): Promise<GitHubProvider> {
    return new GitHubProvider(await this.runner(), this.context.cwd ?? undefined);
  }

  private async gitlab(target: RepoTarget): Promise<GitLabProvider> {
    return new GitLabProvider(await this.runner(), this.context.cwd ?? undefined);
  }

  capabilities(target: RepoTarget): ProviderCapabilities {
    return target.provider === "github" ? GITHUB_CAPABILITIES : GITLAB_CAPABILITIES;
  }

  /** Check the view/merge/tag target exists and the operation is declared. */
  private async requireCapability(
    target: RepoTarget,
    capability: keyof ProviderCapabilities,
    operation: string,
  ): Promise<void> {
    const capabilities = this.capabilities(target);
    if (capabilities[capability] === false) {
      throw new MrError(
        `${target.provider === "gitlab" ? "GitLab" : "GitHub"} does not support ${operation} here yet.`,
        "unsupported",
      );
    }
  }

  /**
   * Best-effort repository detection for the side panel and `#` mention
   * autocomplete: inspects the thread's checkout (or an immediate child repo
   * inside a personal workspace), then falls back to the project's git remote
   * or default source. Never throws.
   */
  async detectWithHost(
    input: TargetInput = {},
    options: { preferredRepository?: string | null; timeoutMs?: number } = {},
  ): Promise<DetectedRepo | null> {
    const timeoutMs = options.timeoutMs ?? 4_000;
    try {
      // Explicit repository flags take precedence.
      if (
        (input.github != null && input.github.trim().length > 0) ||
        (input.gitlab != null && input.gitlab.trim().length > 0)
      ) {
        const hostId = await this.hostIdPromise;
        return { target: await this.target(input), hostId };
      }

      let resolvedProjectId: string | null = this.context.projectId ?? null;
      let envHostId: string | null = this.context.hostId ?? null;
      let envPath: string | null = this.context.cwd ?? null;

      if (this.context.threadId != null && this.context.threadId.length > 0) {
        try {
          const thread = await this.bb.sdk.threads.get({ threadId: this.context.threadId });
          resolvedProjectId ??= thread.projectId;
          if (thread.environmentId != null && (envPath == null || envPath.length === 0 || envHostId == null)) {
            const environment = await this.bb.sdk.environments.get({ environmentId: thread.environmentId });
            envHostId ??= environment.hostId;
            if (envPath == null || envPath.length === 0) envPath = environment.path;
          }
        } catch {
          // Fall through to project/primary detection.
        }
      }

      // 1. Check the checkout directory itself, and if it is a workspace
      // folder holding a cloned repo (e.g. Personal workspace), scan direct
      // child directories.
      if (envPath != null && envPath.length > 0) {
        const hostId = envHostId ?? (await this.hostIdPromise);
        const runner = new HostRunner(this.bb, hostId, this.paths);
        const deps = this.detectionDeps(runner, timeoutMs);
        const directUrl = await deps.remoteUrl(envPath).catch(() => null);
        if (directUrl != null) {
          try {
            return { target: await resolveTargetFromRemoteUrl(directUrl, deps), hostId };
          } catch {
            // Unrecognized remote URL; keep trying fallbacks.
          }
        }
        const childTarget = await this.detectChildRepo(hostId, envPath, deps, options.preferredRepository);
        if (childTarget != null) return { target: childTarget, hostId };
      }

      // 2. Project metadata (covers new-thread composers and standard projects).
      if (resolvedProjectId != null && resolvedProjectId.length > 0) {
        try {
          const project = await this.bb.sdk.projects.get({ projectId: resolvedProjectId });
          const defaultSource = project.sources.find((source) => source.isDefault) ?? project.sources[0] ?? null;
          const hostId = envHostId ?? defaultSource?.hostId ?? (await this.hostIdPromise);
          const runner = new HostRunner(this.bb, hostId, this.paths);
          const deps = this.detectionDeps(runner, timeoutMs);

          if (project.gitRemoteUrl != null && project.gitRemoteUrl.trim().length > 0) {
            try {
              return { target: await resolveTargetFromRemoteUrl(project.gitRemoteUrl, deps), hostId };
            } catch {
              // Unrecognized remote URL; try source checkout path.
            }
          }
          if (defaultSource != null && defaultSource.path.length > 0) {
            const sourceUrl = await deps.remoteUrl(defaultSource.path).catch(() => null);
            if (sourceUrl != null) {
              try {
                return { target: await resolveTargetFromRemoteUrl(sourceUrl, deps), hostId };
              } catch {
                // Fall through.
              }
            }
          }
        } catch {
          // Project lookup failed or personal project has no git remote.
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  private async detectChildRepoWithPath(
    hostId: string,
    workspacePath: string,
    deps: ReturnType<MrService["detectionDeps"]>,
    preferredRepository?: string | null,
  ): Promise<{ target: RepoTarget; cwd: string } | null> {
    try {
      const listing = await this.bb.sdk.hosts.directory({ hostId, path: workspacePath });
      const candidates = listing.entries
        .filter((entry) => entry.kind === "directory" && !entry.name.startsWith(".") && entry.name !== "node_modules")
        .slice(0, 8);
      if (candidates.length === 0) return null;
      const results = await Promise.all(
        candidates.map(async (entry): Promise<{ target: RepoTarget; cwd: string } | null> => {
          try {
            const url = await deps.remoteUrl(entry.path);
            if (url == null) return null;
            return { target: await resolveTargetFromRemoteUrl(url, deps), cwd: entry.path };
          } catch {
            return null;
          }
        }),
      );
      const repos = results.filter((repo): repo is { target: RepoTarget; cwd: string } => repo !== null);
      if (repos.length === 0) return null;
      if (preferredRepository != null && preferredRepository.length > 0) {
        const preferred = repos.find(
          (repo) => repo.target.repository.toLowerCase() === preferredRepository.toLowerCase(),
        );
        if (preferred != null) return preferred;
      }
      return repos[0] ?? null;
    } catch {
      return null;
    }
  }

  private async detectChildRepo(
    hostId: string,
    workspacePath: string,
    deps: ReturnType<MrService["detectionDeps"]>,
    preferredRepository?: string | null,
  ): Promise<RepoTarget | null> {
    return (await this.detectChildRepoWithPath(hostId, workspacePath, deps, preferredRepository))?.target ?? null;
  }

  /**
   * Resolve the thread's live git checkout directory (either the environment
   * root or a direct child repo inside a personal workspace), verifying it
   * matches `preferredTarget` when given. Never throws.
   */
  async resolveCheckoutContext(preferredTarget?: TargetInput): Promise<CheckoutContext | null> {
    try {
      let explicitTarget: RepoTarget | null = null;
      if (
        (preferredTarget?.github != null && preferredTarget.github.trim().length > 0) ||
        (preferredTarget?.gitlab != null && preferredTarget.gitlab.trim().length > 0)
      ) {
        try {
          explicitTarget = await resolveTarget(
            {
              github: preferredTarget?.github,
              gitlab: preferredTarget?.gitlab,
              host: preferredTarget?.host,
            },
            this.detectionDeps(await this.runner()),
          );
        } catch {
          return null;
        }
      }

      let resolvedEnvironmentId: string | null = null;
      let envHostId: string | null = this.context.hostId ?? null;
      let envPath: string | null = this.context.cwd ?? null;
      let threadTitle: string | null = null;

      if (this.context.threadId != null && this.context.threadId.length > 0) {
        try {
          const thread = await this.bb.sdk.threads.get({ threadId: this.context.threadId });
          resolvedEnvironmentId = thread.environmentId ?? null;
          threadTitle = thread.title?.trim() || thread.titleFallback?.trim() || null;
          if (thread.environmentId != null) {
            const environment = await this.bb.sdk.environments.get({ environmentId: thread.environmentId });
            envHostId ??= environment.hostId;
            if (envPath == null || envPath.length === 0) envPath = environment.path;
          }
        } catch {
          return null;
        }
      }

      if (envPath == null || envPath.length === 0) return null;

      const hostId = envHostId ?? (await this.hostIdPromise);
      const runner = new HostRunner(this.bb, hostId, this.paths);
      const deps = this.detectionDeps(runner, 4_000);

      const directUrl = await deps.remoteUrl(envPath).catch(() => null);
      if (directUrl != null) {
        try {
          const target = await resolveTargetFromRemoteUrl(directUrl, deps);
          if (explicitTarget != null && !sameRepoTarget(target, explicitTarget)) {
            return null;
          }
          return {
            hostId,
            cwd: envPath,
            environmentId: resolvedEnvironmentId,
            isEnvironmentRoot: true,
            threadTitle,
            target,
          };
        } catch {
          return null;
        }
      }

      const child = await this.detectChildRepoWithPath(
        hostId,
        envPath,
        deps,
        explicitTarget?.repository ?? null,
      );
      if (child == null) return null;
      if (explicitTarget != null && !sameRepoTarget(child.target, explicitTarget)) {
        return null;
      }
      return {
        hostId,
        cwd: child.cwd,
        environmentId: resolvedEnvironmentId,
        isEnvironmentRoot: false,
        threadTitle,
        target: child.target,
      };
    } catch {
      return null;
    }
  }

  /**
   * Best-effort repository detection for the side panel: the thread's
   * checkout origin, or null when there is nothing to read. Never throws.
   */
  async detect(input: TargetInput = {}): Promise<RepoTarget | null> {
    return (await this.detectWithHost(input))?.target ?? null;
  }

  async listMentions(
    target: RepoTarget,
    limit: number,
    timeoutMs?: number,
  ): Promise<CrMentionCandidate[]> {
    if (target.provider === "github") {
      return await (await this.github(target)).listMentions(target, limit, timeoutMs);
    }
    return await (await this.gitlab(target)).listMentions(target, limit, timeoutMs);
  }

  async viewMention(
    target: RepoTarget,
    number: number,
    timeoutMs?: number,
  ): Promise<CrMentionCandidate | null> {
    if (target.provider === "github") {
      return await (await this.github(target)).viewMention(target, number, timeoutMs);
    }
    return await (await this.gitlab(target)).viewMention(target, number, timeoutMs);
  }

  async list(input: TargetInput & ListInput): Promise<CrSummary[]> {
    const target = await this.target(input);
    if (target.provider === "github") {
      return await (await this.github(target)).list(target, input);
    }
    return await (await this.gitlab(target)).list(target, input);
  }

  async findOpenByHead(target: RepoTarget, headBranch: string): Promise<CrSummary | null> {
    if (target.provider === "github") {
      return await (await this.github(target)).findOpenByHead(target, headBranch);
    }
    return await (await this.gitlab(target)).findOpenByHead(target, headBranch);
  }

  async view(
    input: TargetInput & { number: number; withComments: number; withDiff: boolean },
  ): Promise<CrDetail> {
    const target = await this.target(input);
    if (target.provider === "github") {
      const gh = await this.github(target);
      const detail = await gh.view(target, input.number);
      const comments = await gh.comments(target, input.number, input.withComments);
      const diff = input.withDiff ? await gh.diff(target, input.number) : null;
      return { ...detail, comments, diff };
    }
    const glab = await this.gitlab(target);
    const detail = await glab.detail(target, input.number, { comments: input.withComments });
    if (!input.withDiff) return { ...detail, diff: null };
    return detail;
  }

  async create(input: TargetInput & CreateInput): Promise<CrSummary> {
    const target = await this.target(input, true);
    if (target.provider === "github") {
      // gh derives title and body from the branch's commits itself.
      if (input.title == null && !input.fill) {
        throw new MrError(
          "A pull request needs a title. Pass --title, or use --fill to take it from the commits.",
          "failed",
        );
      }
      const gh = await this.github(target);
      return await gh.create(target, {
        title: input.title,
        body: input.body,
        base: input.base,
        head: input.head,
        draft: input.draft,
        fill: input.fill && input.title == null,
      });
    }
    let title = input.title;
    let body = input.body;
    if ((title == null || title.trim().length === 0) && input.fill) {
      const derived = await this.fillCommits();
      if (derived !== null) {
        title = derived.title;
        body ??= derived.body;
      }
    }
    if (title == null || title.trim().length === 0) {
      throw new MrError(
        "Creating a merge request needs a title. Pass --title, or use --fill to take it from the commits.",
        "failed",
      );
    }
    const head = input.head;
    if (head == null || head.length === 0) {
      throw new MrError(
        "Creating a GitLab merge request needs --head <source-branch>; run it inside the checkout, or pass the branch explicitly.",
        "failed",
      );
    }
    const base = input.base ?? "main";
    const glab = await this.gitlab(target);
    return await glab.create(target, { title, body, base, head, draft: input.draft });
  }

  /** `--fill` for GitLab: title from the newest commit, body from the rest. */
  private async fillCommits(baseRef?: string): Promise<{ title: string; body: string } | null> {
    const runner = await this.runner();
    const cwd = this.context.cwd;
    if (cwd == null || cwd.length === 0) return null;
    const args =
      baseRef != null && baseRef.length > 0
        ? ["log", "--format=%x1e%s%x1f%b", "-n", "10", `${baseRef}..HEAD`]
        : ["log", "--format=%x1e%s%x1f%b", "-n", "10", "HEAD"];
    let result = await runner.run({ tool: "git", args, cwd });
    if ((result.exitCode !== 0 || result.stdout.trim().length === 0) && baseRef != null) {
      result = await runner.run({
        tool: "git",
        args: ["log", "--format=%x1e%s%x1f%b", "-n", "10", "HEAD"],
        cwd,
      });
    }
    if (result.exitCode !== 0) return null;
    const entries = result.stdout
      .split("\x1e")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (entries.length === 0) return null;
    const [newestRaw, ...rest] = entries;
    const [newestSubject = "", newestBodyRaw = ""] = (newestRaw ?? "").split("\x1f");
    const title = newestSubject.trim();
    if (title.length === 0) return null;
    const newestBody = newestBodyRaw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const others = rest
      .map((entry) => entry.split("\x1f")[0]?.trim() ?? "")
      .filter((subject) => subject.length > 0)
      .map((subject) => `- ${subject}`);
    const parts = [...newestBody, ...others];
    return { title, body: parts.length > 0 ? parts.join("\n") : "" };
  }

  async comment(input: TargetInput & { number: number; body: string }): Promise<void> {
    const target = await this.target(input, true);
    if (target.provider === "github") {
      return await (await this.github(target)).comment(target, input.number, input.body);
    }
    return await (await this.gitlab(target)).comment(target, input.number, input.body);
  }

  async review(input: TargetInput & { number: number } & ReviewInput): Promise<void> {
    const target = await this.target(input, true);
    if (input.verdict === "request-changes") {
      await this.requireCapability(target, "requestChanges", "requesting changes");
    }
    if (target.provider === "github") {
      return await (await this.github(target)).review(target, input.number, input.verdict, input.body);
    }
    return await (await this.gitlab(target)).review(target, input.number, input.verdict, input.body);
  }

  async merge(input: TargetInput & { number: number } & MergeInput): Promise<CrSummary> {
    const target = await this.target(input, true);
    const capabilities = this.capabilities(target);
    if (!capabilities.mergeMethods.includes(input.method) && !(input.auto === true || input.disableAuto === true)) {
      throw new MrError(
        `${target.provider === "gitlab" ? "GitLab" : "GitHub"} supports the merge methods ${capabilities.mergeMethods.join(", ")}, not "${input.method}".`,
        "unsupported",
      );
    }
    if (target.provider === "github") {
      return await (await this.github(target)).merge(target, input.number, {
        method: input.method,
        auto: input.auto,
        deleteBranch: input.deleteBranch,
        disableAuto: input.disableAuto,
        expectedHeadSha: input.expectedHeadSha,
      });
    }
    return await (await this.gitlab(target)).merge(target, input.number, {
      method: input.method,
      auto: input.auto,
      deleteBranch: input.deleteBranch,
      disableAuto: input.disableAuto,
      expectedHeadSha: input.expectedHeadSha,
    });
  }

  async setState(
    input: TargetInput & { number: number; action: "ready" | "draft" | "close" | "reopen"; comment?: string | undefined },
  ): Promise<CrSummary> {
    const target = await this.target(input, true);
    if (input.action === "ready" || input.action === "draft") {
      await this.requireCapability(target, "readyDraft", "draft/ready");
    }
    if (target.provider === "github") {
      return await (await this.github(target)).setState(target, input.number, input.action, input.comment);
    }
    return await (await this.gitlab(target)).setState(target, input.number, input.action);
  }

  async setLabels(input: TargetInput & { number: number } & TagInput): Promise<CrSummary> {
    const target = await this.target(input, true);
    if (target.provider === "github") {
      return await (await this.github(target)).setLabels(target, input.number, input);
    }
    return await (await this.gitlab(target)).setLabels(target, input.number, input);
  }

  async update(input: TargetInput & { number: number } & UpdateInput): Promise<CrSummary> {
    const target = await this.target(input, true);
    const title = input.title === undefined ? undefined : input.title.trim();
    if (title !== undefined && title.length === 0) {
      throw new MrError("A change request title cannot be empty.", "failed");
    }
    if (title === undefined && input.body === undefined) {
      throw new MrError("Provide a new title or description to update.", "failed");
    }
    if (target.provider === "github") {
      return await (await this.github(target)).update(target, input.number, {
        title,
        body: input.body,
      });
    }
    return await (await this.gitlab(target)).update(target, input.number, {
      title,
      body: input.body,
    });
  }

  async repoLabels(input: TargetInput): Promise<CrLabel[]> {
    const target = await this.target(input);
    if (target.provider === "github") {
      return await (await this.github(target)).repoLabels(target);
    }
    return await (await this.gitlab(target)).repoLabels(target);
  }

  async updateBranch(input: TargetInput & { number: number }): Promise<void> {
    const target = await this.target(input, true);
    await this.requireCapability(target, "updateBranch", "updating the branch");
    if (target.provider === "github") {
      return await (await this.github(target)).updateBranch(target, input.number);
    }
    return await (await this.gitlab(target)).updateBranch(target, input.number);
  }

  async revert(input: TargetInput & { number: number }): Promise<CrSummary> {
    const target = await this.target(input, true);
    await this.requireCapability(target, "revert", "reverting");
    return await (await this.github(target)).revert(target, input.number);
  }

  /** gh/glab presence and auth on the resolved host, for `bb mr status`. */
  async status(): Promise<ToolAuth[]> {
    const runner = await this.runner();
    const results: ToolAuth[] = [];
    const ghHosts = await GitHubAuth.hostsSafe(runner);
    const glabHosts = await GitLabAuth.hostsSafe(runner);
    results.push({
      tool: "gh",
      installed: ghHosts.installed,
      version: ghHosts.version,
      hosts: ghHosts.hosts,
    });
    results.push({
      tool: "glab",
      installed: glabHosts.installed,
      version: glabHosts.version,
      hosts: glabHosts.hosts,
    });
    return results;
  }
}

const GITHUB_CAPS: ProviderCapabilities = GITHUB_CAPABILITIES;

const GITLAB_CAPS: ProviderCapabilities = GITLAB_CAPABILITIES;

/** `gh auth status` parsing: "Logged in to github.com account user". */
export const GitHubAuth = {
  async hosts(runner: HostRunner): Promise<{ host: string; account: string | null }[]> {
    const result = await runner.run({ tool: "gh", args: ["auth", "status"] });
    // gh exits non-zero when some configured host fails; judge by the text.
    const hosts: { host: string; account: string | null }[] = [];
    const text = `${result.stdout}\n${result.stderr}`;
    const seen = new Set<string>();
    for (const line of text.split("\n")) {
      const match = /Logged in to (\S+) account (\S+)/i.exec(line) ?? /Logged in to (\S+) as (\S+)/i.exec(line);
      if (match !== null) {
        const key = `${match[1]?.toLowerCase()}:${match[2]}`;
        // gh prints one line per credential (a token and hosts.yml can both
        // name the same account); one line per host+account is enough.
        if (seen.has(key)) continue;
        seen.add(key);
        hosts.push({ host: match[1]?.toLowerCase() ?? "", account: match[2] ?? null });
      }
    }
    if (hosts.length === 0 && /not logged in|no accounts|To get started/.test(text) && result.exitCode !== 0) {
      throw new MrError(`gh is not logged in. ${text.trim()}`, "unauthenticated", HINT_GH_SETUP);
    }
    return hosts;
  },
  async hostsSafe(runner: HostRunner): Promise<{ installed: boolean; version: string | null; hosts: { host: string; account: string | null }[] }> {
    try {
      const probe = await runner.run({ tool: "gh", args: ["--version"], timeoutMs: 10_000 });
      if (probe.exitCode !== 0) {
        return { installed: false, version: null, hosts: [] };
      }
      const version = /gh version (\S+)/.exec(probe.stdout)?.[1] ?? null;
      try {
        return { installed: true, version, hosts: await GitHubAuth.hosts(runner) };
      } catch (error) {
        if (error instanceof MrError && error.code === "unauthenticated") {
          return { installed: true, version, hosts: [] };
        }
        throw error;
      }
    } catch {
      return { installed: false, version: null, hosts: [] };
    }
  },
};

/** `glab auth status` parsing: "Logged in to gitlab.com as user". */
export const GitLabAuth = {
  async hosts(runner: HostRunner): Promise<{ host: string; account: string | null }[]> {
    const result = await runner.run({ tool: "glab", args: ["auth", "status"] });
    const hosts: { host: string; account: string | null }[] = [];
    const text = `${result.stdout}\n${result.stderr}`;
    for (const line of text.split("\n")) {
      const match = /Logged in to (\S+) as\s+(\S+)/i.exec(line);
      if (match !== null) {
        hosts.push({ host: match[1]?.toLowerCase() ?? "", account: match[2]?.replace(/[()]/g, "") ?? null });
      }
    }
    if (hosts.length === 0 && result.exitCode !== 0) {
      throw new MrError(`glab is not logged in. ${text.trim()}`, "unauthenticated", HINT_GLAB_SETUP);
    }
    return hosts;
  },
  async hostsSafe(runner: HostRunner): Promise<{ installed: boolean; version: string | null; hosts: { host: string; account: string | null }[] }> {
    try {
      const probe = await runner.run({ tool: "glab", args: ["--version"], timeoutMs: 10_000 });
      if (probe.exitCode !== 0) {
        return { installed: false, version: null, hosts: [] };
      }
      const version = /glab version (\S+)/.exec(probe.stdout)?.[1] ?? null;
      try {
        return { installed: true, version, hosts: await GitLabAuth.hosts(runner) };
      } catch (error) {
        if (error instanceof MrError && error.code === "unauthenticated") {
          return { installed: true, version, hosts: [] };
        }
        throw error;
      }
    } catch {
      return { installed: false, version: null, hosts: [] };
    }
  },
};

export type { CrComment };
