// The GitLab provider: merge requests through the `glab` CLI's REST passthrough
// (`glab api`), which returns stable JSON across glab versions and works with
// any instance glab is authenticated to. GraphQL goes through the same
// passthrough for the one mutation REST lacks (request changes).
import { HINT_GLAB_SETUP, MrError } from "./errors.js";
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
import { GITLAB_CAPABILITIES, type ProviderCapabilities } from "./types.js";

type Raw = Record<string, unknown>;

function rawString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function rawNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function iso(value: unknown): string | null {
  const text = rawString(value);
  if (text === null) return null;
  try {
    return new Date(text).toISOString();
  } catch {
    return text;
  }
}

function toState(value: unknown): CrState {
  const state = rawString(value);
  if (state === "merged") return "merged";
  if (state === "closed") return "closed";
  return "open";
}

function toMergeStatus(value: unknown, conflicts: unknown): CrSummary["mergeability"] {
  if (conflicts === true) return "conflicting";
  const status = rawString(value);
  if (status === null) return "unknown";
  if (status.startsWith("mergeable")) return "mergeable";
  if (status.includes("conflict")) return "conflicting";
  return "unknown";
}

function toReviewDecision(
  approvals: { required: number | null; given: string[] },
): CrReviewDecision {
  if (approvals.required != null && approvals.required > 0 && approvals.given.length >= approvals.required) {
    return "approved";
  }
  if (approvals.given.length > 0) return "approved";
  if (approvals.required != null && approvals.required > 0) return "review-required";
  return "none";
}

function labelsOf(value: unknown): CrLabel[] {
  const names = Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
  return names.map((name) => ({ name, color: null }));
}

function pipelineUrlOf(projectUrl: string | null, pipeline: Raw | null): string | null {
  const path = pipeline === null ? null : rawString(pipeline.web_url);
  return path ?? (projectUrl !== null && pipeline !== null && rawNumber(pipeline.id) !== null ? `${projectUrl}/-/pipelines/${rawNumber(pipeline.id)}` : null);
}

interface Approvals {
  required: number | null;
  given: string[];
}

function approvalsOf(raw: Raw): Approvals {
  const requiredRaw = rawNumber(raw.approvals_required);
  const approvedBy = Array.isArray(raw.approved_by)
    ? (raw.approved_by as Raw[])
        .map((entry) => {
          const user = entry.user;
          return typeof user === "object" && user !== null ? rawString((user as Raw).username) : null;
        })
        .filter((name): name is string => name !== null)
    : [];
  return { required: requiredRaw, given: approvedBy };
}

export function glabCapabilities(): ProviderCapabilities {
  return GITLAB_CAPABILITIES;
}

/** URL-encode a project path so `group/sub/proj` stays one segment. */
function projectSegment(repository: string): string {
  return encodeURIComponent(repository).replace(/%2F/gi, "%2F");
}

const MR_PATH = (repository: string) => `projects/${projectSegment(repository)}/merge_requests`;

export class GitLabProvider {
  constructor(
    private readonly runner: HostRunner,
    private readonly cwd: string | undefined,
  ) {}

