// Projections support: host-agnostic git ranges, the Projections CLI, saved
// documents normalized for the panel, and annotation/feedback helpers.
import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { HostRunner } from "./exec.js";
import { MrError, type MrErrorCode } from "./errors.js";
import { readLocalStatus, type LocalCheckoutSnapshot } from "./git-workflow.js";
import {
  starterProjectionDefinition,
  type ProjectionAgentPromptKind,
  type ProjectionChange,
  type ProjectionDiff,
  type ProjectionFeedbackItem,
  type ProjectionReview,
  type ProjectionTarget,
  type ProjectionWorkspace,
} from "./projection-shared.js";

export { starterProjectionDefinition };

export const HINT_PROJECTIONS_INSTALL =
  "Install the Projections CLI from https://github.com/githubnext/projections/blob/main/docs/agents/install.md, or ask the thread agent to install it.";

const MAX_REVIEW_CHANGES = 250;
const MAX_DIFF_CHARS = 500_000;
const MAX_FIELD_DIFFS = 12;
const MAX_EVIDENCE = 8;

const projectionEvidenceInputSchema = z.object({
  kind: z.string().optional(),
  source: z.string(),
  location: z
    .object({
      line: z.number().int().positive().optional(),
      column: z.number().int().positive().optional(),
    })
    .optional(),
});

const rawItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  label: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  evidence: z.array(projectionEvidenceInputSchema).optional(),
  previousIds: z.array(z.string()).optional(),
  confidence: z.string().optional(),
});

const rawRelationshipSchema = rawItemSchema.extend({
  from: z.string(),
  to: z.string(),
});

const rawExtractionSchema = z.object({
  schema: z.string().optional(),
  entities: z.array(rawItemSchema).default([]),
  relationships: z.array(rawRelationshipSchema).default([]),
});

const rawSavedExtractionSchema = z.object({
  projection: z
    .object({
      id: z.string().optional(),
      title: z.string().optional(),
      renderer: z.unknown().optional(),
    })
    .optional(),
  extraction: rawExtractionSchema,
});

const rawChangeSchema = z.object({
  id: z.string(),
  collection: z.enum(["entities", "relationships"]),
  before: z.array(z.string()),
  after: z.array(z.string()),
  status: z.enum(["added", "removed", "modified", "unchanged"]),
  correspondence: z.enum(["exact", "declared", "split", "merge", "none"]),
  varied: z.array(z.unknown()).optional(),
  summary: z.string().optional(),
});

const rawComparisonDocumentSchema = z.object({
  format: z.literal("projections.comparison"),
  version: z.number().int(),
  before: rawSavedExtractionSchema,
  after: rawSavedExtractionSchema,
  comparison: z.object({
    changes: z.array(rawChangeSchema),
    steps: z
      .array(
        z.object({
          changes: z.array(z.string()),
          kind: z.string().optional(),
          summary: z.string().optional(),
        }),
      )
      .default([]),
  }),
  comparator: z
    .object({
      id: z.string().optional(),
    })
    .optional(),
  notices: z.array(z.string()).optional(),
});

const rawExtractionDocumentSchema = z.object({
  format: z.literal("projections.extraction"),
  version: z.number().int(),
  projection: z
    .object({
      id: z.string().optional(),
      title: z.string().optional(),
      renderer: z.unknown().optional(),
    })
    .optional(),
  extraction: rawExtractionSchema,
});

const cliErrorSchema = z.object({
  format: z.literal("projections.error"),
  error: z.object({
    code: z.string(),
    message: z.string(),
    hint: z.string().optional(),
    diagnostics: z
      .array(
        z.object({
          message: z.string(),
        }),
      )
      .optional(),
  }),
});

type RawItem = z.infer<typeof rawItemSchema>;
type RawRelationship = z.infer<typeof rawRelationshipSchema>;
type RawSavedExtraction = z.infer<typeof rawSavedExtractionSchema>;

interface ReviewSide {
  readonly entities: Map<string, RawItem>;
  readonly relationships: Map<string, RawRelationship>;
}

