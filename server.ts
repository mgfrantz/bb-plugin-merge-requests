// bb-plugin-merge-requests — create, review, approve, merge, and tag GitHub
// pull requests and GitLab merge requests from BB.
//
// Subprocesses never run here: the server resolves the invoking thread's host,
// calls the plugin's own host entry, and that entry runs gh/glab/git on the
// machine that holds the checkout and the CLI credentials.
import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { detailText, resultText, statusText, summariesText } from "./src/format.js";
import { MrError } from "./src/errors.js";
import { HostRunner, resolveHostId, type ToolPaths } from "./src/exec.js";
import { readCheckoutStatus, readLocalStatus, runStackedGitAction } from "./src/git-workflow.js";
import { discoverCheckoutHooks, runHook } from "./src/hooks.js";
import { formatHookAgentPrompt, HookRunStore } from "./src/hook-runs.js";
import { tailOutput } from "./src/hook-utils.js";
import { MrMentionProvider } from "./src/mentions.js";
import {
  formatProjectionFeedbackPrompt,
  loadProjectionWorkspace,
  projectionAgentPrompt,
  resolveProjectionCheckout,
  runProjectionDiff,
  runProjectionReview,
} from "./src/projections.js";
import { isValidProjectionId } from "./src/projection-shared.js";
import { RepoHistoryStore } from "./src/repo-history.js";
import { MrService } from "./src/service.js";
import type { RepoTarget } from "./src/types.js";
import { uiContract } from "./ui-contract.js";

type RepoOptions = {
  github: { type: "string"; description: string };
  gitlab: { type: "string"; description: string };
  host: { type: "string"; description: string };
};

const REPO_OPTIONS: RepoOptions = {
  github: { type: "string", description: "GitHub repository as owner/name or a full URL" },
  gitlab: { type: "string", description: "GitLab project as group/project or a full URL" },
  host: { type: "string", description: "Host override for self-hosted instances (with --github or --gitlab)" },
};

function withRepoOptions<const T extends Record<string, unknown>>(options: T): T & RepoOptions {
  return { ...REPO_OPTIONS, ...options };
}

const atMostOneRepoFlag = {
  kind: "at-most-one",
  options: ["github", "gitlab"],
} as const;

const repoRequires = {
  kind: "requires",
  option: "host",
  needs: ["github", "gitlab"],
} as const;

function mrNumberPositional() {
  return [{ name: "number", description: "The pull request number (#) or merge request iid (!)", required: true }] as const;
}

function parseNumber(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new PluginCliError(`"${raw}" is not a pull request number.`, { code: "invalid_value" });
  }
  return parsed;
}

function toJsonOption() {
  return { json: { type: "boolean", description: "Emit machine-readable JSON" } } as const;
}

/** Run one service call, mapping MrError to the CLI's error envelope. */
async function runCommand(
  bb: BbPluginApi,
  ctx: { threadId?: string | null; cwd?: string | null; signal?: AbortSignal },
  json: boolean,
  paths: ToolPaths,
  announce: boolean,
  onTargetUsed: (target: RepoTarget, contributed: boolean) => void | Promise<void>,
  work: (service: MrService) => Promise<{ text: string; summary?: unknown }>,
): Promise<{ exitCode: number; stdout: string }> {
  try {
    const service = new MrService(bb, { threadId: ctx.threadId, cwd: ctx.cwd, onTargetUsed }, paths);
    const { text, summary } = await work(service);
    if (announce) announceChangeRequest(bb, summary, ctx.threadId);
    return { exitCode: 0, stdout: json ? JSON.stringify({ ok: true, result: summary ?? text }) : text };
  } catch (error) {
    if (error instanceof MrError) {
      throw new PluginCliError(error.message, {
        code: error.code,
        hint: error.hint,
      });
    }
    throw error;
  }
}

/**
 * Tell the user's open bb clients that the agent is now working on one
 * change request, so the panel tab can follow. Only `bb mr view` and
 * `bb mr create` (and the mr_view / mr_create tools) announce, and the
 * panel's own RPC never does — otherwise the panel would re-trigger itself.
 */
export function announceChangeRequest(
  bb: BbPluginApi,
  summary: unknown,
  threadId?: string | null,
): void {
  if (summary === null || typeof summary !== "object") return;
  const candidate = summary as { provider?: unknown; repository?: unknown; number?: unknown };
  if (
    (candidate.provider !== "github" && candidate.provider !== "gitlab") ||
    typeof candidate.repository !== "string" ||
    candidate.repository.length === 0 ||
    typeof candidate.number !== "number" ||
    !Number.isInteger(candidate.number) ||
    candidate.number < 1
  ) {
    return;
  }
  bb.realtime.publish("merge-requests-open", {
    provider: candidate.provider,
    repository: candidate.repository,
    number: candidate.number,
    threadId: threadId ?? null,
    ts: Date.now(),
  });
}

