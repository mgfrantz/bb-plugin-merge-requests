// Server-side git inspection and T3-style stacked git workflows (commit, push,
// create PR/MR). All git subprocesses execute on the environment's host via
// HostRunner; never read or spawn git directly on the server.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type {
  UiCheckoutFileChange,
  UiCheckoutStatus,
  UiGitActionResult,
  UiGitStackedAction,
} from "../ui-contract.js";
import { MrError } from "./errors.js";
import {
  buildCommitMessageDraftPrompt,
  buildCrDescriptionDraftPrompt,
  draftTextFromChat,
} from "./chat-draft.js";
import type { HostRunner } from "./exec.js";
import type { HookDefinition, HookRunResult } from "./hook-utils.js";
import { discoverCheckoutHooks, runHook } from "./hooks.js";
import type { CheckoutContext, MrService } from "./service.js";
import type { CrSummary, ProviderKind } from "./types.js";

const MAX_STATUS_FILES = 200;
const GIT_NON_INTERACTIVE_ENV = { GIT_TERMINAL_PROMPT: "0" };

export type GitProgressPhase = "branch" | "commit" | "push" | "pr" | "hook";

export interface HookProgressPayload {
  readonly hookId: string;
  readonly name: string;
  readonly status: "running" | HookRunResult["status"];
  readonly durationMs?: number;
  readonly summary?: string;
  readonly outputTail?: string;
  readonly filesChanged?: readonly string[];
}

type GitProgressEmitter = (phase: GitProgressPhase, label: string, hook?: HookProgressPayload) => void;
type HookResultObserver = (hook: HookDefinition, result: HookRunResult) => void;

function hookProgressLabel(hook: HookDefinition, result: HookRunResult): string {
  if (result.status === "pass") return `${hook.name} passed`;
  if (result.status === "fixed") return `${hook.name} modified files`;
  return `${hook.name} failed`;
}

export type FileStatusCode = UiCheckoutFileChange["status"];

export interface ParsedPorcelainStatus {
  readonly branch: string | null;
  readonly isUnborn: boolean;
  readonly hasUpstream: boolean;
  readonly upstreamRef: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly files: UiCheckoutFileChange[];
}

export interface LocalCheckoutSnapshot {
  readonly isRepo: boolean;
  readonly branch: string | null;
  readonly isUnborn: boolean;
  readonly defaultBranch: string;
  readonly isDefaultBranch: boolean;
  readonly hasPrimaryRemote: boolean;
  readonly primaryRemote: string | null;
  readonly hasUpstream: boolean;
  readonly upstreamRef: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly aheadOfDefaultCount: number;
  readonly hasWorkingTreeChanges: boolean;
  readonly workingTree: {
    readonly files: UiCheckoutFileChange[];
    readonly fileCount: number;
    readonly insertions: number;
    readonly deletions: number;
  };
}

export interface RunGitActionInput {
  readonly threadId: string;
  readonly actionId?: string | undefined;
  readonly action: UiGitStackedAction;
  readonly commitMessage?: string | undefined;
  readonly featureBranch?: boolean | undefined;
  readonly branchName?: string | undefined;
  readonly filePaths?: readonly string[] | undefined;
  readonly prTitle?: string | undefined;
  readonly prBody?: string | undefined;
  readonly prBase?: string | undefined;
  readonly draft?: boolean | undefined;
}

/** Split `fieldCount` space-separated fields and return the unsplit remainder. */
function splitFixedFields(line: string, fieldCount: number): { fields: string[]; rest: string } {
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < fieldCount; i += 1) {
    const space = line.indexOf(" ", start);
    if (space < 0) {
      fields.push(line.slice(start));
      return { fields, rest: "" };
    }
    fields.push(line.slice(start, space));
    start = space + 1;
  }
  return { fields, rest: line.slice(start) };
}

function mapPorcelainXY(xy: string): FileStatusCode {
  const x = xy[0] ?? ".";
  const y = xy[1] ?? ".";
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) return "U";
  if (x === "R" || y === "R") return "R";
  if (x === "C" || y === "C") return "C";
  if (x === "A" && y === ".") return "A";
  if (x === "D" || y === "D") return "D";
  if (x === "A" || y === "A") return "A";
  if (x === "M" || y === "M" || x === "T" || y === "T") return "M";
  return "?";
}

/**
 * Parse `git -c core.quotepath=false status --porcelain=v2 --branch -uall -z`.
 * Handles NUL-terminated entries including `2` rename/copy records that emit an
 * extra `<origPath>` token immediately after `<path>`.
 */
