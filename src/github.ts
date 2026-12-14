// The GitHub provider: every operation goes through the `gh` CLI with
// machine-readable --json, run on the host that holds the gh credentials.
import { HINT_GH_SETUP, MrError } from "./errors.js";
import type { HostRunner } from "./exec.js";
import type { RepoTarget } from "./types.js";
import type {
  CrCheck,
  CrChecksState,
  CrComment,
  CrDetail,
  CrLabel,
  CrMentionCandidate,
  CrMergeMethod,
  CrReviewDecision,
  CrState,
  CrSummary,
} from "./types.js";
import { GITHUB_CAPABILITIES, type ProviderCapabilities } from "./types.js";

/** Lightweight field set for composer `#` autocomplete (omits slow GraphQL fields like mergeable). */
const GH_MENTION_FIELDS = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "headRefName",
  "baseRefName",
  "author",
  "updatedAt",
].join(",");

const GH_LIST_FIELDS = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "headRefName",
  "baseRefName",
  "author",
  "labels",
  "createdAt",
  "updatedAt",
  "mergedAt",
  "closedAt",
  "additions",
  "deletions",
  "changedFiles",
  "mergeable",
  "reviewDecision",
  "autoMergeRequest",
].join(",");

const GH_VIEW_FIELDS =
  GH_LIST_FIELDS +
  ",body,reviews,assignees,reviewRequests,statusCheckRollup,headRefOid,commits";

/** gh's JSON fields are null when unset and lists when present. */
type Raw = Record<string, unknown>;

function rawString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function rawNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rawAuthor(value: unknown): string | null {
  if (value === null || typeof value !== "object") return null;
  return rawString((value as Raw).login);
}

function rawLabels(value: unknown): CrLabel[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((label): label is Raw => label !== null && typeof label === "object")
    .map((label) => ({ name: rawString(label.name) ?? "", color: rawString(label.color) }))
    .filter((label) => label.name.length > 0);
}

function toState(value: unknown): CrState {
  const state = rawString(value);
  if (state === "MERGED" || state === "merged") return "merged";
  if (state === "CLOSED" || state === "closed") return "closed";
  return "open";
}

function toMergeability(value: unknown): CrSummary["mergeability"] {
  const mergeable = rawString(value);
  if (mergeable === "MERGEABLE") return "mergeable";
  if (mergeable === "CONFLICTING") return "conflicting";
  return "unknown";
}

function toReviewDecision(value: unknown): CrReviewDecision {
  const decision = rawString(value);
  if (decision === "APPROVED") return "approved";
  if (decision === "CHANGES_REQUESTED") return "changes-requested";
  if (decision === "REVIEW_REQUIRED") return "review-required";
  return "none";
}

function toChecks(rollup: unknown): { checks: CrCheck[]; state: CrChecksState } {
  const entries = Array.isArray(rollup) ? rollup : [];
  const checks: CrCheck[] = entries
    .filter((entry): entry is Raw => entry !== null && typeof entry === "object")
    .map((entry) => {
      // CheckRuns carry `name`; StatusContexts carry `context`.
      const rawName = rawString(entry.name) ?? rawString(entry.context) ?? "check";
      const url = rawString(entry.detailsUrl ?? entry.targetUrl);
      const workflow = rawString(entry.workflowName);
      const label = workflow !== null ? `${workflow} / ${rawName}` : rawName;
      // gh statusCheckRollup: each entry is a check run or a status context.
      const status = rawString(entry.status);
      const conclusion = rawString(entry.conclusion);
      let state: CrCheck["state"];
      switch (conclusion ?? status) {
        case "SUCCESS":
          state = "success";
          break;
        case "FAILURE":
        case "TIMED_OUT":
        case "STARTUP_FAILURE":
          state = "failure";
          break;
        case "SKIPPED":
          state = "skipped";
          break;
        case "NEUTRAL":
          state = "neutral";
          break;
        default:
          state = "pending";
      }
      return { name: label, state, url, detail: null };
    });
  let state: CrChecksState = "none";
  if (checks.length > 0) {
    if (checks.some((check) => check.state === "failure")) state = "failing";
    else if (checks.some((check) => check.state === "pending")) state = "pending";
    else state = "passing";
  }
  return { checks, state };
}

