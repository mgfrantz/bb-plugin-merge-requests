// Shared UI primitives, host-token button/input styles, and pure helpers for
// the Merge Requests frontend surfaces.
import {
  useRpc,
  experimental_Icon as Icon,
} from "@get-bb/plugin-sdk/app";
import type { UiContract, UiLabel, UiSummary, UiTarget } from "../../ui-contract.js";

export type Client = ReturnType<typeof useRpc<UiContract>>;
export type ProviderKind = "github" | "gitlab";
export type ListFilterState = "open" | "merged" | "closed" | "all";
export type BadgeTone = "ok" | "merged" | "warn" | "bad" | "muted";

export interface RepoSelection {
  provider: ProviderKind;
  host: string | null;
  repository: string;
}

export const PANEL_ID = "merge-requests";

export const BTN_BASE =
  "inline-flex items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
export const BTN_PRIMARY = `${BTN_BASE} bg-primary px-2.5 py-1.5 text-primary-foreground hover:bg-primary/90`;
export const BTN_SECONDARY = `${BTN_BASE} border border-border bg-background px-2.5 py-1.5 text-foreground hover:bg-accent hover:text-accent-foreground`;
export const BTN_GHOST = `${BTN_BASE} px-2 py-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground`;
export const BTN_OK = `${BTN_BASE} border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400`;
export const BTN_DANGER = `${BTN_BASE} border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-destructive hover:bg-destructive/15`;
export const INPUT_BASE =
  "rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function normalizeSelectionHost(provider: ProviderKind, host: string | null | undefined): string | null {
  const trimmed = host?.trim().toLowerCase() ?? "";
  if (trimmed.length === 0) return null;
  if (provider === "github" && trimmed === "github.com") return null;
  if (provider === "gitlab" && trimmed === "gitlab.com") return null;
  return trimmed;
}

export function repoKeyOf(target: { provider: ProviderKind; host?: string | null; repository: string }): string {
  const host = normalizeSelectionHost(target.provider, target.host);
  return `${target.provider}|${host ?? ""}|${target.repository.trim().replace(/\.git$/, "").toLowerCase()}`;
}

export function loadTarget(key: string): RepoSelection {
  try {
    const raw = localStorage.getItem(key);
    if (raw != null) {
      const parsed = JSON.parse(raw) as { provider?: string; host?: string | null; repository?: string };
      if (parsed.repository != null && parsed.repository.length > 0) {
        const provider: ProviderKind = parsed.provider === "gitlab" ? "gitlab" : "github";
        return {
          provider,
          host: normalizeSelectionHost(provider, parsed.host),
          repository: parsed.repository,
        };
      }
    }
  } catch {
    // Corrupt or missing local state: fall through to defaults.
  }
  return { provider: "github", host: null, repository: "" };
}

export function saveTarget(key: string, target: RepoSelection): void {
  try {
    localStorage.setItem(key, JSON.stringify(target));
  } catch {
    // Storage full or unavailable.
  }
}

export function targetOf(selection: RepoSelection): UiTarget {
  // RPC inputs must be JSON values: keys with `undefined` are refused at the
  // wire boundary, so the absent side is omitted, never set to undefined.
  const repository = selection.repository.trim();
  if (repository.length === 0) return {};
  const host = normalizeSelectionHost(selection.provider, selection.host);
  return {
    ...(selection.provider === "github" ? { github: repository } : { gitlab: repository }),
    ...(host != null ? { host } : {}),
  };
}

export function crArgs(cr: { provider: ProviderKind; repository: string }): UiTarget {
  return cr.provider === "github" ? { github: cr.repository } : { gitlab: cr.repository };
}

export function crRef(summary: { repository: string; provider: string; number: number }): string {
  return `${summary.repository}${summary.provider === "gitlab" ? "!" : "#"}${summary.number}`;
}

export function shortRef(summary: { provider: string; number: number }): string {
  return `${summary.provider === "gitlab" ? "!" : "#"}${summary.number}`;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (iso == null || iso.length === 0) return "";
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso.slice(0, 10);
  const diffSec = Math.round((Date.now() - time) / 1000);
  if (diffSec < 60) return "just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d ago`;
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function safeHexColor(color: string | null | undefined): string | null {
  if (color == null) return null;
  const cleaned = color.trim().replace(/^#/, "");
  return /^[0-9a-f]{6}$/i.test(cleaned) ? `#${cleaned}` : null;
}

/**
 * One retry for transient network failures between the host and the source
 * control host (the CLI itself never retries, so a stale read can never hide
 * a mutation the agent already performed).
 */
export async function retryTransient<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (!/i\/o timeout|ECONNRESET|ECONNREFUSED|dial tcp|timed out|socket hang up/i.test(message)) {
      throw cause;
    }
    return await work();
  }
}