export function parsePorcelainV2Status(stdout: string): ParsedPorcelainStatus {
  let branch: string | null = null;
  let isUnborn = false;
  let hasUpstream = false;
  let upstreamRef: string | null = null;
  let aheadCount = 0;
  let behindCount = 0;
  const files: UiCheckoutFileChange[] = [];

  const tokens = stdout.split("\0");
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    index += 1;
    if (token.length === 0) continue;

    if (token.startsWith("# ")) {
      if (token.startsWith("# branch.oid ")) {
        const oid = token.slice("# branch.oid ".length).trim();
        if (oid === "(initial)") isUnborn = true;
      } else if (token.startsWith("# branch.head ")) {
        const head = token.slice("# branch.head ".length).trim();
        branch = head === "(detached)" || head.length === 0 ? null : head;
      } else if (token.startsWith("# branch.upstream ")) {
        const upstream = token.slice("# branch.upstream ".length).trim();
        if (upstream.length > 0) {
          hasUpstream = true;
          upstreamRef = upstream;
        }
      } else if (token.startsWith("# branch.ab ")) {
        const ab = token.slice("# branch.ab ".length).trim();
        const match = /^\+(\d+)\s+-(\d+)/.exec(ab);
        if (match !== null) {
          aheadCount = Number.parseInt(match[1] ?? "0", 10) || 0;
          behindCount = Number.parseInt(match[2] ?? "0", 10) || 0;
        }
      }
      continue;
    }

    if (token.startsWith("? ")) {
      const path = token.slice(2);
      if (path.length > 0) {
        files.push({ path, status: "??", insertions: 0, deletions: 0 });
      }
      continue;
    }

    if (token.startsWith("! ")) {
      continue;
    }

    if (token.startsWith("1 ")) {
      const { fields, rest } = splitFixedFields(token, 8);
      if (rest.length > 0) {
        files.push({
          path: rest,
          status: mapPorcelainXY(fields[1] ?? ".."),
          insertions: 0,
          deletions: 0,
        });
      }
      continue;
    }

    if (token.startsWith("2 ")) {
      const { fields, rest } = splitFixedFields(token, 9);
      // Rename/copy records emit `<origPath>` as the immediately following NUL token.
      index += 1;
      if (rest.length > 0) {
        const xy = fields[1] ?? "R.";
        const status: FileStatusCode = xy.includes("C") ? "C" : "R";
        files.push({
          path: rest,
          status,
          insertions: 0,
          deletions: 0,
        });
      }
      continue;
    }

    if (token.startsWith("u ")) {
      const { rest } = splitFixedFields(token, 10);
      if (rest.length > 0) {
        files.push({ path: rest, status: "U", insertions: 0, deletions: 0 });
      }
    }
  }

  return {
    branch,
    isUnborn,
    hasUpstream,
    upstreamRef,
    aheadCount,
    behindCount,
    files,
  };
}

/**
 * Parse `git diff --numstat -z` output into per-path insertion/deletion counts.
 * Handles binary (`-\t-\t`) entries and NUL-delimited rename pairs (`ins\tdel\t\0old\0new\0`).
 */
export function parseNumstatZ(stdout: string): Map<string, { insertions: number; deletions: number }> {
  const counts = new Map<string, { insertions: number; deletions: number }>();
  const tokens = stdout.split("\0");
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    index += 1;
    if (token.length === 0) continue;

    const tab1 = token.indexOf("\t");
    if (tab1 < 0) continue;
    const tab2 = token.indexOf("\t", tab1 + 1);
    if (tab2 < 0) continue;

    const insRaw = token.slice(0, tab1);
    const delRaw = token.slice(tab1 + 1, tab2);
    const inlinePath = token.slice(tab2 + 1);

    let filePath = inlinePath;
    if (filePath.length === 0) {
      const oldPath = tokens[index] ?? "";
      const newPath = tokens[index + 1] ?? "";
      index += 2;
      filePath = newPath.length > 0 ? newPath : oldPath;
    }
    if (filePath.length === 0) continue;

    const insertions = insRaw === "-" ? 0 : Math.max(0, Number.parseInt(insRaw, 10) || 0);
    const deletions = delRaw === "-" ? 0 : Math.max(0, Number.parseInt(delRaw, 10) || 0);
    const existing = counts.get(filePath);
    if (existing != null) {
      counts.set(filePath, {
        insertions: existing.insertions + insertions,
        deletions: existing.deletions + deletions,
      });
    } else {
      counts.set(filePath, { insertions, deletions });
    }
  }
  return counts;
}

export function parseCustomCommitMessage(raw: string): { subject: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return null;
  const [firstLine, ...rest] = normalized.split("\n");
  const subject = firstLine?.trim() ?? "";
  if (subject.length === 0) return null;
  return {
    subject,
    body: rest.join("\n").trim(),
  };
}

export function formatCommitMessage(subject: string, body: string): string {
  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) return subject;
  return `${subject}\n\n${trimmedBody}`;
}

export function sanitizeFeatureBranchName(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "feature-changes";
}

function sanitizeExplicitBranchName(text: string): string {
  const cleaned = text
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/\.\.+/g, ".")
    .replace(/^[-/.]+|[-/.]+$/g, "")
    .replace(/\.lock$/i, "");
  return cleaned.length > 0 ? cleaned : "feature-changes";
}

export function resolveUniqueBranchName(
  existing: readonly string[],
  preferred: string,
  options?: { preserveSlash?: boolean },
): string {
  const base = options?.preserveSlash
    ? sanitizeExplicitBranchName(preferred)
    : sanitizeFeatureBranchName(preferred);
  const existingLower = new Set(existing.map((name) => name.toLowerCase()));
  if (!existingLower.has(base.toLowerCase())) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixText = `-${suffix}`;
    const candidate = `${base.slice(0, Math.max(1, 80 - suffixText.length)).replace(/[-/.]+$/g, "")}${suffixText}`;
    if (!existingLower.has(candidate.toLowerCase())) return candidate;
  }
  return `${base.slice(0, 40)}-${Date.now().toString(36)}`;
}

function isMeaningfulThreadTitle(title: string | null | undefined): title is string {
  if (title == null) return false;
  const trimmed = title.trim();
  if (trimmed.length === 0) return false;
  return !/^(?:new thread|untitled|untitled thread)$/i.test(trimmed);
}

function basename(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut >= 0 ? path.slice(cut + 1) : path;
}

