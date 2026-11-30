// Text and JSON rendering for the CLI. JSON mirrors the model types exactly;
// text is one line per row plus sections on detail views.
import type { CrCheck, CrDetail, CrSummary, ToolAuth } from "./types.js";

export function summaryLine(summary: CrSummary): string {
  const ref = `${summary.repository}${summary.provider === "gitlab" ? "!" : "#"}${summary.number}`;
  const bits: string[] = [];
  bits.push(summary.state === "open" ? (summary.isDraft ? "draft" : "open") : summary.state);
  if (summary.checksState != null && summary.checksState !== "none") bits.push(`ci:${summary.checksState}`);
  if (summary.reviewDecision === "approved") bits.push(`approved${summary.approvedBy.length > 0 ? ` by ${summary.approvedBy.join(",")}` : ""}`);
  if (summary.reviewDecision === "changes-requested") bits.push("changes-requested");
  if (summary.reviewDecision === "review-required") bits.push("review-required");
  if (summary.mergeability === "conflicting") bits.push("conflicts");
  if (summary.autoMerge === true) bits.push("auto-merge");
  if (summary.labels.length > 0) bits.push(summary.labels.map((label) => label.name).join(","));
  const label = bits.length > 0 ? ` [${bits.join(" · ")}]` : "";
  return `${ref}  ${summary.title}${label}\n    ${summary.headBranch} → ${summary.baseBranch} · ${summary.author ?? "unknown"}${summary.url.length > 0 ? ` · ${summary.url}` : ""}`;
}

export function summariesText(rows: readonly CrSummary[], header: string): string {
  if (rows.length === 0) return `${header}\n(nothing matched)`;
  return `${header}\n${rows.map((row) => summaryLine(row)).join("\n\n")}`;
}

function checkMark(state: CrCheck["state"]): string {
  switch (state) {
    case "success":
      return "✓";
    case "failure":
      return "✗";
    case "pending":
      return "…";
    case "skipped":
      return "–";
    default:
      return "·";
  }
}

export function detailText(detail: CrDetail): string {
  const lines: string[] = [summaryLine(detail)];
  lines.push("", "Description:", detail.body.length > 0 ? indent(detail.body, "  ") : "  (empty)");
  if (detail.checks.length > 0) {
    lines.push("", `Checks (${detail.checksState ?? "unknown"}):`);
    for (const check of detail.checks) {
      const url = check.url != null ? ` ${check.url}` : "";
      lines.push(`  ${checkMark(check.state)} ${check.name}${url}`);
    }
  } else if (detail.pipelineUrl != null) {
    lines.push("", `Pipeline: ${detail.pipelineUrl}`);
  }
  if (detail.approvedBy.length > 0) lines.push("", `Approved by: ${detail.approvedBy.join(", ")}`);
  if (detail.reviewers.length > 0) lines.push(`Requested reviewers: ${detail.reviewers.join(", ")}`);
  if (detail.labels.length > 0) lines.push(`Labels: ${detail.labels.map((label) => label.name).join(", ")}`);
  if (detail.comments.length > 0) {
    lines.push("", "Comments (newest first):");
    for (const comment of detail.comments) {
      lines.push(`  ${comment.createdAt.slice(0, 10)} ${comment.author ?? "unknown"}: ${indent(firstLines(comment.body), "    ")}`);
    }
  }
  if (detail.diff != null) {
    lines.push("", `Diff${detail.diffTruncated ? " (truncated)" : ""}:`, "```diff", detail.diff, "```");
  }
  return lines.join("\n");
}

function firstLines(body: string, max = 6): string {
  const lines = body.split("\n");
  return lines.length > max ? [...lines.slice(0, max), "…"].join("\n") : body;
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

export function statusText(auths: readonly ToolAuth[]): string {
  return auths
    .map((auth) => {
      if (!auth.installed) {
        return `${auth.tool}: not installed on the host machine — ${
          auth.tool === "gh" ? "install https://cli.github.com and run `gh auth login`" : "install https://gitlab.com/gitlab-org/cli and run `glab auth login`"
        }`;
      }
      const version = auth.version != null ? ` ${auth.version}` : "";
      const hosts =
        auth.hosts.length === 0
          ? "no hosts logged in — run `gh auth login` / `glab auth login` on the host machine"
          : auth.hosts.map((host) => `${host.host} as ${host.account ?? "unknown"}`).join(", ");
      return `${auth.tool}:${version} ${hosts}`;
    })
    .join("\n");
}

export function resultText(text: string, summary?: CrSummary): string {
  return summary != null ? `${text}\n${summaryLine(summary)}` : text;
}
