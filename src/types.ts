// The unified model both providers map their host's JSON into, plus the
// capabilities each provider declares. Nothing is offered that a provider has
// not declared, mirroring the capability-driven design of T3 Code's change
// request contract.
export type ProviderKind = "github" | "gitlab";

export type CrState = "open" | "closed" | "merged";
export type CrChecksState = "passing" | "failing" | "pending" | "none";
export type CrMergeability = "mergeable" | "conflicting" | "unknown";
export type CrReviewDecision = "approved" | "changes-requested" | "review-required" | "none";
export type CrMergeMethod = "merge" | "squash" | "rebase";

/** Where a change request lives: provider, host, and the repo path that CLI expects. */
export interface RepoTarget {
  readonly provider: ProviderKind;
  /**
   * github.com or the GitLab instance host. Null means the CLI's configured
   * default (github.com / gitlab.com) is the host.
   */
  readonly host: string | null;
  /** `owner/name` for GitHub, `group/project` (any depth) for GitLab. */
  readonly repository: string;
}

export interface CrLabel {
  readonly name: string;
  readonly color: string | null;
}

export interface CrCheck {
  readonly name: string;
  readonly state: "success" | "failure" | "pending" | "skipped" | "neutral";
  readonly url: string | null;
  readonly detail: string | null;
}

export interface CrComment {
  readonly author: string | null;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string | null;
}

export interface CrSummary {
  readonly provider: ProviderKind;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: CrState;
  readonly isDraft: boolean;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha: string | null;
  readonly author: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly changedFiles: number | null;
  readonly labels: CrLabel[];
  readonly reviewDecision: CrReviewDecision;
  /** GitLab approvals received, when the host reports them. */
  readonly approvedBy: string[];
  readonly checksState: CrChecksState | null;
  readonly mergeability: CrMergeability;
  readonly autoMerge: boolean | null;
  readonly pipelineUrl: string | null;
}

/** Lightweight change request shape fetched quickly for composer `#` autocomplete. */
export interface CrMentionCandidate {
  readonly provider: ProviderKind;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: CrState;
  readonly isDraft: boolean;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly author: string | null;
  readonly updatedAt: string;
}

export interface CrDetail extends CrSummary {
  readonly body: string;
  readonly reviewers: string[];
  readonly assignees: string[];
  readonly comments: CrComment[];
  readonly commentsTruncated: boolean;
  readonly checks: CrCheck[];
  readonly diff: string | null;
  readonly diffTruncated: boolean;
}

/** What each provider can do; the CLI and tools refuse anything undeclared. */
export interface ProviderCapabilities {
  readonly mergeMethods: CrMergeMethod[];
  readonly autoMerge: boolean;
  readonly readyDraft: boolean;
  readonly updateBranch: boolean;
  readonly revert: boolean;
  readonly deleteBranch: boolean;
  readonly requestChanges: boolean;
  readonly checksList: boolean;
}

export const GITHUB_CAPABILITIES: ProviderCapabilities = {
  mergeMethods: ["merge", "squash", "rebase"],
  autoMerge: true,
  readyDraft: true,
  updateBranch: true,
  revert: true,
  deleteBranch: true,
  requestChanges: true,
  checksList: true,
};

export const GITLAB_CAPABILITIES: ProviderCapabilities = {
  mergeMethods: ["merge", "squash"],
  autoMerge: true,
  readyDraft: true,
  updateBranch: true,
  revert: false,
  deleteBranch: true,
  // Delivered through the mergeRequestRequestChanges GraphQL mutation, which
  // needs GitLab 17.2+; a failed attempt reports that clearly.
  requestChanges: true,
  checksList: true,
};

/** A CLI auth line: which tool, which host, which account. */
export interface ToolAuth {
  readonly tool: "gh" | "glab";
  readonly installed: boolean;
  readonly version: string | null;
  readonly hosts: { host: string; account: string | null }[];
}