export function buildFallbackCommitMessage(
  threadTitle: string | null,
  files: readonly { path: string }[],
): string {
  if (isMeaningfulThreadTitle(threadTitle)) {
    const cleaned = threadTitle.trim().replace(/[.]+$/, "").slice(0, 72).trim();
    if (cleaned.length > 0) return cleaned;
  }
  if (files.length === 1) return `Update ${basename(files[0]!.path)}`.slice(0, 72);
  if (files.length === 2) {
    return `Update ${basename(files[0]!.path)} and ${basename(files[1]!.path)}`.slice(0, 72);
  }
  if (files.length > 2) return `Update ${files.length} files`;
  return "Update project files";
}

export function buildPrContentFromCommits(
  commits: readonly { subject: string; body: string }[],
  options: { threadTitle: string | null; diffStat: string },
): { title: string; body: string } {
  const valid = commits.filter((c) => c.subject.trim().length > 0);
  const diffStat = options.diffStat.trim();
  const diffSection = diffStat.length > 0 ? `## Summary\n\n\`\`\`\n${diffStat}\n\`\`\`` : "";

  if (valid.length === 0) {
    return {
      title: isMeaningfulThreadTitle(options.threadTitle)
        ? options.threadTitle.trim().slice(0, 120)
        : "Update project files",
      body: diffSection,
    };
  }

  if (valid.length === 1) {
    const only = valid[0]!;
    const body = only.body.trim();
    return {
      title: only.subject.trim(),
      body: body.length > 0 ? body : diffSection,
    };
  }

  const title = isMeaningfulThreadTitle(options.threadTitle)
    ? options.threadTitle.trim().slice(0, 120)
    : valid[0]!.subject.trim();
  const bullets = valid.slice(0, 25).map((commit) => `- ${commit.subject.trim()}`);
  const sections = [`## Summary\n\n${bullets.join("\n")}`];
  if (diffStat.length > 0) {
    sections.push(`\`\`\`\n${diffStat}\n\`\`\``);
  }
  return {
    title,
    body: sections.join("\n\n"),
  };
}