function toMentionCandidate(repository: string, raw: Raw): CrMentionCandidate {
  return {
    provider: "github",
    repository,
    number: rawNumber(raw.number) ?? 0,
    title: rawString(raw.title) ?? "",
    url: rawString(raw.url) ?? "",
    state: toState(raw.state),
    isDraft: raw.isDraft === true,
    headBranch: rawString(raw.headRefName) ?? "",
    baseBranch: rawString(raw.baseRefName) ?? "",
    author: rawAuthor(raw.author),
    updatedAt: rawString(raw.updatedAt) ?? "",
  };
}

function toSummary(repository: string, raw: Raw): CrSummary {
  const { checks, state: checksState } = toChecks(raw.statusCheckRollup);
  const autoMerge = raw.autoMergeRequest;
  const iso = (value: unknown): string | null => {
    // gh returns ISO instants; keep them as given.
    return rawString(value);
  };
  return {
    provider: "github",
    repository,
    number: rawNumber(raw.number) ?? 0,
    title: rawString(raw.title) ?? "",
    url: rawString(raw.url) ?? "",
    state: toState(raw.state),
    isDraft: raw.isDraft === true,
    headBranch: rawString(raw.headRefName) ?? "",
    baseBranch: rawString(raw.baseRefName) ?? "",
    headSha: rawString(raw.headRefOid),
    author: rawAuthor(raw.author),
    createdAt: iso(raw.createdAt) ?? "",
    updatedAt: iso(raw.updatedAt) ?? "",
    mergedAt: iso(raw.mergedAt),
    closedAt: iso(raw.closedAt),
    additions: rawNumber(raw.additions),
    deletions: rawNumber(raw.deletions),
    changedFiles: rawNumber(raw.changedFiles),
    labels: rawLabels(raw.labels),
    reviewDecision: toReviewDecision(raw.reviewDecision),
    approvedBy: [],
    checksState,
    mergeability: toMergeability(raw.mergeable),
    autoMerge: autoMerge === null || autoMerge === undefined ? null : typeof autoMerge === "object",
    pipelineUrl: null,
  };
}

export function ghCapabilities(): ProviderCapabilities {
  return GITHUB_CAPABILITIES;
}

function repoArgs(target: RepoTarget): string[] {
  // GH_HOST selects an enterprise host; -R names the repository.
  return ["-R", target.repository];
}

function ghEnv(target: RepoTarget): Record<string, string> | undefined {
  return target.host != null && target.host.toLowerCase() !== "github.com"
    ? { GH_HOST: target.host }
    : undefined;
}

export class GitHubProvider {
  constructor(
    private readonly runner: HostRunner,
    private readonly cwd: string | undefined,
  ) {}

  private async gh(
    args: readonly string[],
    target: RepoTarget,
    options: { stdin?: string; slow?: boolean; timeoutMs?: number } = {},
  ): Promise<RunOutput> {
    const result = await this.runner.run({
      tool: "gh",
      args: [...repoArgs(target), ...args],
      cwd: this.cwd,
      stdin: options.stdin,
      env: ghEnv(target),
      slow: options.slow,
      timeoutMs: options.timeoutMs,
    });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }

  async listMentions(
    target: RepoTarget,
    limit: number,
    timeoutMs?: number,
  ): Promise<CrMentionCandidate[]> {
    const result = await this.gh(
      ["pr", "list", "--state", "all", "--limit", String(limit), "--json", GH_MENTION_FIELDS],
      target,
      { timeoutMs },
    );
    if (result.exitCode !== 0) throw ghFailure("list pull requests", result);
    const rows = JSON.parse(result.stdout) as Raw[];
    return rows.map((row) => toMentionCandidate(target.repository, row));
  }

  async viewMention(
    target: RepoTarget,
    number: number,
    timeoutMs?: number,
  ): Promise<CrMentionCandidate | null> {
    const result = await this.gh(
      ["pr", "view", String(number), "--json", GH_MENTION_FIELDS],
      target,
      { timeoutMs },
    );
    if (result.exitCode !== 0) {
      const error = ghFailure(`view ${ref(target, number)}`, result);
      if (error.code === "not-found") return null;
      throw error;
    }
    const raw = JSON.parse(result.stdout) as Raw;
    return toMentionCandidate(target.repository, raw);
  }

