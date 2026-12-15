// Shared Projections contracts and helpers. These schemas cross the host,
// server, and frontend boundaries; keep them free of Node or React imports.
import { z } from "zod";

/** Preferred host-agnostic definition directory. Projections also reads .github/projections. */
export const PROJECTION_DIRECTORY = ".projections";
export const PROJECTION_LEGACY_DIRECTORY = ".github/projections";
/** Hidden folder inside the active definition directory; Projections ignores folders without projection.json. */
export const PROJECTION_ANNOTATIONS_DIR = ".bb";
export const PROJECTION_ANNOTATIONS_FILE = `${PROJECTION_ANNOTATIONS_DIR}/projections-annotations.json`;

export const PROJECTION_STARTER_ID = "repository-map";
export const PROJECTION_STARTER_TITLE = "Repository map";

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidProjectionId(id: string): boolean {
  return identifierPattern.test(id);
}

/** A projection's default starter: a built-in extractor that needs no repository code. */
export function starterProjectionDefinition(id: string, title: string): string {
  return `${JSON.stringify(
    {
      $schema: "https://schemas.projections.githubnext.com/definition/v0.json",
      id,
      title,
      extractor: "repository-map",
      renderer: "file-packing",
    },
    null,
    2,
  )}\n`;
}

export const projectionTargetSchema = z
  .object({
    kind: z.enum(["entity", "relationship"]),
    id: z.string().min(1).max(2000),
    side: z.enum(["before", "after"]),
    path: z.string().max(1024).optional(),
  })
  .strict();

export const projectionRangeSchema = z
  .object({
    mode: z.enum(["changes", "current"]),
    baseRef: z.string().nullable(),
    baseCommit: z.string().nullable(),
    headCommit: z.string().nullable(),
  })
  .strict();

export const projectionAnnotationSchema = z
  .object({
    id: z.string().min(1).max(100),
    projectionId: z.string().min(1).max(200),
    target: projectionTargetSchema,
    targetDigest: z.string().max(100).nullable(),
    label: z.string().max(500),
    note: z.string().min(1).max(4000),
    createdAt: z.string().max(40),
    range: projectionRangeSchema,
  })
  .strict();

export const projectionDefinitionInfoSchema = z
  .object({
    id: z.string().min(1).max(200),
    title: z.string().max(500),
    directory: z.string().min(1).max(1000),
    definitionFile: z.string().min(1).max(1200),
    extractor: z.string().min(1).max(200),
    renderer: z.string().min(1).max(200),
    needsTrust: z.boolean(),
  })
  .strict();

export const projectionInvalidDefinitionSchema = z
  .object({
    path: z.string().min(1).max(1200),
    error: z.string().max(2000),
  })
  .strict();

export const projectionHostWorkspaceSchema = z
  .object({
    root: z.string(),
    definitionDirectory: z.string().nullable(),
    definitions: z.array(projectionDefinitionInfoSchema),
    invalidDefinitions: z.array(projectionInvalidDefinitionSchema),
    annotations: z.array(projectionAnnotationSchema),
    annotationsFile: z.string(),
  })
  .strict();

export const projectionCliSchema = z
  .object({
    installed: z.boolean(),
    version: z.string().nullable(),
  })
  .strict();

export const projectionWorkspaceSchema = projectionHostWorkspaceSchema
  .extend({
    branch: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    baseRef: z.string(),
    baseLabel: z.string(),
    repository: z.string().nullable(),
    provider: z.enum(["github", "gitlab"]).nullable(),
    cli: projectionCliSchema,
  })
  .strict();

export const projectionEvidenceSchema = z
  .object({
    path: z.string().min(1).max(2000),
    line: z.number().int().min(1).nullable(),
  })
  .strict();

export const projectionFieldDiffSchema = z
  .object({
    path: z.string().min(1).max(500),
    before: z.string().nullable(),
    after: z.string().nullable(),
  })
  .strict();