function truncateToastText(text: string | undefined, max = 120): string | undefined {
  if (text == null) return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

export function summarizeGitActionResult(
  result: Pick<UiGitActionResult, "commit" | "push" | "pr">,
  provider: ProviderKind,
): { title: string; description?: string } {
  const shortLabel = provider === "gitlab" ? "MR" : "PR";
  const prefix = provider === "gitlab" ? "!" : "#";

  if (
    result.pr.status === "created" ||
    result.pr.status === "opened_existing" ||
    result.pr.status === "updated"
  ) {
    const num = result.pr.summary?.number != null ? ` ${prefix}${result.pr.summary.number}` : "";
    const verb =
      result.pr.status === "created" ? "Created" : result.pr.status === "updated" ? "Updated" : "Opened";
    const title = `${verb} ${shortLabel}${num}`;
    const description = truncateToastText(result.pr.summary?.title);
    return description !== undefined ? { title, description } : { title };
  }

  if (result.push.status === "pushed") {
    const shortSha = result.commit.commitSha?.slice(0, 7);
    const branch = result.push.upstreamBranch ?? result.push.branch;
    const shaPart = shortSha ? ` ${shortSha}` : "";
    const branchPart = branch ? ` to ${branch}` : "";
    const title = `Pushed${shaPart}${branchPart}`;
    const description = truncateToastText(result.commit.subject);
    return description !== undefined ? { title, description } : { title };
  }

  if (result.push.status === "skipped_up_to_date") {
    const description = result.push.branch
      ? `${result.push.branch} has no local commits to push.`
      : undefined;
    return description !== undefined
      ? { title: "Already up to date", description }
      : { title: "Already up to date" };
  }

  if (result.commit.status === "created") {
    const shortSha = result.commit.commitSha?.slice(0, 7);
    const title = shortSha ? `Committed ${shortSha}` : "Committed changes";
    const description = truncateToastText(result.commit.subject);
    return description !== undefined ? { title, description } : { title };
  }

  return { title: "Done" };
}

async function refExists(runner: HostRunner, cwd: string, fullRef: string): Promise<boolean> {
  const res = await runner.run({
    tool: "git",
    args: ["rev-parse", "--verify", "--quiet", fullRef],
    cwd,
  });
  return res.exitCode === 0;
}

async function revListCount(runner: HostRunner, cwd: string, spec: string): Promise<number> {
  const res = await runner.run({
    tool: "git",
    args: ["rev-list", "--count", spec],
    cwd,
  });
  if (res.exitCode !== 0) return 0;
  return Math.max(0, Number.parseInt(res.stdout.trim(), 10) || 0);
}

async function resolvePrimaryRemote(runner: HostRunner, cwd: string): Promise<string | null> {
  const res = await runner.run({ tool: "git", args: ["remote"], cwd });
  if (res.exitCode !== 0) return null;
  const remotes = res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (remotes.length === 0) return null;
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
}

async function resolveDefaultBranch(
  runner: HostRunner,
  cwd: string,
  primaryRemote: string | null,
): Promise<string> {
  if (primaryRemote != null) {
    const symref = await runner.run({
      tool: "git",
      args: ["symbolic-ref", "--quiet", `refs/remotes/${primaryRemote}/HEAD`],
      cwd,
    });
    if (symref.exitCode === 0) {
      const prefix = `refs/remotes/${primaryRemote}/`;
      const trimmed = symref.stdout.trim();
      const name = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
      if (name.length > 0) return name;
    }
    for (const candidate of ["main", "master"]) {
      if (await refExists(runner, cwd, `refs/remotes/${primaryRemote}/${candidate}`)) {
        return candidate;
      }
    }
  }
  for (const candidate of ["main", "master"]) {
    if (await refExists(runner, cwd, `refs/heads/${candidate}`)) {
      return candidate;
    }
  }
  return "main";
}

export async function readLocalStatus(
  runner: HostRunner,
  cwd: string,
  options: { includeNumstat?: boolean } = {},
): Promise<LocalCheckoutSnapshot | null> {
  const statusRes = await runner.run({
    tool: "git",
    args: ["-c", "core.quotepath=false", "status", "--porcelain=v2", "--branch", "-uall", "-z"],
    cwd,
  });
  if (statusRes.exitCode !== 0) return null;

  const parsed = parsePorcelainV2Status(statusRes.stdout);
  const primaryRemote = await resolvePrimaryRemote(runner, cwd);
  const hasPrimaryRemote = primaryRemote !== null;
  const defaultBranch = await resolveDefaultBranch(runner, cwd, primaryRemote);
  const isDefaultBranch = parsed.branch != null && parsed.branch === defaultBranch;

  let files = parsed.files;
  let totalInsertions = 0;
  let totalDeletions = 0;

  if (options.includeNumstat !== false && files.length > 0) {
    const numstatRes = await runner.run({
      tool: "git",
      args: ["diff", "--numstat", "-z", parsed.isUnborn ? "--cached" : "HEAD"],
      cwd,
    });
    if (numstatRes.exitCode === 0) {
      const numstat = parseNumstatZ(numstatRes.stdout);
      files = files.map((file) => {
        const stats = numstat.get(file.path);
        if (stats == null) return file;
        return { ...file, insertions: stats.insertions, deletions: stats.deletions };
      });
      for (const file of files) {
        totalInsertions += file.insertions;
        totalDeletions += file.deletions;
      }
    }
  }

  let aheadCount = parsed.aheadCount;
  const behindCount = parsed.behindCount;
  let aheadOfDefaultCount = 0;

  if (!parsed.isUnborn && parsed.branch != null) {
    const remoteDefaultRef =
      primaryRemote != null ? `refs/remotes/${primaryRemote}/${defaultBranch}` : null;
    const baseRef =
      remoteDefaultRef != null && (await refExists(runner, cwd, remoteDefaultRef))
        ? remoteDefaultRef
        : (await refExists(runner, cwd, `refs/heads/${defaultBranch}`))
          ? `refs/heads/${defaultBranch}`
          : null;

    if (!isDefaultBranch) {
      aheadOfDefaultCount =
        baseRef != null
          ? await revListCount(runner, cwd, `${baseRef}..HEAD`)
          : await revListCount(runner, cwd, "HEAD");
      if (!parsed.hasUpstream) {
        aheadCount = aheadOfDefaultCount;
      }
    } else if (!parsed.hasUpstream && primaryRemote != null) {
      aheadCount =
        remoteDefaultRef != null && (await refExists(runner, cwd, remoteDefaultRef))
          ? await revListCount(runner, cwd, `${remoteDefaultRef}..HEAD`)
          : await revListCount(runner, cwd, "HEAD");
    }
  }

  return {
    isRepo: true,
    branch: parsed.branch,
    isUnborn: parsed.isUnborn,
    defaultBranch,
    isDefaultBranch,
    hasPrimaryRemote,
    primaryRemote,
    hasUpstream: parsed.hasUpstream,
    upstreamRef: parsed.upstreamRef,
    aheadCount,
    behindCount,
    aheadOfDefaultCount,
    hasWorkingTreeChanges: parsed.files.length > 0,
    workingTree: {
      files: files.slice(0, MAX_STATUS_FILES),
      fileCount: parsed.files.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
    },
  };
}

export async function readCheckoutStatus(
  service: MrService,
  checkout: CheckoutContext,
): Promise<UiCheckoutStatus | null> {
  const runner = service.runnerForHost(checkout.hostId);
  const local = await readLocalStatus(runner, checkout.cwd, { includeNumstat: true });
  if (local === null) return null;

  let openCr: UiCheckoutStatus["openCr"] = null;
  if (local.branch != null && !local.isDefaultBranch && !local.isUnborn) {
    try {
      const existing = await service.findOpenByHead(checkout.target, local.branch);
      if (existing != null) {
        openCr = {
          number: existing.number,
          title: existing.title,
          url: existing.url,
          isDraft: existing.isDraft,
          baseBranch: existing.baseBranch,
          headBranch: existing.headBranch,
        };
      }
    } catch {
      // Offline, missing binary, or unauthenticated CLI must not block showing git actions.
      openCr = null;
    }
  }

  const hooks = await discoverCheckoutHooks(runner, checkout.cwd);
  return {
    ...local,
    provider: checkout.target.provider,
    host: checkout.target.host,
    repository: checkout.target.repository,
    openCr,
    hooks,
  };
}

function isCommitAction(action: UiGitStackedAction): boolean {
  return action === "commit" || action === "commit_push" || action === "commit_push_pr";
}

function isUnavailableSdkCommitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 404 || code === "not_found") return true;
  return /is not stubbed|not implemented|method not found|unknown method|unsupported/i.test(message);
}

async function hasInProgressGitOperation(runner: HostRunner, cwd: string): Promise<boolean> {
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"]) {
    if (await refExists(runner, cwd, marker)) return true;
  }
  return false;
}