  async list(
    target: RepoTarget,
    input: { state: "open" | "closed" | "merged" | "all"; author?: string; labels?: readonly string[]; limit: number },
  ): Promise<CrSummary[]> {
    const args = ["pr", "list", "--state", input.state, "--limit", String(input.limit), "--json", GH_LIST_FIELDS];
    if (input.author != null && input.author.length > 0) args.push("--author", input.author);
    if (input.labels != null && input.labels.length > 0) args.push("--label", input.labels.join(","));
    const result = await this.gh(args, target);
    if (result.exitCode !== 0) throw ghFailure("list pull requests", result);
    const rows = JSON.parse(result.stdout) as Raw[];
    return rows.map((row) => toSummary(target.repository, row));
  }

  async findOpenByHead(target: RepoTarget, headBranch: string): Promise<CrSummary | null> {
    const args = [
      "pr",
      "list",
      "--state",
      "open",
      "--head",
      headBranch,
      "--limit",
      "5",
      "--json",
      GH_LIST_FIELDS,
    ];
    const result = await this.gh(args, target);
    if (result.exitCode !== 0) throw ghFailure("find open pull request for branch", result);
    const rows = JSON.parse(result.stdout) as Raw[];
    const summaries = rows.map((row) => toSummary(target.repository, row));
    return summaries.find((row) => row.state === "open" && row.headBranch === headBranch) ?? null;
  }

  async view(target: RepoTarget, number: number): Promise<CrDetail> {
    const result = await this.gh(["pr", "view", String(number), "--json", GH_VIEW_FIELDS], target);
    if (result.exitCode !== 0) throw ghFailure(`view ${ref(target, number)}`, result);
    const raw = JSON.parse(result.stdout) as Raw;
    const summary = toSummary(target.repository, raw);
    const { checks, state: checksState } = toChecks(raw.statusCheckRollup);
    const comments: CrComment[] = [];
    // gh pr view --json has no comment list; conversation comes from the API
    // endpoint through `gh api`, which is the same credential.
    const reviewers = Array.isArray(raw.reviewRequests)
      ? (raw.reviewRequests as Raw[]).map((entry) => rawAuthor(entry.requestedReviewer ?? entry) ?? "").filter((s) => s.length > 0)
      : [];
    const assignees = Array.isArray(raw.assignees)
      ? (raw.assignees as Raw[]).map((entry) => rawAuthor(entry) ?? "").filter((s) => s.length > 0)
      : [];
    return {
      ...summary,
      body: typeof raw.body === "string" ? raw.body : "",
      reviewers,
      assignees,
      comments,
      commentsTruncated: false,
      checks,
      checksState,
      diff: null,
      diffTruncated: false,
    };
  }

  async diff(target: RepoTarget, number: number): Promise<string> {
    const result = await this.gh(["pr", "diff", String(number)], target);
    if (result.exitCode !== 0) throw ghFailure(`diff ${ref(target, number)}`, result);
    return result.stdout;
  }

  async comments(target: RepoTarget, number: number, limit: number): Promise<CrComment[]> {
    const result = await this.runner.run({
      tool: "gh",
      args: [
        "api",
        `repos/${target.repository}/issues/${number}/comments?per_page=${Math.min(limit, 100)}`,
      ],
      cwd: this.cwd,
      env: ghEnv(target),
    });
    if (result.exitCode !== 0) throw ghFailure(`list comments on ${ref(target, number)}`, result);
    const rows = JSON.parse(result.stdout) as Raw[];
    return rows.map((row) => ({
      author: rawAuthor(row.user),
      body: typeof row.body === "string" ? row.body : "",
      createdAt: rawString(row.created_at) ?? "",
      url: rawString(row.html_url),
    }));
  }

