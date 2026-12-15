// The RPC contract between the Merge Requests panel (app.tsx) and the server
// entry. The zod schemas run server-side at the wire boundary; app.tsx
// imports the inferred types only, so no validation library ships to the web.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  projectionAgentPromptKindSchema,
  projectionAnnotationSchema,
  projectionDiffSchema,
  projectionFeedbackItemSchema,
  projectionReviewSchema,
  projectionWorkspaceSchema,
} from "./src/projection-shared.js";

const targetSchema = z
  .object({
    github: z.string().max(200).optional(),
    gitlab: z.string().max(200).optional(),
    host: z.string().max(200).optional(),
  })
  .strict();

const labelSchema = z.object({ name: z.string(), color: z.string().nullable() });

const checkSchema = z.object({
  name: z.string(),
  state: z.enum(["success", "failure", "pending", "skipped", "neutral"]),
  url: z.string().nullable(),
  detail: z.string().nullable(),
});

const commentSchema = z.object({
  author: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string().nullable(),
});

const summarySchema = z.object({
  provider: z.enum(["github", "gitlab"]),
  repository: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  isDraft: z.boolean(),
  headBranch: z.string(),
  baseBranch: z.string(),
  headSha: z.string().nullable(),
  author: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  mergedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  additions: z.number().int().nullable(),
  deletions: z.number().int().nullable(),
  changedFiles: z.number().int().nullable(),
  labels: z.array(labelSchema),
  reviewDecision: z.enum(["approved", "changes-requested", "review-required", "none"]),
  approvedBy: z.array(z.string()),
  checksState: z.enum(["passing", "failing", "pending", "none"]).nullable(),
  mergeability: z.enum(["mergeable", "conflicting", "unknown"]),
  autoMerge: z.boolean().nullable(),
  pipelineUrl: z.string().nullable(),
});

const detailSchema = summarySchema.extend({
  body: z.string(),
  reviewers: z.array(z.string()),
  assignees: z.array(z.string()),
  comments: z.array(commentSchema),
  commentsTruncated: z.boolean(),
  checks: z.array(checkSchema),
  diff: z.string().nullable(),
  diffTruncated: z.boolean(),
});

const authSchema = z.object({
  tool: z.enum(["gh", "glab"]),
  installed: z.boolean(),
  version: z.string().nullable(),
  hosts: z.array(z.object({ host: z.string(), account: z.string().nullable() })),
});

const detectedTargetSchema = z.object({
  provider: z.enum(["github", "gitlab"]),
  host: z.string().nullable(),
  repository: z.string(),
});

const rememberedRepoSchema = z.object({
  provider: z.enum(["github", "gitlab"]),
  host: z.string().nullable(),
  repository: z.string(),
  lastUsedAt: z.number(),
  contributedAt: z.number().nullable(),
  useCount: z.number().int().min(0),
  source: z.enum(["contributed", "recent", "project"]),
  projectName: z.string().nullable(),
});

const listInput = targetSchema.extend({
  threadId: z.string().min(1).max(64).optional(),
  state: z.enum(["open", "closed", "merged", "all"]),
  author: z.string().max(100).optional(),
  labels: z.array(z.string().max(100)).max(10).optional(),
  limit: z.number().int().min(1).max(100),
});

const gitStackedActionSchema = z.enum([
  "commit",
  "push",
  "create_pr",
  "commit_push",
  "commit_push_pr",
  "update_pr",
]);

const checkoutFileChangeSchema = z.object({
  path: z.string(),
  status: z.enum(["M", "A", "D", "R", "C", "U", "??", "?"]),
  insertions: z.number().int().min(0),
  deletions: z.number().int().min(0),
});

const checkoutOpenCrSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  baseBranch: z.string(),
  headBranch: z.string(),
});

const hookDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.enum(["pre-commit", "git-hook"]),
});

const hookResultSchema = z.object({
  hookId: z.string(),
  status: z.enum(["pass", "fixed", "fail"]),
  durationMs: z.number().int().min(0),
  summary: z.string(),
  outputTail: z.string(),
  filesChanged: z.array(z.string()),
});

const checkoutStatusSchema = z.object({
  isRepo: z.boolean(),
  provider: z.enum(["github", "gitlab"]),
  host: z.string().nullable(),
  repository: z.string(),
  branch: z.string().nullable(),
  isUnborn: z.boolean(),
  defaultBranch: z.string(),
  isDefaultBranch: z.boolean(),
  hasPrimaryRemote: z.boolean(),
  primaryRemote: z.string().nullable(),
  hasUpstream: z.boolean(),
  upstreamRef: z.string().nullable(),
  aheadCount: z.number().int().min(0),
  behindCount: z.number().int().min(0),
  aheadOfDefaultCount: z.number().int().min(0),
  hasWorkingTreeChanges: z.boolean(),
  workingTree: z.object({
    files: z.array(checkoutFileChangeSchema),
    fileCount: z.number().int().min(0),
    insertions: z.number().int().min(0),
    deletions: z.number().int().min(0),
  }),
  openCr: checkoutOpenCrSchema.nullable(),
  hooks: z.array(hookDefinitionSchema),
});