async function restageAfterHook(
  runner: HostRunner,
  cwd: string,
  filePaths: readonly string[] | undefined,
): Promise<void> {
  const args =
    filePaths != null && filePaths.length > 0
      ? ["add", "-A", "--", ...filePaths]
      : ["add", "-A"];
  const result = await runner.run({ tool: "git", args, cwd });
  if (result.exitCode !== 0) {
    throw new MrError(
      `Failed to restage files modified by a hook: ${result.stderr.trim() || result.stdout.trim() || "unknown error"}`,
      "failed",
    );
  }
}

async function commitViaDirectGit(
  runner: HostRunner,
  checkout: CheckoutContext,
  status: LocalCheckoutSnapshot,
  input: RunGitActionInput,
  hooks: readonly HookDefinition[],
  emitProgress: GitProgressEmitter,
  onHookResult: HookResultObserver | undefined,
  draftedMessage: string | null = null,
): Promise<UiGitActionResult["commit"]> {
  const unmerged = await runner.run({
    tool: "git",
    args: ["diff", "--name-only", "--diff-filter=U"],
    cwd: checkout.cwd,
  });
  if (unmerged.exitCode === 0 && unmerged.stdout.trim().length > 0) {
    throw new MrError("Resolve merge conflicts before committing.", "conflict");
  }

  if (input.filePaths != null && input.filePaths.length > 0) {
    if (!status.isUnborn) {
      await runner.run({ tool: "git", args: ["reset", "--quiet"], cwd: checkout.cwd });
    } else {
      await runner.run({ tool: "git", args: ["reset", "--quiet", "--"], cwd: checkout.cwd });
    }
    const addRes = await runner.run({
      tool: "git",
      args: ["add", "-A", "--", ...input.filePaths],
      cwd: checkout.cwd,
    });
    if (addRes.exitCode !== 0) {
      throw new MrError(
        `Failed to stage selected files: ${addRes.stderr.trim() || addRes.stdout.trim() || "unknown error"}`,
        "failed",
      );
    }
  } else {
    const addRes = await runner.run({ tool: "git", args: ["add", "-A"], cwd: checkout.cwd });
    if (addRes.exitCode !== 0) {
      throw new MrError(
        `Failed to stage changes: ${addRes.stderr.trim() || addRes.stdout.trim() || "unknown error"}`,
        "failed",
      );
    }
  }

  if (!status.isUnborn) {
    const diffCached = await runner.run({
      tool: "git",
      args: ["diff", "--cached", "--quiet"],
      cwd: checkout.cwd,
    });
    if (diffCached.exitCode === 0) {
      return { status: "skipped_no_changes" };
    }
  } else {
    const stagedList = await runner.run({
      tool: "git",
      args: ["diff", "--cached", "--name-only"],
      cwd: checkout.cwd,
    });
    if (stagedList.exitCode === 0 && stagedList.stdout.trim().length === 0) {
      return { status: "skipped_no_changes" };
    }
  }

  let hookResults: HookRunResult[] | undefined;
  if (hooks.length > 0) {
    hookResults = [];
    for (const hook of hooks) {
      emitProgress("hook", `Running ${hook.name}...`, {
        hookId: hook.id,
        name: hook.name,
        status: "running",
      });
      const result = await runHook(runner, checkout.cwd, hook);
      hookResults.push(result);
      onHookResult?.(hook, result);
      emitProgress("hook", hookProgressLabel(hook, result), {
        ...result,
        name: hook.name,
      });
      if (result.status === "fixed") {
        await restageAfterHook(runner, checkout.cwd, input.filePaths);
      }
    }
    const failed = hookResults.filter((result) => result.status === "fail");
    if (failed.length > 0) {
      const names = failed.map((result) => result.hookId).join(", ");
      throw new MrError(`Pre-commit hook failed: ${names}`, "failed");
    }
  }

  emitProgress("commit", "Committing...");
  const custom = parseCustomCommitMessage(input.commitMessage ?? "");
  const message =
    custom !== null
      ? formatCommitMessage(custom.subject, custom.body)
      : draftedMessage?.trim() || buildFallbackCommitMessage(checkout.threadTitle, status.workingTree.files);

  const commitRes = await runner.run({
    tool: "git",
    args: ["commit", ...(hookResults != null ? ["--no-verify"] : []), "-F", "-"],
    cwd: checkout.cwd,
    stdin: message,
    env: GIT_NON_INTERACTIVE_ENV,
    slow: true,
  });
  if (commitRes.exitCode !== 0) {
    const detail = commitRes.stderr.trim() || commitRes.stdout.trim() || "git commit failed.";
    throw new MrError(`Commit failed: ${detail}`, "failed");
  }

  const shaRes = await runner.run({ tool: "git", args: ["rev-parse", "HEAD"], cwd: checkout.cwd });
  const subjRes = await runner.run({
    tool: "git",
    args: ["log", "-1", "--format=%s"],
    cwd: checkout.cwd,
  });

  return {
    status: "created",
    commitSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() || undefined : undefined,
    subject:
      subjRes.exitCode === 0 && subjRes.stdout.trim().length > 0
        ? subjRes.stdout.trim()
        : message.split("\n")[0],
    ...(hookResults != null ? { hooks: hookResults } : {}),
  };
}

