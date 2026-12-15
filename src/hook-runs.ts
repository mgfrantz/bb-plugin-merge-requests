// Server-side memory of recent pre-commit hook results per thread. The panel
// records results so agents can pull successes/failures, and the "Send to
// agent" button forwards a failure into the thread's conversation.
import { tailOutput, type HookRunResult, type HookRunStatus } from "./hook-utils.js";
import type { RepoTarget } from "./types.js";

export type HookRunSource = "run" | "commit";

export interface HookRunRecord {
  readonly threadId: string;
  readonly provider: RepoTarget["provider"] | null;
  readonly host: string | null;
  readonly repository: string | null;
  readonly hookId: string;
  readonly hookName: string;
  readonly status: HookRunStatus;
  readonly durationMs: number;
  readonly summary: string;
  readonly outputTail: string;
  readonly filesChanged: readonly string[];
  readonly ranAt: number;
  readonly source: HookRunSource;
}

export interface RecordHookRunInput {
  readonly threadId: string;
  readonly target?: { provider: RepoTarget["provider"]; host: string | null; repository: string } | null;
  readonly hookId: string;
  readonly hookName: string;
  readonly result: HookRunResult;
  readonly source: HookRunSource;
  readonly ranAt?: number | undefined;
}

const MAX_RUNS_PER_THREAD = 25;

export class HookRunStore {
  private readonly byThread = new Map<string, HookRunRecord[]>();

  record(input: RecordHookRunInput): HookRunRecord {
    const record: HookRunRecord = {
      threadId: input.threadId,
      provider: input.target?.provider ?? null,
      host: input.target?.host ?? null,
      repository: input.target?.repository ?? null,
      hookId: input.hookId,
      hookName: input.hookName,
      status: input.result.status,
      durationMs: input.result.durationMs,
      summary: input.result.summary,
      outputTail: input.result.outputTail,
      filesChanged: [...input.result.filesChanged],
      ranAt: input.ranAt ?? Date.now(),
      source: input.source,
    };
    const list = this.byThread.get(input.threadId) ?? [];
    list.push(record);
    if (list.length > MAX_RUNS_PER_THREAD) {
      list.splice(0, list.length - MAX_RUNS_PER_THREAD);
    }
    this.byThread.set(input.threadId, list);
    return record;
  }

  recordUnlessRecent(input: RecordHookRunInput): HookRunRecord {
    const now = input.ranAt ?? Date.now();
    const existing = [...(this.byThread.get(input.threadId) ?? [])]
      .reverse()
      .find(
        (record) =>
          record.hookId === input.hookId &&
          record.status === input.result.status &&
          record.summary === input.result.summary &&
          record.outputTail === input.result.outputTail &&
          now - record.ranAt < 300_000,
      );
    return existing ?? this.record(input);
  }

  list(
    threadId: string,
    options: { status?: HookRunStatus | undefined; hookId?: string | undefined; limit?: number | undefined } = {},
  ): HookRunRecord[] {
    const records = [...(this.byThread.get(threadId) ?? [])].reverse();
    const filtered = records.filter(
      (record) =>
        (options.status == null || record.status === options.status) &&
        (options.hookId == null || record.hookId === options.hookId),
    );
    return filtered.slice(0, options.limit ?? 10);
  }

  counts(threadId: string): { pass: number; fixed: number; fail: number; total: number } {
    const counts = { pass: 0, fixed: 0, fail: 0, total: 0 };
    for (const record of this.byThread.get(threadId) ?? []) {
      counts[record.status] += 1;
      counts.total += 1;
    }
    return counts;
  }

  clear(): void {
    this.byThread.clear();
  }
}

const MAX_AGENT_OUTPUT_CHARS = 12_000;

export function formatHookAgentPrompt(record: HookRunRecord): string {
  const name = record.hookName.length > 0 ? record.hookName : record.hookId;
  const label = name === record.hookId ? `"${name}"` : `"${name}" (\`${record.hookId}\`)`;
  const repo = record.repository != null && record.repository.length > 0 ? ` in ${record.repository}` : "";
  const duration = record.durationMs > 0 ? ` after ${(record.durationMs / 1000).toFixed(1)}s` : "";
  const statusLine =
    record.status === "fail"
      ? `Pre-commit hook ${label} failed${repo}${duration}.`
      : record.status === "fixed"
        ? `Pre-commit hook ${label} modified files${repo}${duration}.`
        : `Pre-commit hook ${label} passed${repo}${duration}.`;
  const output = tailOutput(record.outputTail, MAX_AGENT_OUTPUT_CHARS);
  const lines = [
    "The user sent this pre-commit hook result from the Merge Requests panel.",
    statusLine,
  ];
  if (record.summary.trim().length > 0) {
    lines.push(`Summary: ${record.summary.trim()}`);
  }
  lines.push(`Output:\n${output.length > 0 ? output : "(no output)"}`);
  if (record.status === "fail") {
    lines.push("Please inspect the failure, fix the underlying issue, and verify the hook passes.");
  }
  return lines.join("\n\n");
}