interface ReviewRangeMetadata {
  readonly baseRef: string | null;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly headLabel: string;
  readonly dirty: boolean;
}

/** Stable JSON used for annotation target digests. */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  return "null";
}

export function projectionTargetDigest(item: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(item)).digest("hex")}`;
}

function displayValue(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "null";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

function rendererLabel(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : value !== null && typeof value === "object" ? "custom" : "graph";
}

function sideOf(saved: RawSavedExtraction): ReviewSide {
  const entities = new Map<string, RawItem>();
  for (const entity of saved.extraction.entities) entities.set(entity.id, entity);
  const relationships = new Map<string, RawRelationship>();
  for (const relationship of saved.extraction.relationships) {
    relationships.set(relationship.id, relationship);
  }
  return { entities, relationships };
}

function itemFor(side: ReviewSide, collection: "entities" | "relationships", id: string): RawItem | null {
  return collection === "entities"
    ? (side.entities.get(id) ?? null)
    : (side.relationships.get(id) ?? null);
}

function entityLabel(side: ReviewSide, id: string): string {
  const entity = side.entities.get(id);
  if (entity == null) return id;
  return entity.label?.trim() || entity.id;
}

function labelFor(side: ReviewSide, collection: "entities" | "relationships", id: string): string {
  const item = itemFor(side, collection, id);
  if (item == null) return id;
  if (collection === "entities") return item.label?.trim() || item.id;
  const relationship = side.relationships.get(id);
  if (relationship == null) return id;
  const own = typeof item.label === "string" ? item.label.trim() : "";
  return own || `${entityLabel(side, relationship.from)} → ${entityLabel(side, relationship.to)}`;
}

function evidenceForItem(side: ReviewSide, collection: "entities" | "relationships", item: RawItem): string[] {
  const result: string[] = [];
  for (const entry of item.evidence ?? []) {
    result.push(entry.source);
  }
  if (collection === "relationships") {
    const relationship = side.relationships.get(item.id);
    if (relationship != null) {
      const from = side.entities.get(relationship.from);
      const to = side.entities.get(relationship.to);
      for (const endpoint of [from, to]) {
        if (endpoint == null) continue;
        for (const entry of endpoint.evidence ?? []) result.push(entry.source);
      }
    }
  }
  if (result.length === 0 && item.data != null) {
    for (const key of ["path", "file", "source"]) {
      const value = item.data[key];
      if (typeof value === "string" && value.length > 0) {
        result.push(value);
        break;
      }
    }
  }
  return result;
}

function evidenceList(side: ReviewSide, collection: "entities" | "relationships", items: RawItem[]): { path: string; line: number | null }[] {
  const seen = new Set<string>();
  const output: { path: string; line: number | null }[] = [];
  for (const item of items) {
    for (const entry of item.evidence ?? []) {
      const line = entry.location?.line ?? null;
      const key = `${entry.source}:${line ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      output.push({ path: entry.source, line });
      if (output.length >= MAX_EVIDENCE) return output;
    }
    if (output.length === 0) {
      for (const path of evidenceForItem(side, collection, item)) {
        const key = `${path}:`;
        if (seen.has(key)) continue;
        seen.add(key);
        output.push({ path, line: null });
        if (output.length >= MAX_EVIDENCE) return output;
      }
    }
  }
  return output;
}

function fieldDiffs(
  collection: "entities" | "relationships",
  before: RawItem | null,
  after: RawItem | null,
): ProjectionReview["changes"][number]["fields"] {
  const beforeData = before?.data ?? {};
  const afterData = after?.data ?? {};
  const fields: ProjectionReview["changes"][number]["fields"] = [];
  if (
    before != null &&
    after != null &&
    collection === "relationships" &&
    "from" in before &&
    typeof before.from === "string" &&
    "from" in after &&
    typeof after.from === "string"
  ) {
    if (before.from !== after.from) {
      fields.push({ path: "from", before: before.from, after: after.from });
    }
    if ("to" in before && typeof before.to === "string" && "to" in after && typeof after.to === "string" && before.to !== after.to) {
      fields.push({ path: "to", before: before.to, after: after.to });
    }
  }
  const keys = [...new Set([...Object.keys(beforeData), ...Object.keys(afterData)])].sort();
  for (const key of keys) {
    const beforeValue = beforeData[key];
    const afterValue = afterData[key];
    if (before != null && after != null && canonicalJson(beforeValue) === canonicalJson(afterValue)) continue;
    fields.push({
      path: `/data/${key}`,
      before: beforeValue === undefined ? null : displayValue(beforeValue),
      after: afterValue === undefined ? null : displayValue(afterValue),
    });
    if (fields.length >= MAX_FIELD_DIFFS) break;
  }
  return fields;
}