  private async api(
    target: RepoTarget,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options: { body?: unknown; graphql?: { query: string; variables?: Raw }; slow?: boolean; timeoutMs?: number } = {},
  ): Promise<unknown> {
    const args = ["api"];
    if (options.graphql != null) {
      // GraphQL rides the dedicated subcommand; the REST passthrough cannot.
      args.push("graphql");
      if (target.host != null) args.push("--hostname", target.host);
      args.push("--method", "POST", "--input", "-");
    } else {
      if (method !== "GET") args.push("--method", method);
      if (target.host != null) args.push("--hostname", target.host);
      args.push(path);
      if (options.body != null) {
        // glab --input sends a raw body with no Content-Type header; GitLab rejects it with HTTP 415.
        args.push("--input", "-", "-H", "Content-Type: application/json");
      }
    }
    const stdin =
      options.graphql != null
        ? JSON.stringify({ query: options.graphql.query, variables: options.graphql.variables ?? {} })
        : options.body != null
          ? JSON.stringify(options.body)
          : undefined;
    const result = await this.runner.run({
      tool: "glab",
      args,
      cwd: this.cwd,
      stdin,
      slow: options.slow,
      timeoutMs: options.timeoutMs,
    });
    if (result.exitCode !== 0) throw glabFailure(method, path, result);
    const text = result.stdout.trim();
    if (text.length === 0) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  private async mrRaw(target: RepoTarget, iid: number): Promise<Raw> {
    const raw = await this.api(target, "GET", `${MR_PATH(target.repository)}/${iid}`);
    if (raw === null || typeof raw !== "object") {
      throw new MrError(`GitLab returned no merge request !${iid} for ${target.repository}.`, "not-found");
    }
    return raw as Raw;
  }

  private projectUrl(target: RepoTarget, raw: Raw): string | null {
    const webUrl = rawString(raw.web_url);
    if (webUrl !== null) return webUrl.replace(/\/-\/merge_requests\/.*$/, "").replace(/\/merge_requests\/.*$/, "");
    return target.host != null ? `https://${target.host}/${target.repository}` : null;
  }

  private toSummary(target: RepoTarget, raw: Raw): CrSummary {
    const approvals = approvalsOf(raw);
    const pipeline =
      raw.head_pipeline != null && typeof raw.head_pipeline === "object"
        ? (raw.head_pipeline as Raw)
        : null;
    const detailedStatus = rawString(raw.detailed_merge_status) ?? rawString(raw.merge_status) ?? "";
    const autoMerge =
      detailedStatus === "merge_when_pipeline_succeeds" || raw.merge_when_pipeline_succeeds === true
        ? true
        : null;
    return {
      provider: "gitlab",
      repository: target.repository,
      number: rawNumber(raw.iid) ?? 0,
      title: rawString(raw.title) ?? "",
      url: rawString(raw.web_url) ?? "",
      state: toState(raw.state),
      isDraft: raw.draft === true || isDraftTitle(rawString(raw.title) ?? ""),
      headBranch: rawString(raw.source_branch) ?? "",
      baseBranch: rawString(raw.target_branch) ?? "",
      headSha: rawString(raw.sha),
      author:
        raw.author != null && typeof raw.author === "object"
          ? rawString((raw.author as Raw).username)
          : null,
      createdAt: iso(raw.created_at) ?? "",
      updatedAt: iso(raw.updated_at) ?? "",
      mergedAt: iso(raw.merged_at),
      closedAt: iso(raw.closed_at),
      additions: null,
      deletions: null,
      changedFiles: null,
      labels: labelsOf(raw.labels),
      reviewDecision: toReviewDecision(approvals),
      approvedBy: approvals.given,
      checksState: pipeline === null ? null : pipelineState(rawString(pipeline.status)),
      mergeability: toMergeStatus(detailedStatus, raw.has_conflicts),
      autoMerge,
      pipelineUrl: pipelineUrlOf(this.projectUrl(target, raw), pipeline),
    };
  }

  async listMentions(
    target: RepoTarget,
    limit: number,
    timeoutMs?: number,
  ): Promise<CrMentionCandidate[]> {
    const params = new URLSearchParams({
      state: "all",
      order_by: "updated_at",
      sort: "desc",
      per_page: String(Math.min(limit, 100)),
    });
    const raw = await this.api(target, "GET", `${MR_PATH(target.repository)}?${params.toString()}`, { timeoutMs });
    if (!Array.isArray(raw)) return [];
    return (raw as Raw[]).slice(0, limit).map((row) => this.toSummary(target, row));
  }

  async viewMention(
    target: RepoTarget,
    iid: number,
    timeoutMs?: number,
  ): Promise<CrMentionCandidate | null> {
    try {
      const raw = await this.api(target, "GET", `${MR_PATH(target.repository)}/${iid}`, { timeoutMs });
      if (raw === null || typeof raw !== "object") return null;
      return this.toSummary(target, raw as Raw);
    } catch (error) {
      if (error instanceof MrError && error.code === "not-found") return null;
      throw error;
    }
  }

  async list(
    target: RepoTarget,
    input: { state: "open" | "closed" | "merged" | "all"; author?: string; labels?: readonly string[]; limit: number },
  ): Promise<CrSummary[]> {
    const params = new URLSearchParams({
      state: input.state === "open" ? "opened" : input.state,
      order_by: "updated_at",
      sort: "desc",
      per_page: String(Math.min(input.limit, 100)),
    });
    if (input.author != null && input.author.length > 0) params.set("author_username", input.author);
    if (input.labels != null && input.labels.length > 0) params.set("labels", input.labels.join(","));
    const raw = await this.api(target, "GET", `${MR_PATH(target.repository)}?${params.toString()}`);
    if (!Array.isArray(raw)) {
      throw new MrError(`GitLab returned an unreadable merge request list for ${target.repository}.`, "failed");
    }
    return (raw as Raw[])
      .map((row) => this.toSummary(target, row))
      .slice(0, input.limit);
  }

  async findOpenByHead(target: RepoTarget, headBranch: string): Promise<CrSummary | null> {
    const params = new URLSearchParams({
      state: "opened",
      source_branch: headBranch,
      order_by: "updated_at",
      sort: "desc",
      per_page: "5",
    });
    const raw = await this.api(target, "GET", `${MR_PATH(target.repository)}?${params.toString()}`);
    if (!Array.isArray(raw)) return null;
    const summaries = (raw as Raw[]).map((row) => this.toSummary(target, row));
    return summaries.find((row) => row.state === "open" && row.headBranch === headBranch) ?? null;
  }

  async detail(target: RepoTarget, iid: number, options: { comments: number }): Promise<CrDetail> {
    const raw = await this.mrRaw(target, iid);
    const summary = this.toSummary(target, raw);
    const approvals = approvalsOf(raw);
    const changes = await this.changes(target, iid);
    const comments = await this.notes(target, iid, options.comments);
    const checks = summary.pipelineUrl === null ? [] : await this.pipelineChecks(target, iid);
    return {
      ...summary,
      body: rawString(raw.description) ?? "",
      reviewers: reviewersOf(raw),
      assignees: assigneesOf(raw),
      comments,
      commentsTruncated: comments.length >= options.comments,
      checks,
      checksState: checks.length === 0 ? summary.checksState : checksStateOf(checks),
      diff: changes.patch,
      diffTruncated: changes.truncated,
      additions: changes.additions,
      deletions: changes.deletions,
      changedFiles: changes.fileCount,
      reviewDecision: toReviewDecision(approvals),
      approvedBy: approvals.given,
    };
  }

  /** MR diffs from the changes endpoint, capped; the full diff stays on GitLab. */
  private async changes(
    target: RepoTarget,
    iid: number,
  ): Promise<{ patch: string; truncated: boolean; additions: number | null; deletions: number | null; fileCount: number | null }> {
    const raw = await this.api(target, "GET", `${MR_PATH(target.repository)}/${iid}/changes`);
    if (raw === null || typeof raw !== "object") {
      return { patch: "", truncated: false, additions: null, deletions: null, fileCount: null };
    }
    const changes = (raw as Raw).changes;
    const files = Array.isArray(changes) ? (changes as Raw[]) : [];
    const MAX_PATCH_CHARS = 400_000;
    const parts: string[] = [];
    let total = 0;
    let truncated = false;
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      const diff = rawString(file.diff);
      if (diff === null) continue;
      if (total + diff.length > MAX_PATCH_CHARS) {
        truncated = true;
        break;
      }
      parts.push(diff);
      total += diff.length;
      for (const line of diff.split("\n")) {
        if (line.startsWith("+++") || line.startsWith("---")) continue;
        if (line.startsWith("+")) additions += 1;
        else if (line.startsWith("-")) deletions += 1;
      }
    }
    return {
      patch: parts.join("\n"),
      truncated,
      additions: files.length === 0 ? null : additions,
      deletions: files.length === 0 ? null : deletions,
      fileCount: rawNumber((raw as Raw).changes_count) ?? (files.length > 0 ? files.length : null),
    };
  }