const gitActionResultSchema = z.object({
  action: gitStackedActionSchema,
  branch: z.object({
    status: z.enum(["created", "skipped_not_requested"]),
    name: z.string().optional(),
  }),
  commit: z.object({
    status: z.enum(["created", "skipped_no_changes", "skipped_not_requested"]),
    commitSha: z.string().optional(),
    subject: z.string().optional(),
    hooks: z.array(hookResultSchema).optional(),
  }),
  push: z.object({
    status: z.enum(["pushed", "skipped_not_requested", "skipped_up_to_date"]),
    branch: z.string().optional(),
    upstreamBranch: z.string().optional(),
    setUpstream: z.boolean().optional(),
  }),
  pr: z.object({
    status: z.enum(["created", "opened_existing", "updated", "skipped_not_requested"]),
    summary: summarySchema.optional(),
  }),
  toast: z.object({
    title: z.string(),
    description: z.string().optional(),
  }),
});

export const uiContract = defineRpcContract({
  detect: {
    experimental_retryable: true,
    input: z.union([
      z.object({ threadId: z.string().min(1).max(64) }).strict(),
      z.null(),
    ]),
    output: z.object({
      target: detectedTargetSchema.nullable(),
    }),
  },
  repositories: {
    experimental_retryable: true,
    input: z.union([
      z.object({ threadId: z.string().min(1).max(64).optional() }).strict(),
      z.null(),
    ]),
    output: z.object({
      current: detectedTargetSchema.nullable(),
      repositories: z.array(rememberedRepoSchema),
    }),
  },
  forgetRepository: {
    input: z
      .object({
        provider: z.enum(["github", "gitlab"]),
        host: z.string().max(200).nullable().optional(),
        repository: z.string().min(1).max(200),
      })
      .strict(),
    output: z.object({ removed: z.boolean() }),
  },
  status: {
    experimental_retryable: true,
    /** The panel passes an empty object; bare CLI callers pass no body at all. */
    input: z.union([z.strictObject({}), z.null()]),
    output: z.object({ auths: z.array(authSchema) }),
  },
  list: {
    experimental_retryable: true,
    input: listInput,
    output: z.object({ rows: z.array(summarySchema) }),
  },
  view: {
    experimental_retryable: true,
    input: targetSchema.extend({
      threadId: z.string().min(1).max(64).optional(),
      number: z.number().int().min(1),
      withDiff: z.boolean(),
      comments: z.number().int().min(0).max(100),
    }),
    output: z.object({ detail: detailSchema.nullable() }),
  },
  labels: {
    experimental_retryable: true,
    input: targetSchema,
    output: z.object({ labels: z.array(labelSchema) }),
  },
  comment: {
    input: targetSchema.extend({ number: z.number().int().min(1), body: z.string().min(1).max(65_536) }),
    output: z.object({ done: z.boolean() }),
  },
  review: {
    input: targetSchema.extend({
      number: z.number().int().min(1),
      verdict: z.enum(["approve", "request-changes", "comment"]),
      body: z.string().max(65_536).optional(),
    }),
    output: z.object({ done: z.boolean() }),
  },
  merge: {
    input: targetSchema.extend({
      number: z.number().int().min(1),
      method: z.enum(["merge", "squash", "rebase"]),
      auto: z.boolean(),
      disableAuto: z.boolean(),
      deleteBranch: z.boolean(),
      expectedHeadSha: z.string().max(64).optional(),
    }),
    output: z.object({ summary: summarySchema }),
  },
  setState: {
    input: targetSchema.extend({
      number: z.number().int().min(1),
      action: z.enum(["ready", "draft", "close", "reopen"]),
    }),
    output: z.object({ summary: summarySchema }),
  },
  setLabels: {
    input: targetSchema.extend({
      number: z.number().int().min(1),
      add: z.array(z.string().max(100)).max(25),
      remove: z.array(z.string().max(100)).max(25),
    }),
    output: z.object({ summary: summarySchema }),
  },
  checkoutStatus: {
    experimental_retryable: true,
    input: targetSchema.extend({
      threadId: z.string().min(1).max(64),
    }),
    output: z.object({ status: checkoutStatusSchema.nullable() }),
  },
  runGitHook: {
    input: targetSchema.extend({
      threadId: z.string().min(1).max(64),
      hookId: z.string().min(1).max(200),
    }),
    output: z.object({ result: hookResultSchema }),
  },
  sendHookToAgent: {
    input: targetSchema.extend({
      threadId: z.string().min(1).max(64),
      hookId: z.string().min(1).max(200),
      hookName: z.string().min(1).max(200),
      status: z.enum(["pass", "fixed", "fail"]),
      durationMs: z.number().int().min(0),
      summary: z.string().max(1000),
      outputTail: z.string().max(20_000),
    }),
    output: z.object({ sent: z.boolean() }),
  },
  runGitAction: {
    input: targetSchema.extend({
      threadId: z.string().min(1).max(64),
      actionId: z.string().min(1).max(64).optional(),
      action: gitStackedActionSchema,
      commitMessage: z.string().max(10_000).optional(),
      featureBranch: z.boolean().optional(),
      branchName: z.string().max(200).optional(),
      filePaths: z.array(z.string().min(1).max(4096)).min(1).max(500).optional(),
      prTitle: z.string().max(1024).optional(),
      prBody: z.string().max(65_536).optional(),
      prBase: z.string().max(200).optional(),
      draft: z.boolean().optional(),
    }),
    output: gitActionResultSchema,
  },
  projectionsWorkspace: {
    experimental_retryable: true,
    input: z.object({ threadId: z.string().min(1).max(64) }).strict(),
    output: z.object({ workspace: projectionWorkspaceSchema }),
  },
  projectionsSetup: {
    input: z
      .object({
        threadId: z.string().min(1).max(64),
        id: z.string().min(1).max(64),
        title: z.string().min(1).max(200),
      })
      .strict(),
    output: z.object({ workspace: projectionWorkspaceSchema }),
  },
  projectionsReview: {
    input: z
      .object({
        threadId: z.string().min(1).max(64),
        projectionId: z.string().min(1).max(200),
        mode: z.enum(["changes", "current"]),
        baseRef: z.string().max(200).optional(),
        trust: z.boolean(),
      })
      .strict(),
    output: z.object({ review: projectionReviewSchema }),
  },
  projectionsDiff: {
    experimental_retryable: true,
    input: z
      .object({
        threadId: z.string().min(1).max(64),
        path: z.string().min(1).max(2000),
        mode: z.enum(["changes", "current"]),
        baseRef: z.string().max(200).optional(),
      })
      .strict(),
    output: z.object({ diff: projectionDiffSchema }),
  },
  projectionsSaveAnnotations: {
    input: z
      .object({
        threadId: z.string().min(1).max(64),
        annotations: z.array(projectionAnnotationSchema).max(500),
      })
      .strict(),
    output: z.object({
      annotations: z.array(projectionAnnotationSchema),
      annotationsFile: z.string(),
    }),
  },
  projectionsAgentPrompt: {
    input: z
      .object({
        threadId: z.string().min(1).max(64),
        kind: projectionAgentPromptKindSchema,
      })
      .strict(),
    output: z.object({ sent: z.boolean() }),
  },
  projectionsSendFeedback: {
    input: z
      .object({
        threadId: z.string().min(1).max(64),
        projectionId: z.string().min(1).max(200),
        projectionTitle: z.string().min(1).max(500),
        rangeLabel: z.string().min(1).max(500),
        items: z.array(projectionFeedbackItemSchema).min(1).max(100),
      })
      .strict(),
    output: z.object({ sent: z.boolean() }),
  },
});