/** Normalize a saved comparison document into the panel's bounded review model. */
export function normalizeComparisonDocument(
  input: unknown,
  meta: ReviewRangeMetadata,
  maxChanges = MAX_REVIEW_CHANGES,
): ProjectionReview {
  const parsed = rawComparisonDocumentSchema.parse(input);
  const beforeSide = sideOf(parsed.before);
  const afterSide = sideOf(parsed.after);
  const stepIndex = new Map<string, number>();
  parsed.comparison.steps.forEach((step, index) => {
    for (const id of step.changes) stepIndex.set(id, index);
  });

  const counts = { added: 0, removed: 0, modified: 0, renamed: 0, varied: 0, present: 0, total: parsed.comparison.changes.length };
  const collected: { change: ProjectionChange; order: number }[] = [];
  let order = 0;
  for (const change of parsed.comparison.changes) {
    const beforeId = change.before[0] ?? null;
    const afterId = change.after[0] ?? null;
    const beforeItem = beforeId != null ? itemFor(beforeSide, change.collection, beforeId) : null;
    const afterItem = afterId != null ? itemFor(afterSide, change.collection, afterId) : null;
    const primary = afterItem ?? beforeItem;
    if (primary == null) continue;

    const targetSide = afterItem != null ? "after" : "before";
    const target: ProjectionTarget = {
      kind: change.collection === "entities" ? "entity" : "relationship",
      id: primary.id,
      side: targetSide,
    };
    const beforeLabel = beforeId != null ? labelFor(beforeSide, change.collection, beforeId) : null;
    const afterLabel = afterId != null ? labelFor(afterSide, change.collection, afterId) : null;
    const varied = (change.varied?.length ?? 0) > 0;

    if (change.status === "added") counts.added += 1;
    else if (change.status === "removed") counts.removed += 1;
    else if (change.status === "modified") counts.modified += 1;
    else if (change.correspondence !== "exact") counts.renamed += 1;
    else if (varied) counts.varied += 1;

    const evidenceItems: RawItem[] = [];
    if (beforeItem != null) evidenceItems.push(beforeItem);
    if (afterItem != null) evidenceItems.push(afterItem);
    collected.push({
      change: {
        id: change.id,
        collection: change.collection,
        kind: change.collection === "entities" ? "entity" : "relationship",
        status: change.status,
        correspondence: change.correspondence,
        varied,
        summary: change.summary ?? null,
        label: afterLabel ?? beforeLabel ?? primary.id,
        beforeLabel,
        afterLabel,
        afterCount: change.after.length,
        fields: fieldDiffs(change.collection, beforeItem, afterItem),
        evidence: evidenceList(
          afterItem != null ? afterSide : beforeSide,
          change.collection,
          evidenceItems.length > 0 ? evidenceItems : [primary],
        ),
        target,
        targetDigest: projectionTargetDigest(primary),
        step: stepIndex.get(change.id) ?? null,
      },
      order: order++,
    });
  }

  collected.sort((a, b) => {
    const aStep = a.change.step ?? Number.MAX_SAFE_INTEGER;
    const bStep = b.change.step ?? Number.MAX_SAFE_INTEGER;
    if (aStep !== bStep) return aStep - bStep;
    return a.order - b.order;
  });
  const changes = collected.slice(0, maxChanges).map((entry) => entry.change);
  const keptIds = new Set(changes.map((change) => change.id));
  const steps = parsed.comparison.steps
    .map((step, index) => ({
      index,
      kind: step.kind ?? null,
      summary: step.summary ?? null,
      changeIds: step.changes.filter((id) => keptIds.has(id)),
    }))
    .filter((step) => step.changeIds.length > 0);

  const projectionSource = parsed.after.projection ?? parsed.before.projection;
  const projectionId = projectionSource?.id ?? "projection";
  const projectionTitle = projectionSource?.title ?? projectionId;
  const projectionRenderer = rendererLabel(projectionSource?.renderer);
  const schema = parsed.after.extraction.schema ?? parsed.before.extraction.schema ?? null;
  const notices = [...(parsed.notices ?? [])];
  if (counts.total > changes.length) {
    notices.push(`Showing the first ${changes.length} of ${counts.total} changes.`);
  }

  return {
    projection: { id: projectionId, title: projectionTitle, renderer: projectionRenderer, schema },
    mode: "changes",
    range: {
      mode: "changes",
      baseRef: meta.baseRef,
      baseCommit: meta.baseCommit,
      headCommit: meta.headCommit,
      headLabel: meta.headLabel,
      dirty: meta.dirty,
    },
    status: counts.added + counts.removed + counts.modified + counts.renamed > 0 ? "changed" : "unchanged",
    counts,
    steps,
    changes,
    totalChanges: counts.total,
    truncated: counts.total > changes.length,
    notices,
    comparator: parsed.comparator?.id ?? null,
  };
}

