// The service layer: one entry point per operation for both the CLI and the
// agent tools. It resolves the repo target, picks the provider, and refuses
// operations the provider has not declared.
import { HostRunner, resolveHostId } from "./exec.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HINT_GH_SETUP, HINT_GLAB_SETUP, MrError } from "./errors.js";
import { GitHubProvider } from "./github.js";
import { GitLabProvider } from "./gitlab.js";
import { resolveTarget, type TargetInput } from "./resolve.js";
import { GITHUB_CAPABILITIES, GITLAB_CAPABILITIES } from "./types.js";
import type {
  CrComment,
  CrDetail,
  CrLabel,
  CrMergeMethod,
  CrSummary,
  ProviderCapabilities,
  RepoTarget,
  ToolAuth,
} from "./types.js";

export interface ServiceContext {
  readonly threadId?: string | null;
  readonly cwd?: string | null;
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
  private readonly runnerPromise: Promise<HostRunner>;

  constructor(
    private readonly bb: BbPluginApi,
    private readonly context: ServiceContext,
    paths: Partial<Record<"gh" | "glab", string>> = {},
  ) {
    this.runnerPromise = resolveHostId(bb, context.threadId).then(
      (hostId) => new HostRunner(bb, hostId, paths),
    );
  }

  private async runner(): Promise<HostRunner> {
    return await this.runnerPromise;
  }

  private async target(input: TargetInput): Promise<RepoTarget> {
    const runner = await this.runner();
    const detection = {
      remoteUrl: async (cwd: string): Promise<string | null> => {
        const result = await runner.run({
          tool: "git",
          args: ["remote", "get-url", "origin"],
          cwd,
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
    return await resolveTarget(
      { github: input.github, gitlab: input.gitlab, host: input.host, cwd: this.context.cwd ?? undefined },
      detection,
    );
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
   * Best-effort repository detection for the side panel: the thread's
   * checkout origin, or null when there is nothing to read. Never throws.
   * When the caller gave no cwd, the thread's own environment checkout is it.
   */
  async detect(input: TargetInput = {}): Promise<RepoTarget | null> {
    try {
      let context: MrService = this;
      if ((this.context.cwd == null || this.context.cwd.length === 0) && this.context.threadId != null) {
        try {
          const thread = await this.bb.sdk.threads.get({ threadId: this.context.threadId });
          if (thread.environmentId != null) {
            const environment = await this.bb.sdk.environments.get({ environmentId: thread.environmentId });
            context = new MrService(this.bb, { threadId: this.context.threadId, cwd: environment.path }, {});
          }
        } catch {
          // Fall through with the caller's context.
        }
      }
      return await context.target(input);
    } catch {
      return null;
    }
  }

  async list(input: TargetInput & ListInput): Promise<CrSummary[]> {
    const target = await this.target(input);
    if (target.provider === "github") {
      return await (await this.github(target)).list(target, input);
    }
    return await (await this.gitlab(target)).list(target, input);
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
    const target = await this.target(input);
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
  private async fillCommits(): Promise<{ title: string; body: string } | null> {
    const runner = await this.runner();
    const cwd = this.context.cwd;
    if (cwd == null || cwd.length === 0) return null;
    const result = await runner.run({
      tool: "git",
      args: ["log", "--format=%s%n%b", "-n", "10", "HEAD"],
      cwd,
    });
    if (result.exitCode !== 0) return null;
    const entries = result.stdout
      .split("\n\n")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (entries.length === 0) return null;
    const [newestSubject, ...newestBody] = (entries[0] ?? "").split("\n");
    const title = newestSubject?.trim() ?? "";
    if (title.length === 0) return null;
    const others = entries.slice(1).map((entry) => `- ${entry.split("\n")[0]?.trim() ?? ""}`);
    const parts = [
      ...newestBody.map((line) => line.trim()).filter((line) => line.length > 0),
      ...others.filter((line) => line.length > 2),
    ];
    return { title, body: parts.length > 0 ? parts.join("\n") : "" };
  }

  async comment(input: TargetInput & { number: number; body: string }): Promise<void> {
    const target = await this.target(input);
    if (target.provider === "github") {
      return await (await this.github(target)).comment(target, input.number, input.body);
    }
    return await (await this.gitlab(target)).comment(target, input.number, input.body);
  }

  async review(input: TargetInput & { number: number } & ReviewInput): Promise<void> {
    const target = await this.target(input);
    await this.requireCapability(target, "requestChanges", "requesting changes");
    if (target.provider === "github") {
      return await (await this.github(target)).review(target, input.number, input.verdict, input.body);
    }
    return await (await this.gitlab(target)).review(target, input.number, input.verdict, input.body);
  }

  async merge(input: TargetInput & { number: number } & MergeInput): Promise<CrSummary> {
    const target = await this.target(input);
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
    const target = await this.target(input);
    await this.requireCapability(target, "readyDraft", "draft/ready");
    if (target.provider === "github") {
      return await (await this.github(target)).setState(target, input.number, input.action, input.comment);
    }
    return await (await this.gitlab(target)).setState(target, input.number, input.action);
  }

  async setLabels(input: TargetInput & { number: number } & TagInput): Promise<CrSummary> {
    const target = await this.target(input);
    if (target.provider === "github") {
      return await (await this.github(target)).setLabels(target, input.number, input);
    }
    return await (await this.gitlab(target)).setLabels(target, input.number, input);
  }

  async repoLabels(input: TargetInput): Promise<CrLabel[]> {
    const target = await this.target(input);
    if (target.provider === "github") {
      return await (await this.github(target)).repoLabels(target);
    }
    return await (await this.gitlab(target)).repoLabels(target);
  }

  async updateBranch(input: TargetInput & { number: number }): Promise<void> {
    const target = await this.target(input);
    await this.requireCapability(target, "updateBranch", "updating the branch");
    if (target.provider === "github") {
      return await (await this.github(target)).updateBranch(target, input.number);
    }
    return await (await this.gitlab(target)).updateBranch(target, input.number);
  }

  async revert(input: TargetInput & { number: number }): Promise<CrSummary> {
    const target = await this.target(input);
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