// Re-exported for tests; the plugin loader only consumes the default export.
export { resolveHostId } from "./src/exec.js";
export {
  buildFallbackCommitMessage,
  buildPrContentFromCommits,
  formatCommitMessage,
  parseCustomCommitMessage,
  parseNumstatZ,
  parsePorcelainV2Status,
  resolveUniqueBranchName,
  sanitizeFeatureBranchName,
  summarizeGitActionResult,
} from "./src/git-workflow.js";
export {
  combineHookOutput,
  parsePreCommitConfig,
  pyprojectDeclaresPreCommit,
  stripAnsi,
  summarizeHookOutput,
  tailOutput,
} from "./src/hook-utils.js";
export {
  formatProjectionFeedbackPrompt,
  normalizeComparisonDocument,
  normalizeExtractionDocument,
  projectionTargetDigest,
  starterProjectionDefinition,
} from "./src/projections.js";
export { isValidProjectionId } from "./src/projection-shared.js";

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const settings = bb.settings.define({
    githubCliPath: {
      type: "string",
      label: "gh binary path (optional override)",
      default: "",
    },
    gitlabCliPath: {
      type: "string",
      label: "glab binary path (optional override)",
      default: "",
    },
    projectionsCliPath: {
      type: "string",
      label: "projections CLI path (optional override)",
      default: "",
    },
  });

  /** Optional explicit binary paths; empty strings mean "probe the usual spots". */
  async function cliPaths(): Promise<ToolPaths> {
    try {
      const values = await settings.get();
      return {
        gh: typeof values.githubCliPath === "string" && values.githubCliPath.length > 0 ? values.githubCliPath : undefined,
        glab: typeof values.gitlabCliPath === "string" && values.gitlabCliPath.length > 0 ? values.gitlabCliPath : undefined,
        projections:
          typeof values.projectionsCliPath === "string" && values.projectionsCliPath.length > 0
            ? values.projectionsCliPath
            : undefined,
      };
    } catch {
      return {};
    }
  }

  // Subprocess routing: the HostRunner inside src/exec.ts resolves the host
  // per call, so nothing long-lived is needed here.

  // ---------------------------------------------------------------------------
  // Persistent repository history across all threads + `#` mention provider.
  // ---------------------------------------------------------------------------
  const repoHistory = new RepoHistoryStore(bb, cliPaths);
  const recordTargetUsed = async (target: RepoTarget, contributed: boolean): Promise<void> => {
    await repoHistory.record(target, { contributed });
  };
  const runCli = (
    ctx: { threadId?: string | null; cwd?: string | null; signal?: AbortSignal },
    json: boolean,
    paths: ToolPaths,
    announce: boolean,
    work: (service: MrService) => Promise<{ text: string; summary?: unknown }>,
  ) => runCommand(bb, ctx, json, paths, announce, recordTargetUsed, work);

  const mentions = new MrMentionProvider(bb, cliPaths, repoHistory);
  const hookRuns = new HookRunStore();

  bb.ui.registerMentionProvider({
    id: "mr",
    label: "Merge Requests",
    triggers: ["#"],
    search: (ctx) => mentions.search(ctx),
    resolve: (itemId) => mentions.resolve(itemId),
  });

  bb.events.on("thread.active", ({ thread }) => {
    mentions.warm(thread.id, thread.projectId);
  });

  bb.events.on("thread.idle", ({ thread }) => {
    // Remember repositories worked on in any thread even if `bb mr` was not called.
    mentions.warm(thread.id, thread.projectId);
  });

  function rememberExplicitTarget(
    threadId: string | undefined,
    input: { github?: string; gitlab?: string; host?: string },
  ): void {
    if (threadId == null || threadId.length === 0) return;
    const provider =
      input.github != null && input.github.trim().length > 0
        ? "github"
        : input.gitlab != null && input.gitlab.trim().length > 0
          ? "gitlab"
          : null;
    const repository = (provider === "github" ? input.github : input.gitlab)?.trim().replace(/\.git$/, "") ?? "";
    if (provider === null || repository.length === 0) return;
    void resolveHostId(bb, threadId)
      .then((hostId) => {
        mentions.rememberThreadTarget(threadId, {
          hostId,
          target: { provider, host: input.host?.trim() || null, repository },
        });
      })
      .catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // The `bb mr` command
  // ---------------------------------------------------------------------------
  bb.cli.register(
    defineCli({
      name: "mr",
      summary: "GitHub pull requests and GitLab merge requests",
      description:
        "Create, review, approve, merge, and tag pull requests (GitHub, via gh) and " +
        "merge requests (GitLab, via glab). Without repository flags, the current " +
        "checkout's origin decides GitHub or GitLab.",
      root: cliCommand({
        summary: "Overview of the bb mr command",
        run() {
          return {
            exitCode: 0,
            stdout:
              "Usage:\n" +
              "  bb mr status\n" +
              "  bb mr list [--state open|closed|merged|all] [--author login] [--label name]\n" +
              "  bb mr view <number> [--diff] [--comments N]\n" +
              "  bb mr create [--title T] [--body B] [--base B] [--head H] [--draft] [--fill]\n" +
              "  bb mr comment <number> --body TEXT\n" +
              "  bb mr approve <number> [--body TEXT]\n" +
              "  bb mr request-changes <number> --body TEXT\n" +
              "  bb mr merge <number> [--method merge|squash|rebase] [--auto] [--disable-auto]\n" +
              "      [--delete-branch] [--head-sha SHA]\n" +
              "  bb mr ready <number> | draft <number> | close <number> | reopen <number>\n" +
              "  bb mr tag add <number> <labels...> | tag remove <number> <labels...> | tag list\n" +
              "  bb mr update-branch <number>\n" +
              "  bb mr revert <number>\n\n" +
              "Every command accepts --github owner/name or --gitlab group/project to name the\n" +
              "repository (plus --host for self-hosted), otherwise the checkout's origin wins.\n" +
              "Every command accepts --json for machine-readable output.",
          };
        },
      }),
      commands: {
        status: cliCommand({
          summary: "Show gh and glab availability and login on the host machine",
          options: toJsonOption(),
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => ({
              text: statusText(await service.status()),
            }));
          },
        }),

        list: cliCommand({
          summary: "List pull requests or merge requests",
          options: withRepoOptions({
            state: {
              type: "enum",
              values: ["open", "closed", "merged", "all"],
              default: "open",
              description: "Change request state",
            },
            author: { type: "string", description: "Filter by author login/username" },
            label: { type: "string", description: "Filter by label (comma-separated means all of them)" },
            limit: { type: "integer", min: 1, max: 100, default: 30, description: "How many to show" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          }),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const rows = await service.list({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                state: input.options.state,
                author: input.options.author,
                labels: input.options.label?.split(",").map((label) => label.trim()).filter((label) => label.length > 0),
                limit: input.options.limit,
              });
              return {
                text: summariesText(
                  rows,
                  `${input.options.state} change requests${rows.length > 0 ? ` (${rows.length})` : ""}:`,
                ),
                summary: rows,
              };
            });
          },
        }),

        view: cliCommand({
          summary: "Read one change request: description, CI checks, approvals, comments",
          options: withRepoOptions({
            diff: { type: "boolean", description: "Include the full diff" },
            comments: { type: "integer", min: 0, max: 100, default: 20, description: "How many comments to include" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), true, async (service) => {
              const detail = await service.view({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                withComments: input.options.comments,
                withDiff: input.options.diff,
              });
              return { text: detailText(detail), summary: detail };
            });
          },
        }),

        create: cliCommand({
          summary: "Create a pull request or merge request from the current branch",
          options: withRepoOptions({
            title: { type: "string", description: "Title; omit with --fill to take it from the commits" },
            body: { type: "string", description: "Description text" },
            base: { type: "string", description: "Target branch (defaults to the repository default)" },
            head: { type: "string", description: "Source branch (defaults to the current branch for GitHub)" },
            draft: { type: "boolean", description: "Create as a draft" },
            fill: { type: "boolean", description: "Derive title and body from the branch's commits" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          }),
          constraints: [atMostOneRepoFlag, repoRequires],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), true, async (service) => {
              const summary = await service.create({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                title: input.options.title,
                body: input.options.body,
                base: input.options.base,
                head: input.options.head,
                draft: input.options.draft,
                fill: input.options.fill,
              });
              mentions.invalidateRepository(summary.provider, summary.repository);
              return { text: resultText("Created:", summary), summary };
            });
          },
        }),

        comment: cliCommand({
          summary: "Comment on a change request",
          options: withRepoOptions({
            body: { type: "string", description: "Comment text", required: true },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              await service.comment({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                body: input.options.body,
              });
              return { text: "Comment posted." };
            });
          },
        }),

        approve: cliCommand({
          summary: "Approve a change request, with an optional note",
          options: withRepoOptions({
            body: { type: "string", description: "Optional approval note" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              await service.review({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                verdict: "approve",
                body: input.options.body,
              });
              return { text: "Approved." };
            });
          },
        }),

        "request-changes": cliCommand({
          summary: "Request changes on a change request",
          options: withRepoOptions({
            body: { type: "string", description: "What needs changing", required: true },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              await service.review({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                verdict: "request-changes",
                body: input.options.body,
              });
              return { text: "Changes requested." };
            });
          },
        }),

        merge: cliCommand({
          summary: "Merge, or arm/disable auto-merge on, a change request",
          options: withRepoOptions({
            method: {
              type: "enum",
              values: ["merge", "squash", "rebase"],
              default: "merge",
              description: "Merge strategy (GitHub: all three; GitLab: merge and squash)",
            },
            auto: { type: "boolean", description: "Merge automatically when CI passes" },
            "disable-auto": { type: "boolean", description: "Cancel auto-merge" },
            "delete-branch": { type: "boolean", description: "Delete the source branch after merging" },
            "head-sha": {
              type: "string",
              description: "Refuse to merge unless the head is still this commit (recommended after a read)",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const summary = await service.merge({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                method: input.options.method,
                auto: input.options.auto,
                disableAuto: input.options["disable-auto"],
                deleteBranch: input.options["delete-branch"],
                expectedHeadSha: input.options["head-sha"],
              });
              mentions.invalidateRepository(summary.provider, summary.repository);
              const action =
                input.options["disable-auto"] === true
                  ? "Auto-merge cancelled."
                  : input.options.auto === true
                    ? "Auto-merge armed; it lands when the host accepts it."
                    : "Merged.";
              return { text: resultText(action, summary), summary };
            });
          },
        }),

        ready: cliCommand({
          summary: "Mark a change request ready for review",
          options: withRepoOptions({ json: { type: "boolean", description: "Emit machine-readable JSON" } }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const summary = await service.setState({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                action: "ready",
              });
              mentions.invalidateRepository(summary.provider, summary.repository);
              return { text: resultText("Marked ready.", summary), summary };
            });
          },
        }),

        draft: cliCommand({
          summary: "Convert a change request to a draft",
          options: withRepoOptions({ json: { type: "boolean", description: "Emit machine-readable JSON" } }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const summary = await service.setState({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                action: "draft",
              });
              mentions.invalidateRepository(summary.provider, summary.repository);
              return { text: resultText("Marked as draft.", summary), summary };
            });
          },
        }),

        close: cliCommand({
          summary: "Close a change request without merging",
          options: withRepoOptions({
            comment: { type: "string", description: "Optional closing comment" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const summary = await service.setState({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                action: "close",
                comment: input.options.comment,
              });
              mentions.invalidateRepository(summary.provider, summary.repository);
              return { text: resultText("Closed.", summary), summary };
            });
          },
        }),

        reopen: cliCommand({
          summary: "Reopen a closed change request",
          options: withRepoOptions({ json: { type: "boolean", description: "Emit machine-readable JSON" } }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const summary = await service.setState({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                action: "reopen",
              });
              mentions.invalidateRepository(summary.provider, summary.repository);
              return { text: resultText("Reopened.", summary), summary };
            });
          },
        }),

        "tag add": cliCommand({
          summary: "Add labels to a change request",
          options: withRepoOptions({ json: { type: "boolean", description: "Emit machine-readable JSON" } }),
          positionals: [
            { name: "number", description: "The pull request number or merge request iid", required: true },
            { name: "labels", description: "Label names to add", required: true, variadic: true },
          ],
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const summary = await service.setLabels({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                add: input.positionals.labels,
                remove: [],
              });
              return { text: resultText("Labels added.", summary), summary };
            });
          },
        }),

        "tag remove": cliCommand({
          summary: "Remove labels from a change request",
          options: withRepoOptions({ json: { type: "boolean", description: "Emit machine-readable JSON" } }),
          positionals: [
            { name: "number", description: "The pull request number or merge request iid", required: true },
            { name: "labels", description: "Label names to remove", required: true, variadic: true },
          ],
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const summary = await service.setLabels({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
                add: [],
                remove: input.positionals.labels,
              });
              return { text: resultText("Labels removed.", summary), summary };
            });
          },
        }),

        "tag list": cliCommand({
          summary: "List the labels a repository offers",
          options: withRepoOptions({ json: { type: "boolean", description: "Emit machine-readable JSON" } }),
          constraints: [atMostOneRepoFlag, repoRequires],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const labels = await service.repoLabels({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
              });
              const text =
                labels.length === 0
                  ? "No labels."
                  : labels.map((label) => `${label.name}${label.color != null ? ` (${label.color})` : ""}`).join("\n");
              return { text, summary: labels };
            });
          },
        }),

        "update-branch": cliCommand({
          summary: "Update the source branch with the target branch (rebase on GitLab)",
          options: withRepoOptions({ json: { type: "boolean", description: "Emit machine-readable JSON" } }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              await service.updateBranch({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
              });
              return { text: "Branch update started." };
            });
          },
        }),

        revert: cliCommand({
          summary: "Open a revert pull request for a merged one (GitHub only)",
          options: withRepoOptions({ json: { type: "boolean", description: "Emit machine-readable JSON" } }),
          positionals: mrNumberPositional(),
          constraints: [atMostOneRepoFlag],
          async run(input, ctx) {
            return runCli(ctx, input.options.json, await cliPaths(), false, async (service) => {
              const summary = await service.revert({
                github: input.options.github,
                gitlab: input.options.gitlab,
                host: input.options.host,
                number: parseNumber(input.positionals.number),
              });
              return { text: resultText("Revert pull request opened:", summary), summary };
            });
          },
        }),
      },
    }),
  );

  // ---------------------------------------------------------------------------
  // Agent tools
  // ---------------------------------------------------------------------------
  const targetParams = {
    github: z.string().optional().describe("GitHub repository as owner/name or a full URL"),
    gitlab: z.string().optional().describe("GitLab project as group/project or a full URL"),
    host: z.string().optional().describe("Host override for self-hosted instances"),
  } as const;

  function toolError(error: unknown): string {
    if (error instanceof MrError) {
      return `Error (${error.code}): ${error.message}${error.hint != null ? `\nHint: ${error.hint}` : ""}`;
    }
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }

  /** Thread context for tools: cwd comes from the thread's environment checkout. */
  async function toolContext(ctx: { threadId?: string | null }): Promise<{
    threadId?: string | null;
    cwd?: string | null;
    paths: ToolPaths;
  }> {
    const paths: ToolPaths = {};
    {
      const values = await cliPaths();
      if (values.gh != null) paths.gh = values.gh;
      if (values.glab != null) paths.glab = values.glab;
    }
    let cwd: string | null = null;
    if (ctx.threadId != null) {
      try {
        const thread = await bb.sdk.threads.get({ threadId: ctx.threadId });
        if (thread.environmentId != null) {
          const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
          cwd = environment.path;
        }
      } catch {
        cwd = null;
      }
    }
    return { threadId: ctx.threadId, cwd, paths };
  }

  function makeService(
    bb: BbPluginApi,
    context: { threadId?: string | null; cwd?: string | null; paths?: ToolPaths },
  ): MrService {
    return new MrService(
      bb,
      { threadId: context.threadId, cwd: context.cwd, onTargetUsed: recordTargetUsed },
      context.paths ?? {},
    );
  }

  async function projectionClient(threadId: string): Promise<{ runner: HostRunner; cwd: string }> {
    const checkout = await resolveProjectionCheckout(bb, threadId);
    const runner = new HostRunner(bb, checkout.hostId, await cliPaths());
    return { runner, cwd: checkout.cwd };
  }

  async function sendProjectionPrompt(threadId: string, text: string): Promise<void> {
    try {
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", mentions: [], text }],
      });
    } catch (error) {
      throw new MrError(
        `Could not send the prompt to the agent: ${error instanceof Error ? error.message : String(error)}`,
        "failed",
      );
    }
  }

  bb.agents.registerTool({
    name: "mr_list",
    description:
      "List GitHub pull requests or GitLab merge requests for a repository: number, title, state, CI status, review decision, conflicts, labels. Read-only.",
    instructions:
      "Detects the repository from the thread's checkout; pass `github` or `gitlab` only when working outside it.",
    presentation: { label: { pending: "Listing change requests", completed: "Listed change requests" } },
    parameters: z.object({
      ...targetParams,
      state: z.enum(["open", "closed", "merged", "all"]).default("open"),
      author: z.string().optional(),
      label: z.string().optional().describe("Single label, or comma-separated to require all"),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    async execute(input, ctx) {
      try {
        const context = await toolContext(ctx);
        const service = makeService(bb, context);
        const rows = await service.list({
          github: input.github,
          gitlab: input.gitlab,
          host: input.host,
          state: input.state,
          author: input.author,
          labels: input.label?.split(",").map((label) => label.trim()).filter((label) => label.length > 0),
          limit: input.limit,
        });
        return rows.map((row) => summaryLineShort(row)).join("\n");
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "mr_view",
    description:
      "Read one GitHub pull request or GitLab merge request: description, CI checks per job, approvals, requested reviewers, labels, recent comments, and optionally the diff. Read-only.",
    instructions:
      "Use mr_view before acting on a change request; its headSha is the value to pass as headSha to mr_merge.",
    presentation: { label: { pending: "Reading change request", completed: "Read change request" } },
    parameters: z.object({
      ...targetParams,
      number: z.number().int().min(1),
      withDiff: z.boolean().default(false).describe("Include the full diff"),
      comments: z.number().int().min(0).max(100).default(20),
    }),
    async execute(input, ctx) {
      try {
        const context = await toolContext(ctx);
        const service = makeService(bb, context);
        const detail = await service.view({
          github: input.github,
          gitlab: input.gitlab,
          host: input.host,
          number: input.number,
          withComments: input.comments,
          withDiff: input.withDiff,
        });
        announceChangeRequest(bb, detail, ctx.threadId ?? null);
        return JSON.stringify(detail);
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "mr_create",
    description:
      "Create a GitHub pull request or GitLab merge request from the current branch. Title/body can be given or derived from the branch's commits.",
    instructions:
      "Commit and push before creating. For GitLab, mr_create needs `head` (the source branch) unless run from a thread whose checkout carries the branch.",
    presentation: { label: { pending: "Creating change request", completed: "Created change request" } },
    parameters: z.object({
      ...targetParams,
      title: z.string().min(1).max(1024).optional(),
      body: z.string().max(65_536).optional(),
      base: z.string().optional().describe("Target branch; defaults to the repository default"),
      head: z.string().optional().describe("Source branch; required for GitLab when not in the checkout"),
      draft: z.boolean().default(false),
      fill: z.boolean().default(false).describe("Derive title/body from the branch's commits"),
    }),
    async execute(input, ctx) {
      try {
        const context = await toolContext(ctx);
        const service = makeService(bb, context);
        const summary = await service.create({
          github: input.github,
          gitlab: input.gitlab,
          host: input.host,
          title: input.title,
          body: input.body,
          base: input.base,
          head: input.head,
          draft: input.draft,
          fill: input.fill,
        });
        mentions.invalidateRepository(summary.provider, summary.repository);
        announceChangeRequest(bb, summary, ctx.threadId ?? null);
        return JSON.stringify(summary);
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "mr_comment",
    description: "Post a comment on a GitHub pull request or GitLab merge request.",
    presentation: { label: { pending: "Posting comment", completed: "Posted comment" } },
    parameters: z.object({
      ...targetParams,
      number: z.number().int().min(1),
      body: z.string().min(1).max(65_536),
    }),
    async execute(input, ctx) {
      try {
        const context = await toolContext(ctx);
        const service = makeService(bb, context);
        await service.comment({ github: input.github, gitlab: input.gitlab, host: input.host, number: input.number, body: input.body });
        return "Comment posted.";
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "mr_review",
    description:
      "Submit a review verdict on a GitHub pull request or GitLab merge request: approve (with an optional note), request changes (GitLab 17.2+), or comment.",
    instructions:
      "mr_review may pause for the user's approval; describe what you reviewed in `body` so the verdict is legible.",
    presentation: { label: { pending: "Submitting review", completed: "Submitted review" } },
    parameters: z.object({
      ...targetParams,
      number: z.number().int().min(1),
      verdict: z.enum(["approve", "request-changes", "comment"]),
      body: z.string().max(65_536).optional(),
    }),
    async execute(input, ctx) {
      try {
        const context = await toolContext(ctx);
        const service = makeService(bb, context);
        await service.review({
          github: input.github,
          gitlab: input.gitlab,
          host: input.host,
          number: input.number,
          verdict: input.verdict,
          body: input.body,
        });
        return `Review (${input.verdict}) submitted.`;
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "mr_merge",
    description:
      "Merge a GitHub pull request or GitLab merge request now or by auto-merge, optionally deleting the source branch.",
    instructions:
      "Check CI and conflicts with mr_view first, then pass that read's headSha as `headSha` so a moved branch cannot be merged. Merging may pause for the user's approval.",
    presentation: { label: { pending: "Merging", completed: "Merged" } },
    parameters: z.object({
      ...targetParams,
      number: z.number().int().min(1),
      method: z.enum(["merge", "squash", "rebase"]).default("merge").describe("GitLab supports merge and squash"),
      auto: z.boolean().default(false).describe("Merge automatically when CI passes instead of now"),
      disableAuto: z.boolean().default(false).describe("Cancel an armed auto-merge instead of merging"),
      deleteBranch: z.boolean().default(false),
      headSha: z.string().optional().describe("Refuse unless the head is still this commit (from mr_view)"),
    }),
    async execute(input, ctx) {
      try {
        const context = await toolContext(ctx);
        const service = makeService(bb, context);
        const summary = await service.merge({
          github: input.github,
          gitlab: input.gitlab,
          host: input.host,
          number: input.number,
          method: input.method,
          auto: input.auto,
          disableAuto: input.disableAuto,
          deleteBranch: input.deleteBranch,
          expectedHeadSha: input.headSha,
        });
        mentions.invalidateRepository(summary.provider, summary.repository);
        return JSON.stringify(summary);
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "mr_tag",
    description:
      "Add or remove labels (tags) on a GitHub pull request or GitLab merge request. Pass the names the repository already defines.",
    presentation: { label: { pending: "Changing labels", completed: "Changed labels" } },
    parameters: z.object({
      ...targetParams,
      number: z.number().int().min(1),
      add: z.array(z.string().min(1)).max(25).default([]),
      remove: z.array(z.string().min(1)).max(25).default([]),
    }),
    async execute(input, ctx) {
      try {
        const context = await toolContext(ctx);
        const service = makeService(bb, context);
        const summary = await service.setLabels({
          github: input.github,
          gitlab: input.gitlab,
          host: input.host,
          number: input.number,
          add: input.add,
          remove: input.remove,
        });
        return JSON.stringify(summary);
      } catch (error) {
        return toolError(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "mr_hook_results",
    description:
      "Read recent pre-commit hook runs (pass, fixed, fail) for this thread's checkout, including summaries and output tails. Read-only.",
    instructions:
      "Use mr_hook_results to inspect recent pre-commit successes and failures before diagnosing commit or hook problems. Hook failures sent from the Merge Requests panel are also recorded here.",
    presentation: { label: { pending: "Reading hook results", completed: "Read hook results" } },
    parameters: z.object({
      status: z.enum(["pass", "fixed", "fail"]).optional().describe("Only return runs with this status"),
      hookId: z.string().min(1).max(200).optional().describe("Only return runs for this hook id"),
      limit: z.number().int().min(1).max(25).default(10),
    }),
    async execute(input, ctx) {
      try {
        const counts = hookRuns.counts(ctx.threadId);
        const runs = hookRuns.list(ctx.threadId, {
          status: input.status,
          hookId: input.hookId,
          limit: input.limit,
        });
        if (counts.total === 0) {
          return "No pre-commit hook runs recorded for this thread yet.";
        }
        return JSON.stringify({
          counts,
          runs: runs.map((run) => ({
            hookId: run.hookId,
            hookName: run.hookName,
            status: run.status,
            durationMs: run.durationMs,
            summary: run.summary,
            outputTail: tailOutput(run.outputTail, 6000),
            filesChanged: run.filesChanged,
            source: run.source,
            repository: run.repository,
            ranAt: new Date(run.ranAt).toISOString(),
          })),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  });

  // ---------------------------------------------------------------------------
  // The side panel's RPC: the same service, always with an explicit target and
  // no checkout cwd (the panel names the repository directly).
  // ---------------------------------------------------------------------------
  bb.rpc.register(uiContract, {
    detect: async (input) => {
      const threadId = input?.threadId ?? null;
      const service = makeService(bb, {
        threadId,
        cwd: null,
        paths: await cliPaths(),
      });
      const detected = await service.detectWithHost();
      if (detected != null) {
        void repoHistory.record(detected.target, { contributed: false });
        if (threadId != null) {
          mentions.rememberThreadTarget(threadId, detected);
          mentions.warm(threadId, null);
        }
      }
      return { target: detected?.target ?? null };
    },
    repositories: async (input) => {
      const threadId = input?.threadId ?? null;
      let current: RepoTarget | null = null;
      if (threadId != null) {
        const service = makeService(bb, { threadId, cwd: null, paths: await cliPaths() });
        const detected = await service.detectWithHost();
        if (detected != null) {
          current = detected.target;
          await repoHistory.record(detected.target, { contributed: false });
          mentions.rememberThreadTarget(threadId, detected);
        }
      }
      const repositories = await repoHistory.listAll({ includeProjects: true });
      return { current, repositories };
    },
    forgetRepository: async (input) => {
      const removed = await repoHistory.forget({
        provider: input.provider,
        host: input.host ?? null,
        repository: input.repository,
      });
      return { removed };
    },
    status: async () => {
      const service = makeService(bb, { threadId: null, cwd: null, paths: await cliPaths() });
      return { auths: await service.status() };
    },
    list: async (input) => {
      rememberExplicitTarget(input.threadId, input);
      const service = makeService(bb, { threadId: input.threadId ?? null, cwd: null, paths: await cliPaths() });
      const rows = await service.list({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
        state: input.state,
        author: input.author,
        labels: input.labels,
        limit: input.limit,
      });
      if (input.state === "all" && rows.length > 0) {
        const first = rows[0]!;
        void resolveHostId(bb, input.threadId ?? null)
          .then((hostId) => {
            mentions.seedCandidates(
              hostId,
              { provider: first.provider, host: input.host?.trim() || null, repository: first.repository },
              rows,
            );
          })
          .catch(() => {});
      }
      return { rows };
    },
    view: async (input) => {
      rememberExplicitTarget(input.threadId, input);
      const service = makeService(bb, { threadId: input.threadId ?? null, cwd: null, paths: await cliPaths() });
      try {
        const detail = await service.view({
          github: input.github,
          gitlab: input.gitlab,
          host: input.host,
          number: input.number,
          withComments: input.comments,
          withDiff: input.withDiff,
        });
        return { detail };
      } catch (error) {
        if (error instanceof MrError && error.code === "not-found") return { detail: null };
        throw error;
      }
    },
    labels: async (input) => {
      const service = makeService(bb, { threadId: null, cwd: null, paths: await cliPaths() });
      return { labels: await service.repoLabels({ github: input.github, gitlab: input.gitlab, host: input.host }) };
    },
    comment: async (input) => {
      const service = makeService(bb, { threadId: null, cwd: null, paths: await cliPaths() });
      await service.comment({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
        number: input.number,
        body: input.body,
      });
      return { done: true };
    },
    review: async (input) => {
      const service = makeService(bb, { threadId: null, cwd: null, paths: await cliPaths() });
      await service.review({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
        number: input.number,
        verdict: input.verdict,
        body: input.body,
      });
      return { done: true };
    },
    merge: async (input) => {
      const service = makeService(bb, { threadId: null, cwd: null, paths: await cliPaths() });
      const summary = await service.merge({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
        number: input.number,
        method: input.method,
        auto: input.auto,
        disableAuto: input.disableAuto,
        deleteBranch: input.deleteBranch,
        expectedHeadSha: input.expectedHeadSha,
      });
      mentions.invalidateRepository(summary.provider, summary.repository);
      return { summary };
    },
    setState: async (input) => {
      const service = makeService(bb, { threadId: null, cwd: null, paths: await cliPaths() });
      const summary = await service.setState({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
        number: input.number,
        action: input.action,
      });
      mentions.invalidateRepository(summary.provider, summary.repository);
      return { summary };
    },
    setLabels: async (input) => {
      const service = makeService(bb, { threadId: null, cwd: null, paths: await cliPaths() });
      const summary = await service.setLabels({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
        number: input.number,
        add: input.add,
        remove: input.remove,
      });
      return { summary };
    },
    checkoutStatus: async (input) => {
      const service = makeService(bb, { threadId: input.threadId, cwd: null, paths: await cliPaths() });
      const checkout = await service.resolveCheckoutContext({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
      });
      if (checkout === null) return { status: null };
      return { status: await readCheckoutStatus(service, checkout) };
    },
    runGitHook: async (input) => {
      const service = makeService(bb, { threadId: input.threadId, cwd: null, paths: await cliPaths() });
      const checkout = await service.resolveCheckoutContext({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
      });
      if (checkout === null) {
        throw new MrError(
          "Could not find a git checkout matching this repository in the thread.",
          "not-found",
        );
      }
      const runner = service.runnerForHost(checkout.hostId);
      const hooks = await discoverCheckoutHooks(runner, checkout.cwd);
      const hook = hooks.find((candidate) => candidate.id === input.hookId);
      if (hook == null) {
        throw new MrError(
          `No pre-commit hook named "${input.hookId}" is configured for this checkout.`,
          "not-found",
        );
      }
      const local = await readLocalStatus(runner, checkout.cwd, { includeNumstat: false });
      const filePaths = local?.workingTree.files.map((file) => file.path) ?? [];
      const result = await runHook(
        runner,
        checkout.cwd,
        hook,
        filePaths.length > 0 ? { filePaths } : { allFiles: true },
      );
      hookRuns.record({
        threadId: input.threadId,
        target: checkout.target,
        hookId: hook.id,
        hookName: hook.name,
        result,
        source: "run",
      });
      return { result };
    },
    sendHookToAgent: async (input) => {
      const repository = (input.github ?? input.gitlab ?? "").trim();
      const provider = input.github != null ? "github" : input.gitlab != null ? "gitlab" : null;
      const record = hookRuns.recordUnlessRecent({
        threadId: input.threadId,
        target:
          provider != null && repository.length > 0
            ? { provider, host: input.host?.trim() || null, repository }
            : null,
        hookId: input.hookId,
        hookName: input.hookName,
        result: {
          hookId: input.hookId,
          status: input.status,
          durationMs: input.durationMs,
          summary: input.summary,
          outputTail: input.outputTail,
          filesChanged: [],
        },
        source: "run",
      });
      try {
        await bb.sdk.threads.send({
          threadId: input.threadId,
          mode: "auto",
          input: [{ type: "text", mentions: [], text: formatHookAgentPrompt(record) }],
        });
      } catch (error) {
        throw new MrError(
          `Could not send the hook result to the agent: ${error instanceof Error ? error.message : String(error)}`,
          "failed",
        );
      }
      return { sent: true };
    },
    runGitAction: async (input) => {
      const service = makeService(bb, { threadId: input.threadId, cwd: null, paths: await cliPaths() });
      const checkout = await service.resolveCheckoutContext({
        github: input.github,
        gitlab: input.gitlab,
        host: input.host,
      });
      if (checkout === null) {
        throw new MrError(
          "Could not find a git checkout matching this repository in the thread.",
          "not-found",
        );
      }
      const result = await runStackedGitAction(
        bb,
        service,
        checkout,
        {
          threadId: input.threadId,
          actionId: input.actionId,
          action: input.action,
          commitMessage: input.commitMessage,
          featureBranch: input.featureBranch,
          branchName: input.branchName,
          filePaths: input.filePaths,
          prTitle: input.prTitle,
          prBody: input.prBody,
          prBase: input.prBase,
          draft: input.draft,
        },
        (hook, hookResult) => {
          hookRuns.record({
            threadId: input.threadId,
            target: checkout.target,
            hookId: hook.id,
            hookName: hook.name,
            result: hookResult,
            source: "commit",
          });
        },
      );
      if (result.pr.summary != null) {
        mentions.invalidateRepository(result.pr.summary.provider, result.pr.summary.repository);
      }
      return result;
    },
    projectionsWorkspace: async (input) => {
      const { runner, cwd } = await projectionClient(input.threadId);
      return { workspace: await loadProjectionWorkspace(runner, cwd) };
    },
    projectionsSetup: async (input) => {
      if (!isValidProjectionId(input.id)) {
        throw new MrError(
          `"${input.id}" is not a valid projection ID (letters, digits, ".", "_" and "-", starting with a letter or digit).`,
          "invalid_value",
        );
      }
      const { runner, cwd } = await projectionClient(input.threadId);
      await runner.projectionsSetup(cwd, input.id, input.title);
      return { workspace: await loadProjectionWorkspace(runner, cwd) };
    },
    projectionsReview: async (input) => {
      const { runner, cwd } = await projectionClient(input.threadId);
      const workspace = await loadProjectionWorkspace(runner, cwd);
      const review = await runProjectionReview(
        runner,
        workspace.root,
        {
          projectionId: input.projectionId,
          mode: input.mode,
          baseRef: input.baseRef,
          trust: input.trust,
        },
        workspace,
      );
      return { review };
    },
    projectionsDiff: async (input) => {
      const { runner, cwd } = await projectionClient(input.threadId);
      const workspace = await loadProjectionWorkspace(runner, cwd);
      const diff = await runProjectionDiff(
        runner,
        workspace.root,
        { path: input.path, mode: input.mode, baseRef: input.baseRef },
        workspace,
      );
      return { diff };
    },
    projectionsSaveAnnotations: async (input) => {
      const { runner, cwd } = await projectionClient(input.threadId);
      const saved = await runner.projectionsSaveAnnotations(cwd, input.annotations);
      return saved;
    },
    projectionsAgentPrompt: async (input) => {
      await sendProjectionPrompt(input.threadId, projectionAgentPrompt(input.kind));
      return { sent: true };
    },
    projectionsSendFeedback: async (input) => {
      const text = formatProjectionFeedbackPrompt({
        projectionId: input.projectionId,
        projectionTitle: input.projectionTitle,
        rangeLabel: input.rangeLabel,
        items: input.items,
      });
      await sendProjectionPrompt(input.threadId, text);
      return { sent: true };
    },
  });

  bb.onDispose(() => {
    mentions.clear();
    hookRuns.clear();
    repoHistory.clearMemoryCache();
    bb.log.info("disposed");
  });
}

/** Compact one-line summary for tool output. */
function summaryLineShort(summary: {
  repository: string;
  provider: "github" | "gitlab";
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  checksState: string | null;
  reviewDecision: string;
  mergeability: string;
  headBranch: string;
  baseBranch: string;
}): string {
  const ref = `${summary.repository}${summary.provider === "gitlab" ? "!" : "#"}${summary.number}`;
  const bits = [
    summary.state === "open" && summary.isDraft ? "draft" : summary.state,
    summary.checksState != null && summary.checksState !== "none" ? `ci:${summary.checksState}` : null,
    summary.reviewDecision !== "none" ? summary.reviewDecision : null,
    summary.mergeability === "conflicting" ? "conflicts" : null,
  ].filter((bit): bit is string => bit != null);
  return `${ref} ${summary.title} [${bits.join(" · ")}] (${summary.headBranch} → ${summary.baseBranch})`;
}