export type UiContract = typeof uiContract;
export type UiSummary = z.infer<typeof summarySchema>;
export type UiDetail = z.infer<typeof detailSchema>;
export type UiAuth = z.infer<typeof authSchema>;
export type UiLabel = z.infer<typeof labelSchema>;
export type UiCheck = z.infer<typeof checkSchema>;
export type UiTarget = z.infer<typeof targetSchema>;
export type UiRememberedRepo = z.infer<typeof rememberedRepoSchema>;
export type UiGitStackedAction = z.infer<typeof gitStackedActionSchema>;
export type UiCheckoutFileChange = z.infer<typeof checkoutFileChangeSchema>;
export type UiCheckoutStatus = z.infer<typeof checkoutStatusSchema>;
export type UiGitActionResult = z.infer<typeof gitActionResultSchema>;
export type UiHookDefinition = z.infer<typeof hookDefinitionSchema>;
export type UiHookResult = z.infer<typeof hookResultSchema>;
export type UiProjectionWorkspace = z.infer<typeof projectionWorkspaceSchema>;
export type UiProjectionDefinition = UiProjectionWorkspace["definitions"][number];
export type UiProjectionReview = z.infer<typeof projectionReviewSchema>;
export type UiProjectionChange = UiProjectionReview["changes"][number];
export type UiProjectionAnnotation = z.infer<typeof projectionAnnotationSchema>;
export type UiProjectionDiff = z.infer<typeof projectionDiffSchema>;