/** Normalize a single working-tree extraction (no comparison) into the same review model. */
export function normalizeExtractionDocument(
  input: unknown,
  meta: ReviewRangeMetadata,
  maxChanges = MAX_REVIEW_CHANGES,
): ProjectionReview {
  const parsed = rawExtractionDocumentSchema.parse(input);
  const side = sideOf({ projection: parsed.projection, extraction: parsed.extraction });
  const total = side.entities.size + side.relationships.size;
  const changes: ProjectionChange[] = [];

  for (const entity of side.entities.values()) {
    if (changes.length >= maxChanges) break;
    changes.push({
      id: entity.id,
      collection: "entities",
      kind: "entity",
      status: "present",
      correspondence: "exact",
      varied: false,
      summary: null,
      label: labelFor(side, "entities", entity.id),
      beforeLabel: null,
      afterLabel: labelFor(side, "entities", entity.id),
      afterCount: 1,
      fields: fieldDiffs("entities", null, entity),
      evidence: evidenceList(side, "entities", [entity]),
      target: { kind: "entity", id: entity.id, side: "after" },
      targetDigest: projectionTargetDigest(entity),
      step: null,
    });
  }
  for (const relationship of side.relationships.values()) {
    if (changes.length >= maxChanges) break;
    changes.push({
      id: relationship.id,
      collection: "relationships",
      kind: "relationship",
      status: "present",
      correspondence: "exact",
      varied: false,
      summary: null,
      label: labelFor(side, "relationships", relationship.id),
      beforeLabel: null,
      afterLabel: labelFor(side, "relationships", relationship.id),
      afterCount: 1,
      fields: fieldDiffs("relationships", null, relationship),
      evidence: evidenceList(side, "relationships", [relationship]),
      target: { kind: "relationship", id: relationship.id, side: "after" },
      targetDigest: projectionTargetDigest(relationship),
      step: null,
    });
  }

  const projectionSource = parsed.projection;
  const projectionId = projectionSource?.id ?? "projection";
  const projectionTitle = projectionSource?.title ?? projectionId;
  const projectionRenderer = rendererLabel(projectionSource?.renderer);
  const notices =
    total > changes.length ? [`Showing the first ${changes.length} of ${total} items in the working tree.`] : [];
  return {
    projection: {
      id: projectionId,
      title: projectionTitle,
      renderer: projectionRenderer,
      schema: parsed.extraction.schema ?? null,
    },
    mode: "current",
    range: {
      mode: "current",
      baseRef: null,
      baseCommit: null,
      headCommit: meta.headCommit,
      headLabel: meta.headLabel,
      dirty: meta.dirty,
    },
    status: "current",
    counts: { added: 0, removed: 0, modified: 0, renamed: 0, varied: 0, present: total, total },
    steps: [],
    changes,
    totalChanges: total,
    truncated: total > changes.length,
    notices,
    comparator: null,
  };
}

