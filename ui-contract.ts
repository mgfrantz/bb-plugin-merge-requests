// The RPC contract between the Merge Requests panel (app.tsx) and the server
// entry. The zod schemas run server-side at the wire boundary; app.tsx
// imports the inferred types only, so no validation library ships to the web.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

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
});

export type UiContract = typeof uiContract;
export type UiSummary = z.infer<typeof summarySchema>;
export type UiDetail = z.infer<typeof detailSchema>;
export type UiAuth = z.infer<typeof authSchema>;
export type UiLabel = z.infer<typeof labelSchema>;
export type UiCheck = z.infer<typeof checkSchema>;
export type UiTarget = z.infer<typeof targetSchema>;
export type UiRememberedRepo = z.infer<typeof rememberedRepoSchema>;