  private async notes(target: RepoTarget, iid: number, limit: number): Promise<CrComment[]> {
    const raw = await this.api(
      target,
      "GET",
      `${MR_PATH(target.repository)}/${iid}/notes?sort=desc&order_by=created_at&per_page=${Math.min(limit, 100)}`,
    );
    if (!Array.isArray(raw)) return [];
    return (raw as Raw[])
      .filter((row) => row.system !== true)
      .map((row) => ({
        author:
          row.author != null && typeof row.author === "object" ? rawString((row.author as Raw).username) : null,
        body: rawString(row.body) ?? "",
        createdAt: iso(row.created_at) ?? "",
        url: null,
      }));
  }

  /** Latest merge-request pipeline's jobs, the GitLab shape of "checks". */
  private async pipelineChecks(target: RepoTarget, iid: number): Promise<CrCheck[]> {
    const pipelines = await this.api(target, "GET", `${MR_PATH(target.repository)}/${iid}/pipelines?per_page=1`);
    if (!Array.isArray(pipelines) || pipelines.length === 0) return [];
    const pipeline = pipelines[0];
    if (pipeline === null || typeof pipeline !== "object") return [];
    const pipelineId = rawNumber((pipeline as Raw).id);
    if (pipelineId === null) return [];
    const jobs = await this.api(
      target,
      "GET",
      `projects/${projectSegment(target.repository)}/pipelines/${pipelineId}/jobs?per_page=50`,
    );
    if (!Array.isArray(jobs)) return [];
    return (jobs as Raw[]).map((job) => ({
      name: rawString(job.name) ?? "job",
      state: jobState(rawString(job.status) ?? ""),
      url: rawString(job.web_url),
      detail: rawString(job.status),
    }));
  }