function formatFeedbackItem(item: ProjectionFeedbackItem, index: number): string {
  const lines = [`${index + 1}. [${item.status}] ${item.kind}: ${item.label}`];
  if (item.summary != null && item.summary.trim().length > 0) {
    lines.push(`   Summary: ${item.summary.trim()}`);
  }
  if (item.evidence.length > 0) {
    lines.push(`   Evidence: ${item.evidence.join(", ")}`);
  }
  const note = item.note.trim().replace(/\n/g, "\n   ");
  lines.push(`   Feedback: ${note}`);
  return lines.join("\n");
}

/** Prompt sent into the thread with the reviewer's projection notes. */
export function formatProjectionFeedbackPrompt(input: {
  readonly projectionId: string;
  readonly projectionTitle: string;
  readonly rangeLabel: string;
  readonly items: readonly ProjectionFeedbackItem[];
}): string {
  const items = input.items.slice(0, 100).map(formatFeedbackItem).join("\n\n");
  return [
    `Projection review feedback — ${input.projectionTitle} (${input.projectionId})`,
    `Range: ${input.rangeLabel}`,
    "",
    items,
    "",
    "Treat this as review feedback on the projection above. Inspect the referenced files and evidence, explain or make the appropriate code changes, and re-run the projection if useful.",
  ].join("\n");
}

/** Prompts for setup/install/design handoffs to the thread agent. */
export function projectionAgentPrompt(kind: ProjectionAgentPromptKind): string {
  if (kind === "install") {
    return [
      "Install the Projections CLI on this machine so the BB plugin can extract and compare projections.",
      "Follow https://github.com/githubnext/projections/blob/main/docs/agents/install.md for this platform, verify it with `projections --version`, and report the installed path.",
      "Do not modify CI files unless I ask.",
    ].join("\n");
  }
  if (kind === "setup") {
    return [
      "Set up Projections in this repository using the common `.projections` directory (not `.github/projections`).",
      "If `projections --version` fails, install it by following https://github.com/githubnext/projections/blob/main/docs/agents/install.md.",
      "Run `projections init <id> --definition-directory .projections` for the starter projection, verify it with `projections check -p <id>` (add `--trust` only if needed), and do not modify CI files.",
    ].join("\n");
  }
  return [
    "Set up Projections for this repository in the common `.projections` definition directory (not `.github/projections`).",
    "Follow https://github.com/githubnext/projections/blob/main/SETUP.md and the bundled projections skill:",
    "- If `projections --version` fails, install the CLI following docs/agents/install.md.",
    "- Run `projections explore` to find built-ins that fit this repository.",
    "- Scaffold and adopt 1-3 useful projections under `.projections/<id>/projection.json`; use `--definition-directory .projections` with any scaffold command.",
    "- Keep them host-agnostic (no GitHub-only workflow assumptions). Prefer built-in extractors unless a repository-specific system needs a custom one.",
    "- Verify with `projections check` (use `--trust` only after reviewing repository code) and show me the results.",
    "- Do not modify CI files without asking.",
  ].join("\n");
}