export function StatusBadge(props: {
  children: string;
  tone: BadgeTone;
  icon?: string;
  title?: string;
}) {
  const tones: Record<BadgeTone, string> = {
    ok: "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
    merged: "border-purple-500/25 bg-purple-500/10 text-purple-600 dark:text-purple-400",
    warn: "border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400",
    bad: "border-destructive/30 bg-destructive/10 text-destructive",
    muted: "border-border bg-muted/70 text-muted-foreground",
  };
  return (
    <span
      title={props.title}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${tones[props.tone]}`}
    >
      {props.icon != null && <Icon name={props.icon} className="size-3 shrink-0" aria-hidden />}
      <span>{props.children}</span>
    </span>
  );
}

export function StateIcon(props: { state: string; isDraft?: boolean; className?: string }) {
  const size = props.className ?? "size-4";
  if (props.state === "merged") {
    return <Icon name="GitMerge" className={`${size} shrink-0 text-purple-600 dark:text-purple-400`} aria-hidden />;
  }
  if (props.state === "closed") {
    return <Icon name="X" fallback="GitPullRequest" className={`${size} shrink-0 text-destructive`} aria-hidden />;
  }
  if (props.isDraft) {
    return <Icon name="GitPullRequest" fallback="GitMerge" className={`${size} shrink-0 text-muted-foreground`} aria-hidden />;
  }
  return <Icon name="GitPullRequest" fallback="GitMerge" className={`${size} shrink-0 text-emerald-600 dark:text-emerald-400`} aria-hidden />;
}

export function CiBadge(props: { state: UiSummary["checksState"] | string | null }) {
  if (props.state == null || props.state === "none") return null;
  if (props.state === "passing") {
    return <StatusBadge tone="ok" icon="Check">CI passing</StatusBadge>;
  }
  if (props.state === "failing") {
    return <StatusBadge tone="bad" icon="X">CI failing</StatusBadge>;
  }
  return <StatusBadge tone="warn" icon="Clock">CI pending</StatusBadge>;
}

export function LabelChip(props: {
  label: UiLabel;
  onRemove?: () => void;
  disabled?: boolean;
}) {
  const dot = safeHexColor(props.label.color);
  const content = (
    <>
      {dot != null && (
        <span
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: dot }}
          aria-hidden
        />
      )}
      <span className="truncate">{props.label.name}</span>
      {props.onRemove != null && <Icon name="X" className="size-3 shrink-0 opacity-70" aria-hidden />}
    </>
  );

  if (props.onRemove != null) {
    return (
      <button
        type="button"
        disabled={props.disabled}
        title={`Remove label ${props.label.name}`}
        aria-label={`Remove label ${props.label.name}`}
        onClick={props.onRemove}
        className="inline-flex max-w-44 items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium leading-none text-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        {content}
      </button>
    );
  }

  return (
    <span className="inline-flex max-w-40 items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
      {content}
    </span>
  );
}

export function DiffStatCounts(props: { additions: number | null; deletions: number | null; className?: string }) {
  if (props.additions == null && props.deletions == null) return null;
  return (
    <span className={`inline-flex items-center gap-1 font-mono text-[11px] tabular-nums ${props.className ?? ""}`}>
      {props.additions != null && (
        <span className="text-emerald-600 dark:text-emerald-400">+{props.additions}</span>
      )}
      {props.deletions != null && (
        <span className="text-destructive">−{props.deletions}</span>
      )}
    </span>
  );
}

export function ListSkeleton() {
  return (
    <div className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex items-start gap-2.5 px-3 py-3">
          <div className="mt-0.5 size-4 animate-pulse rounded-full bg-muted" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="h-3.5 w-3/4 animate-pulse rounded bg-muted" />
            <div className="h-2.5 w-1/2 animate-pulse rounded bg-muted" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function DetailSkeleton(props: { number: number; provider: ProviderKind; onBack: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <button type="button" className={BTN_SECONDARY} onClick={props.onBack}>
          <Icon name="ArrowLeft" className="size-3.5" aria-hidden />
          <span>List</span>
        </button>
        <span className="font-mono text-xs text-muted-foreground">
          {props.provider === "gitlab" ? "!" : "#"}
          {props.number}
        </span>
      </div>
      <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
        <div className="h-4 w-4/5 animate-pulse rounded bg-muted" />
        <div className="flex gap-2">
          <div className="h-5 w-16 animate-pulse rounded-full bg-muted" />
          <div className="h-5 w-20 animate-pulse rounded-full bg-muted" />
        </div>
        <div className="h-3 w-2/3 animate-pulse rounded bg-muted" />
      </div>
      <div className="h-28 animate-pulse rounded-lg border border-border bg-card" />
    </div>
  );
}