  async create(
    target: RepoTarget,
    input: {
      title: string;
      body?: string | undefined;
      base: string;
      head: string;
      draft: boolean;
    },
  ): Promise<CrSummary> {
    const body: Raw = {
      source_branch: input.head,
      target_branch: input.base,
      title: input.draft && !isDraftTitle(input.title) ? `Draft: ${input.title}` : input.title,
      description: input.body ?? "",
    };
    const raw = await this.api(target, "POST", MR_PATH(target.repository), { body, slow: true });
    if (raw === null || typeof raw !== "object") {
      throw new MrError("GitLab returned no merge request after creation.", "failed");
    }
    return this.toSummary(target, raw as Raw);
  }

  async comment(target: RepoTarget, iid: number, body: string): Promise<void> {
    await this.api(target, "POST", `${MR_PATH(target.repository)}/${iid}/notes`, { body: { body } });
  }

  async approve(target: RepoTarget, iid: number): Promise<void> {
    await this.api(target, "POST", `${MR_PATH(target.repository)}/${iid}/approve`, { body: {} });
  }

  async unapprove(target: RepoTarget, iid: number): Promise<void> {
    await this.api(target, "POST", `${MR_PATH(target.repository)}/${iid}/unapprove`, { body: {} });
  }

  async review(
    target: RepoTarget,
    iid: number,
    verdict: "approve" | "request-changes" | "comment",
    body: string | undefined,
  ): Promise<void> {
    if (verdict === "approve") {
      if (body != null && body.trim().length > 0) {
        await this.comment(target, iid, body);
      }
      await this.approve(target, iid);
      return;
    }
    if (verdict === "comment") {
      await this.comment(target, iid, body ?? "");
      return;
    }
    // Request changes: GitLab 17.2+ GraphQL mutation, like T3 Code uses.
    await this.api(target, "POST", "graphql", {
      graphql: {
        query:
          "mutation($projectPath: ID!, $iid: String!) { mergeRequestRequestChanges(input: { projectPath: $projectPath, iid: $iid }) { errors } }",
        variables: { projectPath: target.repository, iid: String(iid) },
      },
      slow: true,
    });
    if (body != null && body.trim().length > 0) {
      await this.comment(target, iid, body);
    }
  }

  async merge(
    target: RepoTarget,
    iid: number,
    input: {
      method: CrMergeMethod;
      auto: boolean;
      deleteBranch: boolean;
      disableAuto: boolean;
      expectedHeadSha?: string | undefined;
    },
  ): Promise<CrSummary> {
    if (input.disableAuto) {
      await this.api(target, "POST", `${MR_PATH(target.repository)}/${iid}/cancel_on_pipeline_success`, { body: {} });
      return this.toSummary(target, await this.mrRaw(target, iid));
    }
    const body: Raw = {
      merge_when_pipeline_succeeds: input.auto,
      should_remove_source_branch: input.deleteBranch,
      squash: input.method === "squash",
    };
    if (input.expectedHeadSha != null) {
      // GitLab verifies server-side that the merge request's head is still
      // this sha, so a stale read cannot merge moved work.
      body.sha = input.expectedHeadSha;
    }
    const raw = await this.api(target, "PUT", `${MR_PATH(target.repository)}/${iid}/merge`, { body, slow: true });
    if (raw === null || typeof raw !== "object") {
      throw new MrError(`GitLab returned no merge request after merging !${iid}.`, "failed");
    }
    return this.toSummary(target, raw as Raw);
  }

  async setState(
    target: RepoTarget,
    iid: number,
    action: "ready" | "draft" | "close" | "reopen",
  ): Promise<CrSummary> {
    if (action === "close" || action === "reopen") {
      await this.api(target, "PUT", `${MR_PATH(target.repository)}/${iid}`, {
        body: { state_event: action },
      });
      return this.toSummary(target, await this.mrRaw(target, iid));
    }
    // Draft status is the title prefix on GitLab.
    const raw = await this.mrRaw(target, iid);
    const title = rawString(raw.title) ?? "";
    const newTitle =
      action === "draft"
        ? isDraftTitle(title)
          ? title
          : `Draft: ${title}`
        : title.replace(/^\s*(?:draft|wip)[:\s]+\s*/i, "");
    await this.api(target, "PUT", `${MR_PATH(target.repository)}/${iid}`, { body: { title: newTitle } });
    return this.toSummary(target, await this.mrRaw(target, iid));
  }