async function revParse(runner: HostRunner, cwd: string, ref: string): Promise<string | null> {
  const result = await runner.run({
    tool: "git",
    args: ["rev-parse", "--verify", "--quiet", ref],
    cwd,
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0) return null;
  const value = result.stdout.trim();
  return value.length > 0 ? value : null;
}

async function resolveDefaultBase(
  runner: HostRunner,
  cwd: string,
  status: LocalCheckoutSnapshot | null,
): Promise<{ baseRef: string; baseLabel: string }> {
  if (status != null && !status.isUnborn) {
    const candidates: { ref: string; label: string }[] = [];
    if (status.primaryRemote != null && status.defaultBranch.length > 0) {
      candidates.push({
        ref: `refs/remotes/${status.primaryRemote}/${status.defaultBranch}`,
        label: `${status.primaryRemote}/${status.defaultBranch}`,
      });
    }
    if (status.defaultBranch.length > 0) {
      candidates.push({ ref: `refs/heads/${status.defaultBranch}`, label: status.defaultBranch });
    }
    for (const candidate of candidates) {
      if ((await revParse(runner, cwd, candidate.ref)) != null) {
        return { baseRef: candidate.ref, baseLabel: candidate.label };
      }
    }
  }
  return { baseRef: "HEAD", baseLabel: "HEAD" };
}

function parseRemoteRepository(result: { exitCode: number; stdout: string }): {
  provider: "github" | "gitlab" | null;
  repository: string | null;
} {
  if (result.exitCode !== 0) return { provider: null, repository: null };
  const raw = result.stdout.trim();
  if (raw.length === 0) return { provider: null, repository: null };
  let host = "";
  let path = "";
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(raw);
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]+@)?([^/]+)\/(.+)$/i.exec(raw);
  if (scp != null) {
    host = (scp[1] ?? "").toLowerCase();
    path = scp[2] ?? "";
  } else if (url != null) {
    host = (url[1] ?? "").toLowerCase();
    path = url[2] ?? "";
  } else {
    return { provider: null, repository: null };
  }
  path = path.replace(/^\/+/, "").replace(/\.git$/, "");
  const provider = host.includes("gitlab")
    ? "gitlab"
    : host === "github.com" || host.endsWith(".github.com") || host.includes("github")
      ? "github"
      : null;
  return { provider, repository: path.length > 0 ? path : null };
}

export async function resolveProjectionCheckout(
  bb: BbPluginApi,
  threadId: string,
): Promise<{ hostId: string; cwd: string }> {
  const thread = await bb.sdk.threads.get({ threadId });
  if (thread.environmentId == null) {
    throw new MrError("This thread has no checkout to read Projections from.", "not-found");
  }
  const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
  const checkoutPath = environment.path;
  if (checkoutPath == null || checkoutPath.trim().length === 0) {
    throw new MrError("This thread's environment has no checkout path.", "not-found");
  }
  return { hostId: environment.hostId, cwd: checkoutPath };
}

async function probeProjectionsCli(runner: HostRunner, cwd: string): Promise<{ installed: boolean; version: string | null }> {
  try {
    const result = await runner.run({
      tool: "projections",
      args: ["--version"],
      cwd,
      timeoutMs: 8_000,
    });
    if (result.exitCode !== 0) return { installed: false, version: null };
    const match = /(\d+\.\d+(?:\.\d+)?)/.exec(`${result.stdout}\n${result.stderr}`);
    return { installed: true, version: match?.[1] ?? null };
  } catch {
    return { installed: false, version: null };
  }
}

export async function loadProjectionWorkspace(
  runner: HostRunner,
  cwd: string,
): Promise<ProjectionWorkspace> {
  const [hostWorkspace, cli, status] = await Promise.all([
    runner.projectionsWorkspace(cwd),
    probeProjectionsCli(runner, cwd),
    readLocalStatus(runner, cwd, { includeNumstat: false }),
  ]);
  const base = await resolveDefaultBase(runner, cwd, status);
  const remote = await runner
    .run({ tool: "git", args: ["remote", "get-url", "origin"], cwd, timeoutMs: 5_000 })
    .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
  const parsedRemote = parseRemoteRepository(remote);
  return {
    ...hostWorkspace,
    branch: status?.branch ?? null,
    defaultBranch: status?.defaultBranch ?? null,
    baseRef: base.baseRef,
    baseLabel: base.baseLabel,
    repository: parsedRemote.repository,
    provider: parsedRemote.provider,
    cli,
  };
}

function projectionErrorCode(code: string): MrErrorCode {
  if (code === "TRUST_REQUIRED") return "trust-required";
  if (code === "INVALID_INPUT") return "invalid_value";
  if (code === "TOOL_MISSING" || code === "NOT_FOUND") return "tool-missing";
  return "projection-failed";
}