  async create(
    target: RepoTarget,
    input: {
      title?: string | undefined;
      body?: string | undefined;
      base?: string | undefined;
      head?: string | undefined;
      draft: boolean;
      fill: boolean;
    },
  ): Promise<CrSummary> {
    const args = ["pr", "create"];
    if (input.title != null) args.push("--title", input.title);
    const passBodyStdin = !input.fill || input.body != null;
    if (passBodyStdin) args.push("--body-file", "-");
    if (input.base != null) args.push("--base", input.base);
    if (input.head != null) args.push("--head", input.head);
    if (input.draft) args.push("--draft");
    if (input.fill) args.push("--fill");
    const result = await this.gh(args, target, {
      stdin: passBodyStdin ? (input.body ?? "") : undefined,
      slow: true,
    });
    if (result.exitCode !== 0) throw ghFailure("create the pull request", result);
    // gh prints the PR URL; fetch the full summary by finding that PR.
    const urlMatch = /https:\/\/\S+\/pull\/(\d+)/.exec(result.stdout);
    if (urlMatch === null || urlMatch[1] === undefined) {
      throw new MrError(
        `The pull request was created but its number could not be read from: ${result.stdout.trim()}`,
        "failed",
      );
    }
    return await this.view(target, Number(urlMatch[1]));
  }

  async comment(target: RepoTarget, number: number, body: string): Promise<void> {
    const result = await this.gh(["pr", "comment", String(number), "--body-file", "-"], target, {
      stdin: body,
    });
    if (result.exitCode !== 0) throw ghFailure(`comment on ${ref(target, number)}`, result);
  }

  async review(
    target: RepoTarget,
    number: number,
    verdict: "approve" | "request-changes" | "comment",
    body: string | undefined,
  ): Promise<void> {
    const flag = verdict === "approve" ? "--approve" : verdict === "request-changes" ? "--request-changes" : "--comment";
    const args = ["pr", "review", String(number), flag];
    if (body != null && body.length > 0) args.push("--body-file", "-");
    const result = await this.gh(args, target, { stdin: body ?? "" });
    if (result.exitCode !== 0) throw ghFailure(`review ${ref(target, number)}`, result);
  }

  async merge(
    target: RepoTarget,
    number: number,
    input: {
      method: CrMergeMethod;
      auto: boolean;
      deleteBranch: boolean;
      disableAuto: boolean;
      expectedHeadSha?: string | undefined;
    },
  ): Promise<CrSummary> {
    if (input.disableAuto) {
      const result = await this.gh(["pr", "merge", String(number), "--disable-auto"], target, { slow: true });
      if (result.exitCode !== 0) throw ghFailure(`disable auto-merge on ${ref(target, number)}`, result);
      return await this.view(target, number);
    }
    if (input.expectedHeadSha != null) {
      const current = await this.headSha(target, number);
      if (!current.toLowerCase().startsWith(input.expectedHeadSha.toLowerCase()) &&
          !input.expectedHeadSha.toLowerCase().startsWith(current.toLowerCase())) {
        throw new MrError(
          `${ref(target, number)} is at ${current.slice(0, 12)}, not the expected ${input.expectedHeadSha.slice(0, 12)}. ` +
            "The branch moved since it was read; re-read it before merging.",
          "conflict",
        );
      }
    }
    const methodFlag = input.method === "squash" ? "--squash" : input.method === "rebase" ? "--rebase" : "--merge";
    const args = ["pr", "merge", String(number), methodFlag];
    if (input.auto) args.push("--auto");
    if (input.deleteBranch) args.push("--delete-branch");
    const result = await this.gh(args, target, { slow: true });
    if (result.exitCode !== 0) throw ghFailure(`merge ${ref(target, number)}`, result);
    return await this.view(target, number);
  }

  async headSha(target: RepoTarget, number: number): Promise<string> {
    const result = await this.gh(["pr", "view", String(number), "--json", "headRefOid"], target);
    if (result.exitCode !== 0) throw ghFailure(`read the head of ${ref(target, number)}`, result);
    const raw = JSON.parse(result.stdout) as Raw;
    return rawString(raw.headRefOid) ?? "";
  }

  async setState(
    target: RepoTarget,
    number: number,
    action: "ready" | "draft" | "close" | "reopen",
    comment: string | undefined,
  ): Promise<CrSummary> {
    const args =
      action === "ready"
        ? ["pr", "ready", String(number)]
        : action === "draft"
          ? ["pr", "ready", String(number), "--undo"]
          : action === "close"
            ? ["pr", "close", String(number)]
            : ["pr", "reopen", String(number)];
    const result = await this.gh(args, target);
    if (result.exitCode !== 0) throw ghFailure(`${action} ${ref(target, number)}`, result);
    if (action === "close" && comment != null && comment.length > 0) {
      await this.comment(target, number, comment);
    }
    return await this.view(target, number);
  }