export const projectionChangeSchema = z
  .object({
    id: z.string().min(1).max(2000),
    collection: z.enum(["entities", "relationships"]),
    kind: z.enum(["entity", "relationship"]),
    status: z.enum(["added", "removed", "modified", "unchanged", "present"]),
    correspondence: z.enum(["exact", "declared", "split", "merge", "none"]),
    varied: z.boolean(),
    summary: z.string().nullable(),
    label: z.string().max(1000),
    beforeLabel: z.string().nullable(),
    afterLabel: z.string().nullable(),
    afterCount: z.number().int().min(0),
    fields: z.array(projectionFieldDiffSchema),
    evidence: z.array(projectionEvidenceSchema),
    target: projectionTargetSchema,
    targetDigest: z.string().max(100).nullable(),
    step: z.number().int().min(0).nullable(),
  })
  .strict();

export const projectionStepSchema = z
  .object({
    index: z.number().int().min(0),
    kind: z.string().nullable(),
    summary: z.string().nullable(),
    changeIds: z.array(z.string().min(1).max(2000)),
  })
  .strict();

export const projectionReviewSchema = z
  .object({
    projection: z
      .object({
        id: z.string().min(1).max(200),
        title: z.string().max(500),
        renderer: z.string().max(200),
        schema: z.string().nullable(),
      })
      .strict(),
    mode: z.enum(["changes", "current"]),
    range: z
      .object({
        mode: z.enum(["changes", "current"]),
        baseRef: z.string().nullable(),
        baseCommit: z.string().nullable(),
        headCommit: z.string().nullable(),
        headLabel: z.string(),
        dirty: z.boolean(),
      })
      .strict(),
    status: z.enum(["changed", "unchanged", "current"]),
    counts: z
      .object({
        added: z.number().int().min(0),
        removed: z.number().int().min(0),
        modified: z.number().int().min(0),
        renamed: z.number().int().min(0),
        varied: z.number().int().min(0),
        present: z.number().int().min(0),
        total: z.number().int().min(0),
      })
      .strict(),
    steps: z.array(projectionStepSchema),
    changes: z.array(projectionChangeSchema),
    totalChanges: z.number().int().min(0),
    truncated: z.boolean(),
    notices: z.array(z.string()),
    comparator: z.string().nullable(),
  })
  .strict();

export const projectionDiffSchema = z
  .object({
    path: z.string().min(1),
    patch: z.string(),
    truncated: z.boolean(),
  })
  .strict();

export const projectionFeedbackItemSchema = z
  .object({
    label: z.string().min(1).max(1000),
    kind: z.string().min(1).max(100),
    status: z.string().min(1).max(100),
    summary: z.string().max(2000).nullable(),
    note: z.string().min(1).max(4000),
    target: projectionTargetSchema,
    evidence: z.array(z.string().max(2000)).max(20),
  })
  .strict();

export const projectionAgentPromptKindSchema = z.enum(["install", "setup", "design"]);

export type ProjectionTarget = z.infer<typeof projectionTargetSchema>;
export type ProjectionRange = z.infer<typeof projectionRangeSchema>;
export type ProjectionAnnotation = z.infer<typeof projectionAnnotationSchema>;
export type ProjectionDefinitionInfo = z.infer<typeof projectionDefinitionInfoSchema>;
export type ProjectionHostWorkspace = z.infer<typeof projectionHostWorkspaceSchema>;
export type ProjectionWorkspace = z.infer<typeof projectionWorkspaceSchema>;
export type ProjectionChange = z.infer<typeof projectionChangeSchema>;
export type ProjectionReview = z.infer<typeof projectionReviewSchema>;
export type ProjectionDiff = z.infer<typeof projectionDiffSchema>;
export type ProjectionFeedbackItem = z.infer<typeof projectionFeedbackItemSchema>;
export type ProjectionAgentPromptKind = z.infer<typeof projectionAgentPromptKindSchema>;