  async update(
    target: RepoTarget,
    iid: number,
    input: { title?: string | undefined; body?: string | undefined },
  ): Promise<CrSummary> {
    const body: Raw = {};
    if (input.title !== undefined) body.title = input.title;
    if (input.body !== undefined) body.description = input.body;
    await this.api(target, "PUT", `${MR_PATH(target.repository)}/${iid}`, { body });
    return this.toSummary(target, await this.mrRaw(target, iid));
  }

  async setLabels(
    target: RepoTarget,
    iid: number,
    input: { add: readonly string[]; remove: readonly string[] },
  ): Promise<CrSummary> {
    await this.api(target, "PUT", `${MR_PATH(target.repository)}/${iid}`, {
      body: {
        add_labels: input.add.length > 0 ? input.add.join(",") : undefined,
        remove_labels: input.remove.length > 0 ? input.remove.join(",") : undefined,
      },
    });
    return this.toSummary(target, await this.mrRaw(target, iid));
  }

  async repoLabels(target: RepoTarget): Promise<CrLabel[]> {
    const raw = await this.api(target, "GET", `projects/${projectSegment(target.repository)}/labels?per_page=100`);
    if (!Array.isArray(raw)) return [];
    return (raw as Raw[]).map((row) => ({ name: rawString(row.name) ?? "", color: rawString(row.color) }));
  }

  async updateBranch(target: RepoTarget, iid: number): Promise<void> {
    await this.api(target, "PUT", `${MR_PATH(target.repository)}/${iid}/rebase`, { body: {}, slow: true });
  }

  async deleteBranch(target: RepoTarget, branch: string): Promise<void> {
    await this.api(
      target,
      "DELETE",
      `projects/${projectSegment(target.repository)}/repository/branches/${encodeURIComponent(branch)}`,
    );
  }
}

function isDraftTitle(title: string): boolean {
  return /^\s*(?:\[?draft\]?|wip)[:\s]/i.test(title);
}

function reviewersOf(raw: Raw): string[] {
  return usernames(raw.reviewers);
}

function assigneesOf(raw: Raw): string[] {
  return usernames(raw.assignees);
}

function usernames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return (value as Raw[])
    .map((entry) => (entry !== null && typeof entry === "object" ? rawString((entry as Raw).username) : null))
    .filter((name): name is string => name !== null);
}

function pipelineState(status: string | null): CrChecksState {
  if (status === null) return "none";
  switch (status) {
    case "success":
      return "passing";
    case "failed":
      return "failing";
    case "running":
    case "pending":
    case "created":
      return "pending";
    default:
      return "none";
  }
}

function checksStateOf(checks: readonly CrCheck[]): CrChecksState {
  if (checks.length === 0) return "none";
  if (checks.some((check) => check.state === "failure")) return "failing";
  if (checks.some((check) => check.state === "pending")) return "pending";
  return "passing";
}

function jobState(status: string): CrCheck["state"] {
  switch (status) {
    case "success":
      return "success";
    case "failed":
      return "failure";
    case "running":
    case "pending":
    case "created":
    case "waiting_for_resource":
    case "preparing":
      return "pending";
    default:
      return "neutral";
  }
}

/** Map glab's REST failures to actionable errors. */
function glabFailure(method: string, path: string, result: { exitCode: number; stdout: string; stderr: string }): MrError {
  const text = `${result.stderr}\n${result.stdout}`.trim();
  const lowered = text.toLowerCase();
  if (lowered.includes("404") && lowered.includes("not found")) {
    return new MrError(`GitLab has no ${path.replace(/\?.*$/, "")} (${method}).`, "not-found");
  }
  if (lowered.includes("401") || lowered.includes("unauthorized") || lowered.includes("authentication") || lowered.includes("invalid token")) {
    return new MrError(`glab is not authenticated for ${method} ${path}. ${text}`, "unauthenticated", HINT_GLAB_SETUP);
  }
  if (lowered.includes("403") || lowered.includes("forbidden") || lowered.includes("not allowed")) {
    return new MrError(`GitLab refused ${method} ${path}: ${text}`, "conflict");
  }
  if (lowered.includes("409") || lowered.includes("cannot be merged") || lowered.includes("conflict")) {
    return new MrError(`GitLab refused the merge: ${text}`, "conflict");
  }
  return new MrError(`glab failed ${method} ${path}: ${text}`, "failed");
}