  async update(
    target: RepoTarget,
    number: number,
    input: { title?: string | undefined; body?: string | undefined },
  ): Promise<CrSummary> {
    const args = ["pr", "edit", String(number)];
    if (input.title !== undefined) args.push("--title", input.title);
    if (input.body !== undefined) args.push("--body-file", "-");
    const result = await this.gh(args, target, { stdin: input.body });
    if (result.exitCode !== 0) throw ghFailure(`update ${ref(target, number)}`, result);
    return await this.view(target, number);
  }

  async setLabels(
    target: RepoTarget,
    number: number,
    input: { add: readonly string[]; remove: readonly string[] },
  ): Promise<CrSummary> {
    const args = ["pr", "edit", String(number)];
    if (input.add.length > 0) args.push("--add-label", input.add.join(","));
    if (input.remove.length > 0) args.push("--remove-label", input.remove.join(","));
    const result = await this.gh(args, target);
    if (result.exitCode !== 0) throw ghFailure(`change labels on ${ref(target, number)}`, result);
    return await this.view(target, number);
  }

  async repoLabels(target: RepoTarget): Promise<CrLabel[]> {
    const result = await this.gh(
      ["label", "list", "--json", "name,color,description", "--limit", "200"],
      target,
    );
    if (result.exitCode !== 0) throw ghFailure(`list labels of ${target.repository}`, result);
    const rows = JSON.parse(result.stdout) as Raw[];
    return rows.map((row) => ({ name: rawString(row.name) ?? "", color: rawString(row.color) }));
  }

  async updateBranch(target: RepoTarget, number: number): Promise<void> {
    const result = await this.gh(["pr", "update-branch", String(number)], target, { slow: true });
    if (result.exitCode !== 0) throw ghFailure(`update the branch of ${ref(target, number)}`, result);
  }

  async revert(target: RepoTarget, number: number): Promise<CrSummary> {
    const result = await this.gh(["pr", "revert", String(number)], target, { slow: true });
    if (result.exitCode !== 0) throw ghFailure(`revert ${ref(target, number)}`, result);
    const urlMatch = /https:\/\/\S+\/pull\/(\d+)/.exec(result.stdout);
    if (urlMatch === null || urlMatch[1] === undefined) {
      throw new MrError(
        `The revert pull request was created but its number could not be read from: ${result.stdout.trim()}`,
        "failed",
      );
    }
    return await this.view(target, Number(urlMatch[1]));
  }
}

interface RunOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function ref(target: RepoTarget, number: number): string {
  return `${target.repository}#${number}`;
}

/** Map gh's exit behavior to an actionable error. */
function ghFailure(operation: string, result: RunOutput): MrError {
  const text = `${result.stderr}\n${result.stdout}`.trim();
  const lowered = text.toLowerCase();
  if (result.exitCode === 1 && lowered.includes("no pull requests match") ) {
    return new MrError(`Nothing matched that pull request query.`, "not-found");
  }
  if (lowered.includes("could not resolve to a pullrequest") || lowered.includes("not found") || lowered.includes("no pull request")) {
    return new MrError(`gh could not find that pull request for ${operation}.`, "not-found");
  }
  if (
    lowered.includes("gh auth") ||
    lowered.includes("authentication") ||
    lowered.includes("unauthorized") ||
    lowered.includes("bad credentials") ||
    lowered.includes("gh: not logged in")
  ) {
    return new MrError(`gh is not authenticated for ${operation}. ${text}`, "unauthenticated", HINT_GH_SETUP);
  }
  if (lowered.includes("can not approve your own pull request")) {
    return new MrError(
      "GitHub does not let you approve your own pull request. Ask for a review from someone else, or just merge it.",
      "conflict",
    );
  }
  if (lowered.includes("protected branch") || lowered.includes("not authorized") || lowered.includes("forbidden") || lowered.includes("required status checks")) {
    return new MrError(`GitHub refused ${operation}: ${text}`, "conflict");
  }
  return new MrError(`gh failed to ${operation}: ${text}`, "failed");
}

export { GH_LIST_FIELDS };
