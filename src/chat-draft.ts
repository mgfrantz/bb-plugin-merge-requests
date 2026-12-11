// One-shot chat drafts for the merge-request pane buttons: submit an
// agent-only prompt to the thread's chat, wait for the turn to settle, and
// return the agent's final reply text. Every failure (missing thread, busy
// queue, timeout, empty reply) resolves to null so callers fall back to the
// local template paths. Never throws.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ProviderKind } from "./types.js";

const DEFAULT_DRAFT_TIMEOUT_MS = 180_000;

const NO_TOOLS_RULE =
  "This request was submitted automatically by the merge-requests plugin on behalf of " +
  "the user. Do not run shell commands, tools, or checks. Reply with only the requested " +
  "text: no commentary, no quotes, no code fences.";

export async function draftTextFromChat(
  bb: BbPluginApi,
  threadId: string,
  prompt: string,
  timeoutMs = DEFAULT_DRAFT_TIMEOUT_MS,
): Promise<string | null> {
  if (threadId.trim().length === 0) return null;
  try {
    await bb.sdk.threads.send({
      threadId,
      input: [
        {
          type: "text",
          text: `${prompt}\n\n${NO_TOOLS_RULE}`,
          mentions: [],
          visibility: "agent-only",
        },
      ],
      mode: "queue-if-active",
    });
    await bb.sdk.threads.wait({ threadId, status: "idle", timeoutMs });
    const { output } = await bb.sdk.threads.output({ threadId });
    const text = stripWrappingFence((output ?? "").trim());
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

function stripWrappingFence(text: string): string {
  const fenced = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n?```$/.exec(text);
  return (fenced?.[1] ?? text).trim();
}

export function buildCommitMessageDraftPrompt(args: {
  branch: string;
  fileCount: number;
  files: readonly string[];
}): string {
  const shown = args.files.slice(0, 40);
  const lines =
    shown.length > 0
      ? shown.map((file) => `- ${file}`).join("\n")
      : "(no file list available)";
  const omitted = args.fileCount - shown.length;
  const fileBlock = omitted > 0 ? `${lines}\n- … (${args.fileCount} files total)` : lines;
  return [
    "Write a git commit message for the pending changes in this repository.",
    `Branch: ${args.branch}`,
    `Changed files (${args.fileCount}):`,
    fileBlock,
    "",
    "Format: one subject line, imperative mood, under 72 characters. Optionally add a blank line and a short body.",
    "No markdown, no code fences, no trailing punctuation on the subject.",
  ].join("\n");
}

export function buildCrDescriptionDraftPrompt(args: {
  provider: ProviderKind;
  repository: string;
  baseBranch: string;
  headBranch: string;
  threadTitle: string | null;
  commits: readonly { subject: string; body: string }[];
  diffStat: string;
}): string {
  const kind = args.provider === "gitlab" ? "merge request" : "pull request";
  const commitList =
    args.commits.length > 0
      ? args.commits.slice(0, 25).map((c) => `- ${c.subject}`).join("\n")
      : "(no commits reported)";
  const stat = args.diffStat.trim().slice(0, 4000);
  const title = args.threadTitle?.trim() ?? "";
  return [
    `Write the description body for a ${kind} in ${args.repository}.`,
    `Title: ${title.length > 0 ? title : "(generated from commits)"}`,
    `Source branch: ${args.headBranch}  Target branch: ${args.baseBranch}`,
    "Commits on this branch:",
    commitList,
    stat.length > 0 ? `Diff stat:\n${stat}` : "",
    "",
    "Format: Markdown. A short '## Summary' with the key changes, plus anything a reviewer should know.",
    "Reply with only the Markdown body. No code fences around the whole reply, no meta commentary.",
  ].join("\n");
}