async function runCommitStep(
  bb: BbPluginApi,
  runner: HostRunner,
  checkout: CheckoutContext,
  status: LocalCheckoutSnapshot,
  input: RunGitActionInput,
  hooks: readonly HookDefinition[],
  emitProgress: GitProgressEmitter,
  onHookResult: HookResultObserver | undefined,
): Promise<UiGitActionResult["commit"]> {
  if (!status.hasWorkingTreeChanges) {
    return { status: "skipped_no_changes" };
  }

  const custom = parseCustomCommitMessage(input.commitMessage ?? "");
  const hasPartialFiles = input.filePaths != null && input.filePaths.length > 0;
  const canUseNativeCommit =
    checkout.isEnvironmentRoot &&
    checkout.environmentId != null &&
    custom === null &&
    !hasPartialFiles &&
    hooks.length === 0 &&
    typeof bb.sdk.environments?.commit === "function";

  if (canUseNativeCommit && checkout.environmentId != null) {
    emitProgress("commit", "Generating commit message...");
    try {
      const committed = await bb.sdk.environments.commit({ environmentId: checkout.environmentId });
      return {
        status: "created",
        commitSha: committed.commitSha,
        subject: committed.commitSubject,
      };
    } catch (error) {
      if (!isUnavailableSdkCommitError(error)) {
        const message = error instanceof Error ? error.message : String(error);
        throw new MrError(message, "failed");
      }
    }
  }
  emitProgress("commit", "Drafting commit message from chat...");
  const draftedMessage = await draftTextFromChat(
    bb,
    input.threadId,
    buildCommitMessageDraftPrompt({
      branch: status.branch ?? "(unborn)",
      fileCount: status.workingTree.fileCount,
      files: status.workingTree.files.map((file) => file.path),
    }),
  );
  return await commitViaDirectGit(
    runner,
    checkout,
    status,
    input,
    hooks,
    emitProgress,
    onHookResult,
    draftedMessage,
  );
}

async function pushCurrentBranch(
  runner: HostRunner,
  cwd: string,
  status: LocalCheckoutSnapshot,
  branch: string,
): Promise<UiGitActionResult["push"]> {
  if (!status.hasUpstream) {
    const remote = status.primaryRemote ?? "origin";
    const pushRes = await runner.run({
      tool: "git",
      args: ["push", "-u", remote, `refs/heads/${branch}:refs/heads/${branch}`],
      cwd,
      env: GIT_NON_INTERACTIVE_ENV,
      slow: true,
    });
    if (pushRes.exitCode !== 0) {
      const text = pushRes.stderr.trim() || pushRes.stdout.trim() || "git push failed.";
      const code = /non-fast-forward|rejected|fetch first/i.test(text) ? "conflict" : "failed";
      throw new MrError(`Push failed: ${text}`, code);
    }
    return {
      status: "pushed",
      branch,
      upstreamBranch: `${remote}/${branch}`,
      setUpstream: true,
    };
  }

  if (status.behindCount > 0) {
    throw new MrError("Branch is behind upstream. Pull or rebase before pushing.", "conflict");
  }
  if (status.aheadCount === 0) {
    return {
      status: "skipped_up_to_date",
      branch,
      upstreamBranch: status.upstreamRef ?? undefined,
      setUpstream: false,
    };
  }

  const pushRes = await runner.run({
    tool: "git",
    args: ["push"],
    cwd,
    env: GIT_NON_INTERACTIVE_ENV,
    slow: true,
  });
  if (pushRes.exitCode !== 0) {
    const text = pushRes.stderr.trim() || pushRes.stdout.trim() || "git push failed.";
    const code = /non-fast-forward|rejected|fetch first/i.test(text) ? "conflict" : "failed";
    throw new MrError(`Push failed: ${text}`, code);
  }
  return {
    status: "pushed",
    branch,
    upstreamBranch: status.upstreamRef ?? undefined,
    setUpstream: false,
  };
}

async function readRangeCommitsAndStat(
  runner: HostRunner,
  cwd: string,
  baseRangeRef: string,
): Promise<{ commits: { subject: string; body: string }[]; diffStat: string }> {
  let logRes = await runner.run({
    tool: "git",
    args: ["log", "--format=%x1e%s%x1f%b", "-n", "50", `${baseRangeRef}..HEAD`],
    cwd,
  });
  if (logRes.exitCode !== 0 || logRes.stdout.trim().length === 0) {
    logRes = await runner.run({
      tool: "git",
      args: ["log", "--format=%x1e%s%x1f%b", "-n", "1", "HEAD"],
      cwd,
    });
  }
  const commits =
    logRes.exitCode === 0
      ? logRes.stdout
          .split("\x1e")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
          .map((entry) => {
            const [subject = "", body = ""] = entry.split("\x1f");
            return { subject: subject.trim(), body: body.trim() };
          })
          .filter((entry) => entry.subject.length > 0)
      : [];

  let statRes = await runner.run({
    tool: "git",
    args: ["diff", "--stat", `${baseRangeRef}..HEAD`],
    cwd,
  });
  if (statRes.exitCode !== 0 || statRes.stdout.trim().length === 0) {
    statRes = await runner.run({
      tool: "git",
      args: ["show", "--stat", "--format=", "HEAD"],
      cwd,
    });
  }

  return {
    commits,
    diffStat: statRes.exitCode === 0 ? statRes.stdout.trim() : "",
  };
}

function crTermsFor(provider: ProviderKind) {
  return provider === "gitlab"
    ? { short: "MR", singular: "merge request", withArticle: "an MR" }
    : { short: "PR", singular: "pull request", withArticle: "a PR" };
}

