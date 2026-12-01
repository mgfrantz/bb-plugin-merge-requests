// Detail view: T3-style — header with change stats, Summary / Files / Checks
// tabs, and review/merge/label controls.
import { useEffect, useState } from "react";
import {
  Markdown,
  UrlLink,
  experimental_Icon as Icon,
} from "@get-bb/plugin-sdk/app";
import type { UiDetail } from "../../ui-contract.js";
import { FilesTab } from "./files-tab.js";
import {
  BTN_DANGER,
  BTN_GHOST,
  BTN_OK,
  BTN_PRIMARY,
  BTN_SECONDARY,
  CiBadge,
  DiffStatCounts,
  INPUT_BASE,
  LabelChip,
  StateIcon,
  StatusBadge,
  crArgs,
  crRef,
  formatRelativeTime,
  type BadgeTone,
  type Client,
} from "./shared.js";

type DetailTab = "summary" | "files" | "checks";

export function DetailView(props: {
  detail: UiDetail;
  busy: boolean;
  loadingDiff: boolean;
  onRequestDiff: () => void;
  onBack: () => void;
  act: (work: (rpc: Client) => Promise<string>) => Promise<void>;
}) {
  const { detail, act } = props;
  const [tab, setTab] = useState<DetailTab>("summary");
  const [commentDraft, setCommentDraft] = useState("");
  const [labelDraft, setLabelDraft] = useState("");
  const [mergeMethod, setMergeMethod] = useState<"merge" | "squash" | "rebase">("merge");
  const [autoMerge, setAutoMerge] = useState(false);
  const [deleteBranch, setDeleteBranch] = useState(false);

  const isGithub = detail.provider === "github";
  const isOpen = detail.state === "open";
  const hostName = isGithub ? "GitHub" : "GitLab";

  // Automatically fetch the diff the first time the user opens the Files tab.
  useEffect(() => {
    if (tab === "files" && detail.diff == null && !props.loadingDiff) {
      props.onRequestDiff();
    }
  }, [tab, detail.diff, props.loadingDiff, props.onRequestDiff]);

  const stateTone: BadgeTone =
    detail.state === "merged" ? "merged" : detail.state === "open" && !detail.isDraft ? "ok" : "muted";
  const stateLabel =
    detail.state === "open" && detail.isDraft
      ? "Draft"
      : detail.state.charAt(0).toUpperCase() + detail.state.slice(1);

  return (
    <div className="flex flex-col gap-3">
      {/* Top navigation bar */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button type="button" className={`${BTN_SECONDARY} px-2 py-1`} onClick={props.onBack}>
            <Icon name="ArrowLeft" className="size-3.5" aria-hidden />
            <span>List</span>
          </button>
          <span className="truncate font-mono text-xs text-muted-foreground">{crRef(detail)}</span>
        </div>
        {detail.url.length > 0 && (
          <UrlLink href={detail.url} className={`${BTN_GHOST} shrink-0 text-[11px]`}>
            <span>Open on {hostName}</span>
            <Icon name="ExternalLink" className="size-3" aria-hidden />
          </UrlLink>
        )}
      </div>

      {/* Header card */}
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
        <div className="flex items-start gap-2">
          <div className="mt-0.5">
            <StateIcon state={detail.state} isDraft={detail.isDraft} className="size-4" />
          </div>
          <h2 className="min-w-0 flex-1 text-sm font-semibold leading-snug text-foreground">
            {detail.title}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge tone={stateTone}>{stateLabel}</StatusBadge>
          <CiBadge state={detail.checksState} />
          {detail.reviewDecision === "approved" && (
            <StatusBadge tone="ok" icon="Check">
              {detail.approvedBy.length > 0 ? `Approved by ${detail.approvedBy.join(", ")}` : "Approved"}
            </StatusBadge>
          )}
          {detail.reviewDecision === "changes-requested" && (
            <StatusBadge tone="bad">Changes requested</StatusBadge>
          )}
          {detail.reviewDecision === "review-required" && (
            <StatusBadge tone="warn">Review required</StatusBadge>
          )}
          {detail.mergeability === "conflicting" && (
            <StatusBadge tone="bad" icon="AlertCircle">Conflicts</StatusBadge>
          )}
          {detail.autoMerge === true && <StatusBadge tone="ok">Auto-merge armed</StatusBadge>}
          <DiffStatCounts additions={detail.additions} deletions={detail.deletions} />
          {detail.changedFiles != null && (
            <StatusBadge tone="muted">
              {`${detail.changedFiles} ${detail.changedFiles === 1 ? "file" : "files"}`}
            </StatusBadge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
          <span className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
            {detail.headBranch} → {detail.baseBranch}
          </span>
          {detail.headSha != null && (
            <span className="font-mono text-[10px]" title={detail.headSha}>
              {detail.headSha.slice(0, 8)}
            </span>
          )}
          {detail.author != null && <span>@{detail.author}</span>}
          {detail.mergedAt != null ? (
            <span title={detail.mergedAt}>merged {formatRelativeTime(detail.mergedAt)}</span>
          ) : (
            detail.updatedAt.length > 0 && (
              <span title={detail.updatedAt}>updated {formatRelativeTime(detail.updatedAt)}</span>
            )
          )}
        </div>
      </div>

      {/* Tabs */}
      <div role="tablist" className="flex items-center gap-1 border-b border-border">
        {(
          [
            ["summary", "Summary", detail.comments.length > 0 ? detail.comments.length : null],
            ["files", "Files", detail.changedFiles],
            ["checks", "Checks", detail.checks.length > 0 ? detail.checks.length : null],
          ] as const
        ).map(([key, label, count]) => {
          const active = tab === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                active
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => setTab(key)}
            >
              <span>{label}</span>
              {count != null && (
                <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Tab panel content */}
      <div className="flex flex-col gap-2">
        {tab === "summary" && <SummaryTab detail={detail} />}
        {tab === "files" && (
          <FilesTab
            detail={detail}
            loadingDiff={props.loadingDiff}
            onRequestDiff={props.onRequestDiff}
          />
        )}
        {tab === "checks" && <ChecksTab detail={detail} />}
      </div>

      {/* Review composer and merge controls */}
      {isOpen ? (
        <section className="flex flex-col gap-2.5 border-t border-border pt-3">
          {/* Review note & review verdicts */}
          <div className="flex flex-col gap-2">
            <textarea
              aria-label="Review note"
              rows={2}
              placeholder="Write a comment, approval note, or requested changes…"
              className={`${INPUT_BASE} resize-y`}
              value={commentDraft}
              onChange={(event) => setCommentDraft(event.target.value)}
            />
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className={BTN_SECONDARY}
                disabled={props.busy || commentDraft.trim().length === 0}
                onClick={() =>
                  void act(async (rpc) => {
                    await rpc.call("comment", { ...crArgs(detail), number: detail.number, body: commentDraft.trim() });
                    setCommentDraft("");
                    return "Comment posted.";
                  })
                }
              >
                Comment
              </button>
              <button
                type="button"
                className={BTN_OK}
                disabled={props.busy}
                title={isGithub ? "Approve with an optional note" : "Approve (a note is posted as a comment)"}
                onClick={() =>
                  void act(async (rpc) => {
                    const note = commentDraft.trim();
                    await rpc.call("review", {
                      ...crArgs(detail),
                      number: detail.number,
                      verdict: "approve",
                      ...(note.length > 0 ? { body: note } : {}),
                    });
                    setCommentDraft("");
                    return "Approval submitted.";
                  })
                }
              >
                <Icon name="Check" className="size-3.5" aria-hidden />
                <span>Approve</span>
              </button>
              <button
                type="button"
                className={BTN_DANGER}
                disabled={props.busy || commentDraft.trim().length === 0}
                title="Request changes (requires a note)"
                onClick={() =>
                  void act(async (rpc) => {
                    await rpc.call("review", {
                      ...crArgs(detail),
                      number: detail.number,
                      verdict: "request-changes",
                      body: commentDraft.trim(),
                    });
                    setCommentDraft("");
                    return "Changes requested.";
                  })
                }
              >
                Request changes
              </button>
            </div>
          </div>

          {/* Merge & lifecycle card */}
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/35 p-2.5">
            <select
              aria-label="Merge method"
              className={`${INPUT_BASE} px-2 py-1`}
              value={mergeMethod}
              onChange={(event) => setMergeMethod(event.target.value as typeof mergeMethod)}
            >
              <option value="merge">Merge commit</option>
              <option value="squash">Squash</option>
              {isGithub && <option value="rebase">Rebase</option>}
            </select>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="accent-primary"
                checked={autoMerge}
                onChange={(event) => setAutoMerge(event.target.checked)}
              />
              <span>Auto-merge</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="accent-primary"
                checked={deleteBranch}
                onChange={(event) => setDeleteBranch(event.target.checked)}
              />
              <span>Delete branch</span>
            </label>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={props.busy}
                title={
                  detail.headSha != null
                    ? `Merges only if the head is still ${detail.headSha.slice(0, 10)}`
                    : "Merges without a head guard (none reported)"
                }
                onClick={() =>
                  void act(async (rpc) => {
                    const summary = await rpc.call("merge", {
                      ...crArgs(detail),
                      number: detail.number,
                      method: mergeMethod,
                      auto: autoMerge,
                      disableAuto: false,
                      deleteBranch,
                      ...(detail.headSha != null ? { expectedHeadSha: detail.headSha } : {}),
                    });
                    return summary.summary.state === "merged" ? "Merged." : "Auto-merge armed.";
                  })
                }
              >
                <Icon name="GitMerge" className="size-3.5" aria-hidden />
                <span>{autoMerge ? "Auto-merge" : "Merge"}</span>
              </button>
              {!detail.isDraft ? (
                <button
                  type="button"
                  className={BTN_SECONDARY}
                  disabled={props.busy}
                  onClick={() =>
                    void act(async (rpc) => {
                      await rpc.call("setState", { ...crArgs(detail), number: detail.number, action: "draft" });
                      return "Marked as draft.";
                    })
                  }
                >
                  Draft
                </button>
              ) : (
                <button
                  type="button"
                  className={BTN_SECONDARY}
                  disabled={props.busy}
                  onClick={() =>
                    void act(async (rpc) => {
                      await rpc.call("setState", { ...crArgs(detail), number: detail.number, action: "ready" });
                      return "Marked ready.";
                    })
                  }
                >
                  Ready
                </button>
              )}
              <button
                type="button"
                className={BTN_GHOST}
                disabled={props.busy}
                onClick={() =>
                  void act(async (rpc) => {
                    await rpc.call("setState", { ...crArgs(detail), number: detail.number, action: "close" });
                    return "Closed.";
                  })
                }
              >
                Close
              </button>
            </div>
          </div>

          {/* Labels */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Icon name="Tag" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            {detail.labels.map((label) => (
              <LabelChip
                key={label.name}
                label={label}
                disabled={props.busy}
                onRemove={() =>
                  void act(async (rpc) => {
                    await rpc.call("setLabels", {
                      ...crArgs(detail),
                      number: detail.number,
                      add: [],
                      remove: [label.name],
                    });
                    return `Removed ${label.name}`;
                  })
                }
              />
            ))}
            <input
              aria-label="Labels to add, comma separated"
              placeholder="+ add labels (Enter)…"
              className={`${INPUT_BASE} w-40 px-2 py-0.5 text-[11px]`}
              value={labelDraft}
              onChange={(event) => setLabelDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || labelDraft.trim().length === 0) return;
                void act(async (rpc) => {
                  await rpc.call("setLabels", {
                    ...crArgs(detail),
                    number: detail.number,
                    add: labelDraft.split(",").map((name) => name.trim()).filter((name) => name.length > 0),
                    remove: [],
                  });
                  setLabelDraft("");
                  return "Labels added.";
                });
              }}
            />
          </div>
        </section>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          {detail.labels.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {detail.labels.map((label) => (
                <LabelChip key={label.name} label={label} />
              ))}
            </div>
          )}
          {detail.state === "closed" && (
            <button
              type="button"
              className={BTN_SECONDARY}
              disabled={props.busy}
              onClick={() =>
                void act(async (rpc) => {
                  await rpc.call("setState", { ...crArgs(detail), number: detail.number, action: "reopen" });
                  return "Reopened.";
                })
              }
            >
              Reopen
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SummaryTab(props: { detail: UiDetail }) {
  const { detail } = props;
  return (
    <div className="flex flex-col gap-3 pb-1 text-xs">
      {detail.body.trim().length > 0 ? (
        <div className="rounded-lg border border-border bg-card p-3">
          <Markdown content={detail.body} />
        </div>
      ) : (
        <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">
          No description provided.
        </p>
      )}

      {(detail.reviewers.length > 0 || detail.assignees.length > 0) && (
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-lg border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
          {detail.reviewers.length > 0 && (
            <div>
              <span className="font-medium text-foreground">Reviewers:</span>{" "}
              {detail.reviewers.map((r) => `@${r}`).join(", ")}
            </div>
          )}
          {detail.assignees.length > 0 && (
            <div>
              <span className="font-medium text-foreground">Assignees:</span>{" "}
              {detail.assignees.map((a) => `@${a}`).join(", ")}
            </div>
          )}
        </div>
      )}

      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          <Icon name="MessageSquare" className="size-3.5" aria-hidden />
          <span>
            Comments{" "}
            {detail.commentsTruncated
              ? "(latest 20)"
              : detail.comments.length > 0
                ? `(${detail.comments.length})`
                : ""}
          </span>
        </div>
        {detail.comments.length === 0 ? (
          <p className="text-xs text-muted-foreground">No comments yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {detail.comments.map((comment, index) => (
              <li
                key={`${comment.createdAt}:${index}`}
                className="rounded-lg border border-border bg-card p-2.5"
              >
                <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="font-medium text-foreground">@{comment.author ?? "unknown"}</span>
                  <span title={comment.createdAt}>{formatRelativeTime(comment.createdAt)}</span>
                </div>
                <Markdown content={comment.body} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {detail.pipelineUrl != null && (
        <UrlLink href={detail.pipelineUrl} className={`${BTN_GHOST} self-start text-[11px]`}>
          <span>View pipeline</span>
          <Icon name="ExternalLink" className="size-3" aria-hidden />
        </UrlLink>
      )}
    </div>
  );
}

function ChecksTab(props: { detail: UiDetail }) {
  const { detail } = props;
  if (detail.checks.length === 0 && detail.pipelineUrl == null) {
    return (
      <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/20 px-4 py-6 text-center">
        <Icon name="Clock" className="size-5 text-muted-foreground" aria-hidden />
        <p className="text-xs text-muted-foreground">No CI checks reported for this change.</p>
      </div>
    );
  }
  const passing = detail.checks.filter((c) => c.state === "success").length;
  const failing = detail.checks.filter((c) => c.state === "failure").length;
  const pending = detail.checks.filter((c) => c.state === "pending").length;

  return (
    <div className="flex flex-col gap-2 pb-1">
      {detail.checks.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {passing > 0 && <StatusBadge tone="ok" icon="Check">{`${passing} passing`}</StatusBadge>}
          {failing > 0 && <StatusBadge tone="bad" icon="X">{`${failing} failing`}</StatusBadge>}
          {pending > 0 && <StatusBadge tone="warn" icon="Clock">{`${pending} pending`}</StatusBadge>}
        </div>
      )}

      <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card text-xs">
        {detail.checks.map((check) => {
          const iconName =
            check.state === "success"
              ? "Check"
              : check.state === "failure"
                ? "X"
                : check.state === "pending"
                  ? "Clock"
                  : "Minus";
          const iconTone =
            check.state === "success"
              ? "text-emerald-600 dark:text-emerald-400"
              : check.state === "failure"
                ? "text-destructive"
                : check.state === "pending"
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-muted-foreground";
          return (
            <li
              key={`${check.name}:${check.url ?? ""}`}
              className="flex items-center gap-2 px-3 py-2 transition-colors hover:bg-accent/40"
            >
              <Icon name={iconName} className={`size-3.5 shrink-0 ${iconTone}`} aria-hidden />
              {check.url != null ? (
                <UrlLink
                  href={check.url}
                  className="min-w-0 flex-1 truncate text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
                >
                  {check.name}
                </UrlLink>
              ) : (
                <span className="min-w-0 flex-1 truncate text-foreground">{check.name}</span>
              )}
              <span className="shrink-0 text-[11px] capitalize text-muted-foreground">{check.state}</span>
            </li>
          );
        })}
        {detail.checks.length === 0 && detail.pipelineUrl != null && (
          <li className="flex items-center justify-between gap-2 px-3 py-2.5 text-muted-foreground">
            <span>Per-job checks not reported</span>
            <UrlLink href={detail.pipelineUrl} className={`${BTN_GHOST} text-[11px]`}>
              <span>Open pipeline</span>
              <Icon name="ExternalLink" className="size-3" aria-hidden />
            </UrlLink>
          </li>
        )}
      </ul>
    </div>
  );
}