function parseCliFailure(stdout: string, stderr: string): { code: string; message: string; hint: string | null } | null {
  try {
    const parsed = cliErrorSchema.parse(JSON.parse(stdout));
    const firstDiagnostic = parsed.error.diagnostics?.[0]?.message ?? null;
    return {
      code: parsed.error.code,
      message: parsed.error.message,
      hint: parsed.error.hint ?? firstDiagnostic,
    };
  } catch {
    const trimmed = stderr.trim() || stdout.trim();
    return trimmed.length > 0 ? { code: "PROJECTION_FAILED", message: trimmed, hint: null } : null;
  }
}

async function runProjectionsCli(
  runner: HostRunner,
  cwd: string,
  args: string[],
  trust: boolean,
): Promise<{ stdout: string; stderr: string }> {
  const result = await runner.run({
    tool: "projections",
    args: [...args, ...(trust ? ["--trust"] : [])],
    cwd,
    slow: true,
    timeoutMs: 180_000,
  });
  if (result.exitCode !== 0) {
    const failure = parseCliFailure(result.stdout, result.stderr);
    if (failure != null) {
      const hint =
        failure.code === "TRUST_REQUIRED"
          ? "Enable “Allow repository extractors” (--trust) after reviewing the projection's extractor code, then run again."
          : failure.hint;
      throw new MrError(failure.message, projectionErrorCode(failure.code), hint ?? undefined);
    }
    throw new MrError(`projections exited with code ${result.exitCode}.`, "projection-failed");
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

export interface ProjectionReviewRequest {
  readonly projectionId: string;
  readonly mode: "changes" | "current";
  readonly baseRef?: string | undefined;
  readonly trust: boolean;
}

export async function runProjectionReview(
  runner: HostRunner,
  cwd: string,
  request: ProjectionReviewRequest,
  workspace: ProjectionWorkspace,
): Promise<ProjectionReview> {
  const definition = workspace.definitions.find((entry) => entry.id === request.projectionId);
  if (definition == null) {
    throw new MrError(`Projection "${request.projectionId}" is not defined in this checkout.`, "not-found");
  }
  if (definition.needsTrust && !request.trust) {
    throw new MrError(
      `Projection "${definition.id}" runs a custom extractor from this repository.`,
      "trust-required",
      "Enable “Allow repository extractors” after reviewing the code, then run again.",
    );
  }
  if (!workspace.cli.installed) {
    throw new MrError("The Projections CLI is not installed on this host.", "missing-cli", HINT_PROJECTIONS_INSTALL);
  }
  const status = await readLocalStatus(runner, cwd, { includeNumstat: false });
  if (status == null) throw new MrError("This checkout is not a Git repository.", "not-found");
  if (status.isUnborn) {
    throw new MrError("Projections needs at least one commit in this repository.", "not-found");
  }
  const headCommit = await revParse(runner, cwd, "HEAD");
  if (headCommit == null) throw new MrError("Could not resolve HEAD in this checkout.", "not-found");
  const dirty = status.hasWorkingTreeChanges;

  if (request.mode === "current") {
    const { stdout } = await runProjectionsCli(
      runner,
      cwd,
      ["show", "working-tree", "-p", definition.id, "--json"],
      request.trust,
    );
    let document: unknown;
    try {
      document = JSON.parse(stdout);
    } catch {
      throw new MrError("projections show returned invalid JSON.", "projection-failed");
    }
    return normalizeExtractionDocument(document, {
      baseRef: null,
      baseCommit: null,
      headCommit,
      headLabel: "working tree",
      dirty,
    });
  }

  const baseInput = request.baseRef?.trim() || workspace.baseRef;
  if (baseInput.length > 200 || baseInput.startsWith("-") || /[\0\r\n]/.test(baseInput)) {
    throw new MrError(`Invalid base revision "${baseInput}".`, "invalid_value");
  }
  const mergeBase = await runner.run({
    tool: "git",
    args: ["merge-base", baseInput, "HEAD"],
    cwd,
    timeoutMs: 15_000,
  });
  if (mergeBase.exitCode !== 0 || mergeBase.stdout.trim().length === 0) {
    throw new MrError(
      `Could not find a merge base between "${baseInput}" and HEAD.`,
      "not-found",
      mergeBase.stderr.trim() || `Check that "${baseInput}" exists in this checkout.`,
    );
  }
  const baseCommit = mergeBase.stdout.trim();
  const { stdout, stderr } = await runProjectionsCli(
    runner,
    cwd,
    ["compare", baseCommit, "-p", definition.id, "--json", "--definition-revision", "working-tree"],
    request.trust,
  );
  let document: unknown;
  try {
    document = JSON.parse(stdout);
  } catch {
    throw new MrError("projections compare returned invalid JSON.", "projection-failed");
  }
  const review = normalizeComparisonDocument(document, {
    baseRef: baseInput,
    baseCommit,
    headCommit,
    headLabel: "working tree",
    dirty,
  });
  const stderrNotes = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("projections: note:"))
    .map((line) => line.slice("projections: note:".length).trim())
    .filter((line) => line.length > 0);
  if (stderrNotes.length > 0) {
    review.notices = [...review.notices, ...stderrNotes];
  }
  return review;
}

export interface ProjectionDiffRequest {
  readonly path: string;
  readonly mode: "changes" | "current";
  readonly baseRef?: string | undefined;
}

function isSafeRepoPath(filePath: string): boolean {
  if (filePath.length === 0 || filePath.length > 2000 || filePath.startsWith("/")) return false;
  if (filePath.includes("\0") || filePath.includes("\\")) return false;
  return !filePath.split("/").some((segment) => segment === ".." || segment === "" || segment === ".");
}

export async function runProjectionDiff(
  runner: HostRunner,
  cwd: string,
  request: ProjectionDiffRequest,
  workspace: ProjectionWorkspace,
): Promise<ProjectionDiff> {
  if (!isSafeRepoPath(request.path)) {
    throw new MrError("Invalid repository path for diff.", "invalid_value");
  }
  let baseRevision = "HEAD";
  if (request.mode === "changes") {
    const baseInput = request.baseRef?.trim() || workspace.baseRef;
    if (baseInput.length > 200 || baseInput.startsWith("-") || /[\0\r\n]/.test(baseInput)) {
      throw new MrError(`Invalid base revision "${baseInput}".`, "invalid_value");
    }
    const mergeBase = await runner.run({
      tool: "git",
      args: ["merge-base", baseInput, "HEAD"],
      cwd,
      timeoutMs: 15_000,
    });
    if (mergeBase.exitCode !== 0 || mergeBase.stdout.trim().length === 0) {
      throw new MrError(`Could not find a merge base between "${baseInput}" and HEAD.`, "not-found");
    }
    baseRevision = mergeBase.stdout.trim();
  }
  const diff = await runner.run({
    tool: "git",
    args: ["diff", "--no-ext-diff", "--unified=3", baseRevision, "--", request.path],
    cwd,
    timeoutMs: 30_000,
  });
  if (diff.exitCode !== 0 && diff.exitCode !== 1) {
    throw new MrError(
      `git diff failed: ${diff.stderr.trim() || `exit ${diff.exitCode}`}`,
      "projection-failed",
    );
  }
  let patch = diff.stdout;
  if (patch.trim().length === 0) {
    const statusResult = await runner.run({
      tool: "git",
      args: ["status", "--porcelain", "--", request.path],
      cwd,
      timeoutMs: 10_000,
    });
    if (statusResult.exitCode === 0 && statusResult.stdout.trim().startsWith("??")) {
      const untracked = await runner.run({
        tool: "git",
        args: ["diff", "--no-index", "--no-ext-diff", "--unified=3", "--", "/dev/null", request.path],
        cwd,
        timeoutMs: 30_000,
      });
      if (untracked.exitCode === 0 || untracked.exitCode === 1) patch = untracked.stdout;
    }
  }
  const truncated = patch.length > MAX_DIFF_CHARS;
  if (truncated) patch = `${patch.slice(0, MAX_DIFF_CHARS)}\n… diff truncated`;
  return { path: request.path, patch, truncated };
}