export async function runStackedGitAction(
  bb: BbPluginApi,
  service: MrService,
  checkout: CheckoutContext,
  input: RunGitActionInput,
  onHookResult?: HookResultObserver,
): Promise<UiGitActionResult> {
  const runner = service.runnerForHost(checkout.hostId);
  const terms = crTermsFor(checkout.target.provider);
  const emitProgress: GitProgressEmitter = (phase, label, hook) => {
    if (input.actionId == null || input.actionId.length === 0) return;
    bb.realtime.publish("merge-requests-git-progress", {
      actionId: input.actionId,
      threadId: input.threadId,
      phase,
      label,
      ...(hook != null ? { hook } : {}),
    });
  };
  const hooks = await discoverCheckoutHooks(runner, checkout.cwd);

  const initial = await readLocalStatus(runner, checkout.cwd, { includeNumstat: false });
  if (initial === null) {
    throw new MrError(`"${checkout.cwd}" is not a git repository.`, "failed");
  }

  const wantsCommit = isCommitAction(input.action);
  const wantsPr = input.action === "create_pr" || input.action === "commit_push_pr";
  const wantsUpdate = input.action === "update_pr";
  const wantsPush =
    input.action === "push" ||
    input.action === "commit_push" ||
    input.action === "commit_push_pr" ||
    (input.action === "create_pr" && (!initial.hasUpstream || initial.aheadCount > 0));

  if (input.featureBranch === true && !wantsCommit) {
    throw new MrError("Feature-branch checkout is only supported for commit actions.", "failed");
  }
  if (input.featureBranch === true && !initial.hasWorkingTreeChanges) {
    throw new MrError(
      "Cannot create a feature branch because there are no changes to commit.",
      "failed",
    );
  }
  if (input.featureBranch !== true && (wantsPush || wantsPr || wantsUpdate) && initial.branch == null) {
    throw new MrError(
      `Detached HEAD: check out a branch before pushing, updating, or creating ${terms.withArticle}.`,
      "failed",
    );
  }
  if ((wantsPush || wantsPr) && !initial.hasPrimaryRemote) {
    throw new MrError('Add an "origin" remote before pushing or creating a change request.', "failed");
  }
  if (input.featureBranch !== true && wantsPush && initial.hasUpstream && initial.behindCount > 0) {
    throw new MrError("Branch is behind upstream. Pull or rebase before pushing.", "conflict");
  }
  if (wantsPr && input.featureBranch !== true && initial.branch != null) {
    const effectiveBase = input.prBase?.trim() || initial.defaultBranch;
    if (initial.branch === effectiveBase) {
      throw new MrError(
        `${effectiveBase} is the base branch. Check out a feature branch to create ${terms.withArticle}.`,
        "failed",
      );
    }
  }
  if (wantsCommit && input.filePaths != null && input.filePaths.length > 0) {
    if (await hasInProgressGitOperation(runner, checkout.cwd)) {
      throw new MrError(
        "Cannot commit selected files during an in-progress git merge or rebase. Commit all files instead.",
        "conflict",
      );
    }
  }

  let branchStep: UiGitActionResult["branch"] = { status: "skipped_not_requested" };
  let commitStep: UiGitActionResult["commit"] = { status: "skipped_not_requested" };

  if (input.featureBranch === true) {
    emitProgress("branch", "Creating feature branch...");
    const branchesRes = await runner.run({
      tool: "git",
      args: ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
      cwd: checkout.cwd,
    });
    const existingBranches =
      branchesRes.exitCode === 0
        ? branchesRes.stdout
            .split("\n")
            .map((name) => name.trim())
            .filter((name) => name.length > 0)
        : [];

    const explicitBranch = input.branchName?.trim() ?? "";
    const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
    let usedTempName = false;
    let preferredName: string;
    if (explicitBranch.length > 0) {
      preferredName = explicitBranch;
    } else if (customCommit !== null) {
      preferredName = customCommit.subject;
    } else if (isMeaningfulThreadTitle(checkout.threadTitle)) {
      preferredName = checkout.threadTitle;
    } else {
      preferredName = `changes-${Date.now().toString(36)}`;
      usedTempName = true;
    }

    let branchName = resolveUniqueBranchName(existingBranches, preferredName, {
      preserveSlash: explicitBranch.length > 0,
    });
    const origBranch = initial.branch;
    const origHeadRes = await runner.run({
      tool: "git",
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      cwd: checkout.cwd,
    });
    const origHeadSha = origHeadRes.exitCode === 0 ? origHeadRes.stdout.trim() : null;

    const checkoutRes = await runner.run({
      tool: "git",
      args: ["checkout", "-b", branchName],
      cwd: checkout.cwd,
    });
    if (checkoutRes.exitCode !== 0) {
      throw new MrError(
        `Could not create branch "${branchName}": ${checkoutRes.stderr.trim() || checkoutRes.stdout.trim()}`,
        "failed",
      );
    }

    try {
      commitStep = await runCommitStep(bb, runner, checkout, initial, input, hooks, emitProgress, onHookResult);
    } catch (error) {
      // Best-effort rollback of the empty feature branch if no commit landed.
      const currentHeadRes = await runner.run({
        tool: "git",
        args: ["rev-parse", "--verify", "--quiet", "HEAD"],
        cwd: checkout.cwd,
      });
      const currentHeadSha = currentHeadRes.exitCode === 0 ? currentHeadRes.stdout.trim() : null;
      if (origBranch != null && currentHeadSha === origHeadSha) {
        const back = await runner.run({
          tool: "git",
          args: ["checkout", origBranch],
          cwd: checkout.cwd,
        });
        if (back.exitCode === 0) {
          await runner.run({ tool: "git", args: ["branch", "-D", branchName], cwd: checkout.cwd });
        }
      }
      throw error;
    }

    if (
      usedTempName &&
      commitStep.status === "created" &&
      commitStep.subject != null &&
      commitStep.subject.length > 0 &&
      !/^bb:\s*automated commit$/i.test(commitStep.subject)
    ) {
      const targetName = resolveUniqueBranchName(existingBranches, commitStep.subject);
      if (targetName !== branchName) {
        const renameRes = await runner.run({
          tool: "git",
          args: ["branch", "-m", targetName],
          cwd: checkout.cwd,
        });
        if (renameRes.exitCode === 0) {
          branchName = targetName;
        }
      }
    }

    branchStep = { status: "created", name: branchName };
  } else if (wantsCommit) {
    commitStep = await runCommitStep(bb, runner, checkout, initial, input, hooks, emitProgress, onHookResult);
  }

  const afterCommit = await readLocalStatus(runner, checkout.cwd, { includeNumstat: false });
  if (afterCommit === null) {
    throw new MrError("Could not read repository status after commit.", "failed");
  }
  const currentBranch = branchStep.name ?? afterCommit.branch;

  let pushStep: UiGitActionResult["push"] = { status: "skipped_not_requested" };
  if (wantsPush) {
    if (currentBranch == null) {
      throw new MrError("Detached HEAD: check out a branch before pushing.", "failed");
    }
    emitProgress("push", "Pushing...");
    pushStep = await pushCurrentBranch(runner, checkout.cwd, afterCommit, currentBranch);
  }

  let prStep: UiGitActionResult["pr"] = { status: "skipped_not_requested" };
  if (wantsPr) {
    if (currentBranch == null) {
      throw new MrError(
        `Detached HEAD: check out a branch before creating ${terms.withArticle}.`,
        "failed",
      );
    }
    emitProgress("pr", `Checking existing ${terms.short}...`);
    const existing: CrSummary | null = await service.findOpenByHead(checkout.target, currentBranch);
    if (existing !== null) {
      prStep = { status: "opened_existing", summary: existing };
    } else {
      const baseBranch = input.prBase?.trim() || afterCommit.defaultBranch;
      if (baseBranch === currentBranch) {
        throw new MrError(
          `${baseBranch} is the base branch. Check out a feature branch to create ${terms.withArticle}.`,
          "failed",
        );
      }

      const remotePrefix = afterCommit.primaryRemote ?? "origin";
      const remoteBaseRef = `refs/remotes/${remotePrefix}/${baseBranch}`;
      const baseRangeRef = (await refExists(runner, checkout.cwd, remoteBaseRef))
        ? remoteBaseRef
        : baseBranch;

      const { commits, diffStat } = await readRangeCommitsAndStat(runner, checkout.cwd, baseRangeRef);
      const generated = buildPrContentFromCommits(commits, {
        threadTitle: checkout.threadTitle,
        diffStat,
      });

      const title = input.prTitle?.trim() || generated.title;
      let body: string;
      if (input.prBody !== undefined && input.prBody.trim().length > 0) {
        body = input.prBody;
      } else {
        emitProgress("pr", `Drafting ${terms.short} description from chat...`);
        body =
          (await draftTextFromChat(
            bb,
            input.threadId,
            buildCrDescriptionDraftPrompt({
              provider: checkout.target.provider,
              repository: checkout.target.repository,
              baseBranch,
              headBranch: currentBranch,
              threadTitle: checkout.threadTitle,
              commits,
              diffStat,
            }),
          )) ?? generated.body;
      }

      emitProgress("pr", `Creating ${terms.singular}...`);
      const targetFlags =
        checkout.target.provider === "github"
          ? { github: checkout.target.repository }
          : { gitlab: checkout.target.repository };
      const summary = await service.create({
        ...targetFlags,
        ...(checkout.target.host != null ? { host: checkout.target.host } : {}),
        title,
        body,
        base: baseBranch,
        head: currentBranch,
        draft: input.draft ?? false,
        fill: false,
      });
      prStep = { status: "created", summary };
    }
  } else if (wantsUpdate) {
    if (currentBranch == null) {
      throw new MrError(
        `Detached HEAD: check out a branch before updating ${terms.withArticle}.`,
        "failed",
      );
    }
    emitProgress("pr", `Checking existing ${terms.short}...`);
    const existing = await service.findOpenByHead(checkout.target, currentBranch);
    if (existing === null) {
      throw new MrError(
        `No open ${terms.singular} found for branch "${currentBranch}".`,
        "not-found",
      );
    }
    if (input.prTitle === undefined && input.prBody === undefined) {
      throw new MrError(
        `Enter a new ${terms.singular} title or description to update.`,
        "failed",
      );
    }
    emitProgress("pr", `Updating ${terms.singular}...`);
    const targetFlags =
      checkout.target.provider === "github"
        ? { github: checkout.target.repository }
        : { gitlab: checkout.target.repository };
    const summary = await service.update({
      ...targetFlags,
      ...(checkout.target.host != null ? { host: checkout.target.host } : {}),
      number: existing.number,
      ...(input.prTitle !== undefined ? { title: input.prTitle } : {}),
      ...(input.prBody !== undefined ? { body: input.prBody } : {}),
    });
    prStep = { status: "updated", summary };
  }

  if (checkout.environmentId != null) {
    await bb.sdk.plugins
      .callRpc({
        pluginId: "bb--git",
        method: "refresh",
        input: { environmentId: checkout.environmentId },
        outputSchema: z.object({ ok: z.boolean() }),
      })
      .catch(() => {});
  }

  const toast = summarizeGitActionResult(
    { commit: commitStep, push: pushStep, pr: prStep },
    checkout.target.provider,
  );

  return {
    action: input.action,
    branch: branchStep,
    commit: commitStep,
    push: pushStep,
    pr: prStep,
    toast,
  };
}
