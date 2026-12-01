// The Merge Requests side panel, timeline cards, and thread context chip:
// pick a repository, browse open/merged/closed change requests, inspect diffs
// and checks, and comment, review, merge, or label — all styled with BB's live
// theme tokens and host components.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  useRpc,
  useRealtime,
  useBbNavigate,
  Markdown,
  UrlLink,
  experimental_useAppPanel as useAppPanel,
  experimental_usePluginId as usePluginId,
  experimental_Diff as Diff,
  experimental_Icon as Icon,
  experimental_THREAD_CONTEXT_SEGMENT_GROUPS as SEGMENT_GROUPS,
  type DiffViewMode,
  type JsonValue,
  type PluginNavPanelProps,
  type PluginTimelineRendererProps,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  UiAuth,
  UiContract,
  UiDetail,
  UiLabel,
  UiRememberedRepo,
  UiSummary,
  UiTarget,
} from "./ui-contract.js";

type Client = ReturnType<typeof useRpc<UiContract>>;
type ProviderKind = "github" | "gitlab";
type ListFilterState = "open" | "merged" | "closed" | "all";
type BadgeTone = "ok" | "merged" | "warn" | "bad" | "muted";

interface RepoSelection {
  provider: ProviderKind;
  host: string | null;
  repository: string;
}

const PANEL_ID = "merge-requests";

const BTN_BASE =
  "inline-flex items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const BTN_PRIMARY = `${BTN_BASE} bg-primary px-2.5 py-1.5 text-primary-foreground hover:bg-primary/90`;
const BTN_SECONDARY = `${BTN_BASE} border border-border bg-background px-2.5 py-1.5 text-foreground hover:bg-accent hover:text-accent-foreground`;
const BTN_GHOST = `${BTN_BASE} px-2 py-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground`;
const BTN_OK = `${BTN_BASE} border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400`;
const BTN_DANGER = `${BTN_BASE} border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-destructive hover:bg-destructive/15`;
const INPUT_BASE =
  "rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function normalizeSelectionHost(provider: ProviderKind, host: string | null | undefined): string | null {
  const trimmed = host?.trim().toLowerCase() ?? "";
  if (trimmed.length === 0) return null;
  if (provider === "github" && trimmed === "github.com") return null;
  if (provider === "gitlab" && trimmed === "gitlab.com") return null;
  return trimmed;
}

function repoKeyOf(target: { provider: ProviderKind; host?: string | null; repository: string }): string {
  const host = normalizeSelectionHost(target.provider, target.host);
  return `${target.provider}|${host ?? ""}|${target.repository.trim().replace(/\.git$/, "").toLowerCase()}`;
}

function loadTarget(key: string): RepoSelection {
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

function saveTarget(key: string, target: RepoSelection): void {
  try {
    localStorage.setItem(key, JSON.stringify(target));
  } catch {
    // Storage full or unavailable.
  }
}

function targetOf(selection: RepoSelection): UiTarget {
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

function crArgs(cr: { provider: ProviderKind; repository: string }): UiTarget {
  return cr.provider === "github" ? { github: cr.repository } : { gitlab: cr.repository };
}

function crRef(summary: { repository: string; provider: string; number: number }): string {
  return `${summary.repository}${summary.provider === "gitlab" ? "!" : "#"}${summary.number}`;
}

function shortRef(summary: { provider: string; number: number }): string {
  return `${summary.provider === "gitlab" ? "!" : "#"}${summary.number}`;
}

function formatRelativeTime(iso: string | null | undefined): string {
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
async function retryTransient<T>(work: () => Promise<T>): Promise<T> {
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

function StatusBadge(props: {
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

function StateIcon(props: { state: string; isDraft?: boolean; className?: string }) {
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

function CiBadge(props: { state: UiSummary["checksState"] | string | null }) {
  if (props.state == null || props.state === "none") return null;
  if (props.state === "passing") {
    return <StatusBadge tone="ok" icon="Check">CI passing</StatusBadge>;
  }
  if (props.state === "failing") {
    return <StatusBadge tone="bad" icon="X">CI failing</StatusBadge>;
  }
  return <StatusBadge tone="warn" icon="Clock">CI pending</StatusBadge>;
}

function LabelChip(props: {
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

function DiffStatCounts(props: { additions: number | null; deletions: number | null; className?: string }) {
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

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: PANEL_ID,
    title: "Merge Requests",
    icon: "GitMerge",
    path: "mr",
    component: Panel,
  });

  // The side-panel tab action: appears in the new-tab picker beside a thread
  // (like Open browser or Jira) and opens the panel as a closable tab that
  // knows its thread's checkout.
  app.slots.experimental_tab({
    id: PANEL_ID,
    title: "Merge Requests",
    icon: "GitMerge",
    tooltip: "Browse and act on pull/merge requests",
    context: { kind: "thread" },
    availability: "action",
    layout: "padded",
    component: PanelTab,
    run: ({ experimental_panel }) => {
      experimental_panel.openTab({
        tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" },
        title: "Merge Requests",
      });
    },
  });

  // When an agent opens or creates a change request (mr_view / mr_create, or
  // `bb mr view` / `bb mr create`), the server announces it over realtime and
  // this app-wide layer opens the panel tab focused on that change request.
  app.slots.experimental_appOverlay({
    id: "follow-agent",
    component: FollowAgent,
  });

  // The agent's mr_view / mr_create tool rows render as a change-request card
  // with an "Open in panel" button — a click-driven path into the same tab.
  app.slots.experimental_timelineRenderer({
    kind: "tool",
    component: MrToolCard,
  });

  // The follow-the-agent listener lives HERE, inside the thread view, so
  // `useAppPanel()` is the thread's own side panel and the tab opens into the
  // sidebar. The chip doubles as a manual way back into the last announced
  // change request.
  app.slots.experimental_threadContextSegment({
    id: "agent-pr",
    title: "Merge Requests",
    group: SEGMENT_GROUPS.git,
    summary: AgentPrSegment,
  });
});

interface Announce {
  provider: ProviderKind;
  repository: string;
  number: number;
  ts: number;
  threadId: string | null;
}

/** Module-level handoff: a thread segment that handled an announce sets this, so the app-wide overlay does not fall back to the full page. */
let lastHandledAnnounce: string | null = null;

function readAnnounce(payload: unknown): (Announce & { key: string }) | null {
  if (payload === null || typeof payload !== "object") return null;
  const event = payload as { provider?: unknown; repository?: unknown; number?: unknown; ts?: unknown; threadId?: unknown };
  if (
    (event.provider !== "github" && event.provider !== "gitlab") ||
    typeof event.repository !== "string" ||
    event.repository.length === 0 ||
    typeof event.number !== "number" ||
    !Number.isInteger(event.number) ||
    event.number < 1
  ) {
    return null;
  }
  const ts = typeof event.ts === "number" ? event.ts : 0;
  return {
    provider: event.provider,
    repository: event.repository,
    number: event.number,
    ts,
    threadId: typeof event.threadId === "string" ? event.threadId : null,
    key: `${event.repository}/${event.number}/${ts}`,
  };
}

/** The context-row chip: follows the agent's announced change request and opens the panel tab. */
function AgentPrSegment(props: ExperimentalThreadContextSegmentProps) {
  const panel = useAppPanel();
  const [last, setLast] = useState<Announce | null>(null);
  const open = useCallback(
    (announce: Announce) => {
      const label = crRef(announce);
      panel.openTab({
        tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" },
        params: { provider: announce.provider, repository: announce.repository, number: announce.number } as unknown as JsonValue,
        title: label,
      });
    },
    [panel],
  );
  useRealtime("merge-requests-open", (payload) => {
    const announce = readAnnounce(payload);
    if (announce == null) return;
    if (announce.threadId != null && announce.threadId !== props.threadId) return;
    setLast(announce);
    lastHandledAnnounce = announce.key;
    open(announce);
  });
  const label = last != null ? shortRef(last) : "MRs";
  const fullLabel = last != null ? crRef(last) : "Merge Requests";
  return (
    <button
      type="button"
      className="inline-flex max-w-44 items-center gap-1 rounded-md border border-border/70 bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title={last != null ? `Open ${fullLabel} in the Merge Requests panel` : "Open the Merge Requests panel"}
      onClick={() => {
        if (last != null) open(last);
        else panel.openTab({ tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" }, title: "Merge Requests" });
      }}
    >
      <Icon name="GitMerge" className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate font-mono">{label}</span>
    </button>
  );
}

interface CrPreset {
  provider: ProviderKind;
  repository: string;
  number: number | null;
}

/** The agent's mr_view / mr_create tool rows become a change-request card. */
const MR_TOOLS = new Set(["mr_view", "mr_create"]);

function MrToolCard(props: PluginTimelineRendererProps) {
  if (!MR_TOOLS.has(props.row.toolName ?? "") || props.row.completedAt == null) {
    return <props.Original />;
  }
  const card = readCard(props.payload);
  if (card === null) return <props.Original />;
  return <CrCard card={card} />;
}

interface CrCardData {
  provider: ProviderKind;
  repository: string;
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  checksState: string | null;
  reviewDecision: string;
  additions: number | null;
  deletions: number | null;
}

/** Tool rows carry `{ arguments, output }`; the output is our JSON summary. */
function readCard(payload: JsonValue | undefined): CrCardData | null {
  if (payload === null || typeof payload !== "object") return null;
  const output = (payload as { output?: unknown }).output;
  let data: unknown = output;
  if (data != null && typeof data === "object" && Array.isArray((data as { content?: unknown }).content)) {
    const parts = (data as { content: { type?: unknown; text?: unknown }[] }).content;
    data = parts.find((part) => part.type === "text")?.text;
  }
  if (typeof data === "string") {
    try {
      data = JSON.parse(data) as unknown;
    } catch {
      return null;
    }
  }
  if (data === null || typeof data !== "object") return null;
  const candidate = data as Partial<CrCardData>;
  if (
    (candidate.provider !== "github" && candidate.provider !== "gitlab") ||
    typeof candidate.repository !== "string" ||
    typeof candidate.number !== "number" ||
    typeof candidate.title !== "string"
  ) {
    return null;
  }
  return {
    provider: candidate.provider,
    repository: candidate.repository,
    number: candidate.number,
    title: candidate.title,
    url: typeof candidate.url === "string" ? candidate.url : "",
    state: typeof candidate.state === "string" ? candidate.state : "open",
    isDraft: candidate.isDraft === true,
    checksState: typeof candidate.checksState === "string" ? candidate.checksState : null,
    reviewDecision: typeof candidate.reviewDecision === "string" ? candidate.reviewDecision : "none",
    additions: typeof candidate.additions === "number" ? candidate.additions : null,
    deletions: typeof candidate.deletions === "number" ? candidate.deletions : null,
  };
}

function CrCard({ card }: { card: CrCardData }) {
  const panel = useAppPanel();
  const fullRef = crRef(card);
  const stateTone: BadgeTone =
    card.state === "merged" ? "merged" : card.state === "open" && !card.isDraft ? "ok" : "muted";
  const stateLabel = card.state === "open" && card.isDraft ? "draft" : card.state;
  const open = () => {
    panel.openTab({
      tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" },
      params: { provider: card.provider, repository: card.repository, number: card.number } as unknown as JsonValue,
      title: fullRef,
    });
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-card-foreground shadow-2xs">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <div className="mt-0.5">
          <StateIcon state={card.state} isDraft={card.isDraft} className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span className="truncate text-xs font-semibold text-foreground">{card.title}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{fullRef}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <StatusBadge tone={stateTone}>{stateLabel}</StatusBadge>
            <CiBadge state={card.checksState} />
            {card.reviewDecision === "approved" && <StatusBadge tone="ok" icon="Check">Approved</StatusBadge>}
            {card.reviewDecision === "changes-requested" && <StatusBadge tone="bad">Changes requested</StatusBadge>}
            <DiffStatCounts additions={card.additions} deletions={card.deletions} />
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {card.url.length > 0 && (
          <UrlLink
            href={card.url}
            className={`${BTN_GHOST} px-2 py-1 text-[11px]`}
            title={`Open ${fullRef} on ${card.provider === "gitlab" ? "GitLab" : "GitHub"}`}
          >
            <Icon name="ExternalLink" className="size-3.5" aria-hidden />
            <span>Open</span>
          </UrlLink>
        )}
        <button type="button" className={`${BTN_SECONDARY} px-2.5 py-1 text-[11px]`} onClick={open}>
          <span>View in panel</span>
        </button>
      </div>
    </div>
  );
}

/** Last-resort announce handling for surfaces with no thread segment mounted. */
function FollowAgent() {
  const panel = useAppPanel();
  const navigate = useBbNavigate();
  useRealtime("merge-requests-open", (payload) => {
    const announce = readAnnounce(payload);
    if (announce == null) return;
    const key = announce.key;
    // A thread context segment (inside the thread view) opens the side-panel
    // tab and marks the announce handled; give it a beat to do so.
    setTimeout(() => {
      if (lastHandledAnnounce === key) return;
      const label = crRef(announce);
      const opened = panel.openTab({
        tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" },
        params: { provider: announce.provider, repository: announce.repository, number: announce.number } as unknown as JsonValue,
        title: label,
      });
      if (opened) {
        lastHandledAnnounce = key;
        toast(`Opened ${label} in the panel`);
        return;
      }
      // Declined (no side panel here): the full panel page always exists.
      navigate.toPluginPanel("mr", {
        subPath: `open/${announce.provider}/${announce.repository}/${announce.number}`,
      });
      lastHandledAnnounce = key;
      toast(`Opened ${label} in Merge Requests`);
    }, 400);
  });
  return null;
}

/** The thread tab hands the panel the thread, so it can auto-detect the repo. */
function PanelTab(props: { threadId: string; params: unknown }) {
  const preset = useMemo(() => readPreset(props.params), [props.params]);
  return <Panel subPath="" threadId={props.threadId} preset={preset} />;
}

/** Tab params naming the change request an agent announced, when present. */
function readPreset(params: unknown): CrPreset | null {
  if (params === null || typeof params !== "object") return null;
  const candidate = params as { provider?: unknown; repository?: unknown; number?: unknown };
  if (
    typeof candidate.repository !== "string" ||
    candidate.repository.length === 0 ||
    (candidate.provider !== "github" && candidate.provider !== "gitlab")
  ) {
    return null;
  }
  return {
    provider: candidate.provider,
    repository: candidate.repository,
    number: typeof candidate.number === "number" && Number.isInteger(candidate.number) && candidate.number >= 1 ? candidate.number : null,
  };
}

/**
 * The panel route encodes a focused change request as
 * `open/<provider>/<repository…>/<number>` — the repository may carry its own
 * slashes, so everything between the provider and the final number is it.
 */
function readRoutePreset(subPath: string | undefined): CrPreset | null {
  if (subPath == null || subPath.length === 0) return null;
  const segments = subPath.split("/").map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  if (segments[0] !== "open" || segments.length < 4) return null;
  const provider = segments[1];
  const number = Number(segments[segments.length - 1]);
  const repository = segments.slice(2, -1).join("/");
  if ((provider !== "github" && provider !== "gitlab") || repository.length === 0) return null;
  if (!Number.isInteger(number) || number < 1) return null;
  return { provider, repository, number };
}

function Panel({ threadId, preset, subPath }: PluginNavPanelProps & { threadId?: string | null; preset?: CrPreset | null }) {
  const pluginId = usePluginId();
  const routePreset = useMemo(() => readRoutePreset(subPath), [subPath]);
  const effectivePreset = preset ?? routePreset;
  const rpc = useRpc<UiContract>();

  /** Thread tabs remember per thread; the sidebar page keeps one shared choice. */
  const storeKey = threadId != null && threadId.length > 0 ? `${pluginId}:target:${threadId}` : `${pluginId}:target`;
  const [selection, setSelection] = useState<RepoSelection>(() => loadTarget(storeKey));
  const [knownRepos, setKnownRepos] = useState<UiRememberedRepo[]>([]);
  const [detectedRepo, setDetectedRepo] = useState<RepoSelection | null>(null);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [state, setState] = useState<ListFilterState>("open");
  const [filterText, setFilterText] = useState("");
  const [rows, setRows] = useState<UiSummary[] | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [auths, setAuths] = useState<UiAuth[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<UiDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wantDiff, setWantDiff] = useState(false);
  const detailRequestId = useRef(0);

  const loadRepositories = useCallback(async (): Promise<{
    current: RepoSelection | null;
    repositories: UiRememberedRepo[];
  }> => {
    setLoadingRepos(true);
    try {
      const result = await rpc.call(
        "repositories",
        threadId != null && threadId.length > 0 ? { threadId } : null,
      );
      const current: RepoSelection | null =
        result.current != null && result.current.repository.length > 0
          ? {
              provider: result.current.provider,
              host: normalizeSelectionHost(result.current.provider, result.current.host),
              repository: result.current.repository,
            }
          : null;
      setDetectedRepo(current);
      setKnownRepos(result.repositories);
      return { current, repositories: result.repositories };
    } catch {
      return { current: null, repositories: [] };
    } finally {
      setLoadingRepos(false);
    }
  }, [rpc, threadId]);

  const loadList = useCallback(async () => {
    if (selection.repository.trim().length === 0) {
      setRows(null);
      return;
    }
    setLoadingList(true);
    setError(null);
    try {
      const result = await retryTransient(() =>
        rpc.call("list", {
          ...targetOf(selection),
          ...(threadId != null && threadId.length > 0 ? { threadId } : {}),
          state,
          limit: 30,
        }),
      );
      setRows(result.rows);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoadingList(false);
    }
  }, [rpc, selection, state, threadId]);

  const loadStatus = useCallback(async () => {
    try {
      setAuths((await rpc.call("status", null)).auths);
    } catch {
      setAuths(null);
    }
  }, [rpc]);

  const loadDetail = useCallback(
    async (number: number, withDiff: boolean) => {
      const reqId = ++detailRequestId.current;
      setError(null);
      if (withDiff) setLoadingDiff(true);
      else setLoadingDetail(true);
      try {
        const result = await retryTransient(() =>
          rpc.call("view", {
            ...targetOf(selection),
            ...(threadId != null && threadId.length > 0 ? { threadId } : {}),
            number,
            withDiff,
            comments: 20,
          }),
        );
        if (reqId !== detailRequestId.current) return;
        setDetail(result.detail);
        if (result.detail === null) {
          setError(`${selection.provider === "gitlab" ? "Merge" : "Pull"} request #${number} was not found.`);
        }
      } catch (cause) {
        if (reqId !== detailRequestId.current) return;
        if (!withDiff) setDetail(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (reqId === detailRequestId.current) {
          setLoadingDetail(false);
          setLoadingDiff(false);
        }
      }
    },
    [rpc, selection, threadId],
  );

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const chooseRepo = useCallback(
    (next: RepoSelection) => {
      const cleaned: RepoSelection = {
        provider: next.provider,
        host: normalizeSelectionHost(next.provider, next.host),
        repository: next.repository.trim().replace(/\.git$/, ""),
      };
      if (cleaned.repository.length === 0) return;
      saveTarget(storeKey, cleaned);
      setSelection(cleaned);
      setSelected(null);
      setDetail(null);
      setWantDiff(false);
      setFilterText("");
      setError(null);
    },
    [storeKey],
  );

  /** A thread tab prefills from the thread's own checkout every time it opens. */
  const detectFromThread = useCallback(async () => {
    if (threadId == null || threadId.length === 0) return;
    setDetecting(true);
    try {
      const { target } = await rpc.call("detect", { threadId });
      if (target != null && target.repository.length > 0) {
        const next: RepoSelection = {
          provider: target.provider,
          host: normalizeSelectionHost(target.provider, target.host),
          repository: target.repository,
        };
        setDetectedRepo(next);
        saveTarget(storeKey, next);
        setSelection(next);
        void loadRepositories();
      }
    } catch {
      // No checkout to read; the picker stays manual.
    } finally {
      setDetecting(false);
    }
  }, [rpc, threadId, storeKey, loadRepositories]);

  const forgetRepo = useCallback(
    async (repo: UiRememberedRepo) => {
      try {
        await rpc.call("forgetRepository", {
          provider: repo.provider,
          host: repo.host,
          repository: repo.repository,
        });
        setKnownRepos((prev) => prev.filter((item) => repoKeyOf(item) !== repoKeyOf(repo)));
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [rpc],
  );

  const presetKey =
    effectivePreset != null
      ? `${effectivePreset.provider}|${effectivePreset.repository}|${effectivePreset.number ?? ""}`
      : "";

  useEffect(() => {
    let active = true;
    if (effectivePreset != null && effectivePreset.repository.length > 0) {
      const next: RepoSelection = {
        provider: effectivePreset.provider,
        host: null,
        repository: effectivePreset.repository,
      };
      setSelection(next);
      saveTarget(storeKey, next);
      if (effectivePreset.number != null) {
        setDetail(null);
        setWantDiff(false);
        setSelected(effectivePreset.number);
      }
      void loadRepositories();
      return () => {
        active = false;
      };
    }
    void loadRepositories().then(({ current }) => {
      if (!active) return;
      if (current != null && threadId != null) {
        setSelection(current);
        saveTarget(storeKey, current);
      }
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetKey, threadId]);

  useEffect(() => {
    if (selected != null) void loadDetail(selected, wantDiff);
  }, [selected, wantDiff, loadDetail]);

  const openItem = (number: number) => {
    setDetail(null);
    setWantDiff(false);
    setSelected(number);
  };

  const closeItem = () => {
    detailRequestId.current += 1;
    setSelected(null);
    setDetail(null);
    setWantDiff(false);
    setLoadingDetail(false);
    setLoadingDiff(false);
  };

  /** One mutation at a time; every action refreshes the open views and repo history. */
  const act = async (work: (rpc: Client) => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      const message = await work(rpc);
      toast.success(message);
      if (selected != null) await loadDetail(selected, wantDiff);
      await loadList();
      void loadRepositories();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const filteredRows = useMemo(() => {
    if (rows == null) return null;
    const q = filterText.trim().replace(/^[#!]+/, "").toLowerCase();
    if (q.length === 0) return rows;
    return rows.filter((row) => {
      const haystack = [
        String(row.number),
        row.title,
        row.headBranch,
        row.baseBranch,
        row.author ?? "",
        ...row.labels.map((l) => l.name),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [rows, filterText]);

  const activeToolAuth = useMemo(() => {
    if (auths == null) return null;
    const tool = selection.provider === "gitlab" ? "glab" : "gh";
    return auths.find((entry) => entry.tool === tool) ?? null;
  }, [auths, selection.provider]);

  const isCurrentCheckout =
    detectedRepo != null &&
    selection.repository.length > 0 &&
    repoKeyOf(detectedRepo) === repoKeyOf(selection);

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3.5 text-sm text-foreground">
      {/* Repository picker & toolbar header */}
      <header className="flex flex-col gap-2">
        <div className="flex items-center gap-1.5">
          <RepoPicker
            selection={selection}
            detectedRepo={detectedRepo}
            repositories={knownRepos}
            loading={loadingRepos}
            onSelect={(next) => {
              chooseRepo(next);
              // Refresh history list after the load records the new selection.
              setTimeout(() => void loadRepositories(), 600);
            }}
            onForget={(repo) => void forgetRepo(repo)}
            onOpen={() => void loadRepositories()}
          />
          <button
            type="button"
            className={`${BTN_SECONDARY} shrink-0 px-2`}
            title="Refresh"
            aria-label="Refresh"
            disabled={loadingList || loadingDetail || selection.repository.length === 0}
            onClick={() => {
              if (selected != null) void loadDetail(selected, wantDiff);
              void loadList();
              void loadRepositories();
            }}
          >
            <Icon
              name="RefreshCw"
              className={`size-3.5 ${loadingList || loadingDetail ? "animate-spin" : ""}`}
              aria-hidden
            />
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-1.5">
            {threadId != null && (
              <>
                {isCurrentCheckout && (
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
                    <span>Current checkout</span>
                  </span>
                )}
                {detectedRepo != null && !isCurrentCheckout && (
                  <button
                    type="button"
                    className="text-muted-foreground underline decoration-border underline-offset-2 transition-colors hover:text-foreground"
                    onClick={() => chooseRepo(detectedRepo)}
                  >
                    Back to {detectedRepo.repository.split("/").pop()}
                  </button>
                )}
                {detectedRepo == null && (
                  <button
                    type="button"
                    className="text-muted-foreground underline decoration-border underline-offset-2 transition-colors hover:text-foreground disabled:opacity-50"
                    disabled={detecting}
                    onClick={() => void detectFromThread()}
                  >
                    {detecting ? "Detecting…" : "Detect repo"}
                  </button>
                )}
              </>
            )}
          </div>
          {activeToolAuth != null && (
            <span
              className="inline-flex items-center gap-1 font-mono text-[10px]"
              title={
                activeToolAuth.installed
                  ? activeToolAuth.hosts.length > 0
                    ? activeToolAuth.hosts.map((h) => `${h.host}${h.account ? ` (${h.account})` : ""}`).join(", ")
                    : `${activeToolAuth.tool} installed (not logged in)`
                  : `${activeToolAuth.tool} CLI not found on host`
              }
            >
              <span
                className={`size-1.5 rounded-full ${
                  activeToolAuth.installed && activeToolAuth.hosts.length > 0
                    ? "bg-emerald-500"
                    : activeToolAuth.installed
                      ? "bg-amber-500"
                      : "bg-destructive"
                }`}
                aria-hidden
              />
              <span>
                {activeToolAuth.tool}{" "}
                {activeToolAuth.installed
                  ? activeToolAuth.hosts.length > 0
                    ? "ready"
                    : "unauthenticated"
                  : "missing"}
              </span>
            </span>
          )}
        </div>

        {/* Filter bar only when viewing the list */}
        {selected == null && selection.repository.trim().length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="tablist"
              aria-label="Filter by state"
              className="inline-flex rounded-lg bg-muted p-0.5"
            >
              {(["open", "merged", "closed", "all"] as const).map((option) => {
                const active = state === option;
                return (
                  <button
                    key={option}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      active
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                    onClick={() => setState(option)}
                  >
                    {option}
                  </button>
                );
              })}
            </div>

            {rows != null && rows.length > 3 && (
              <div className="relative min-w-36 flex-1">
                <Icon
                  name="Search"
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <input
                  aria-label="Filter list"
                  placeholder="Filter by #number, title, branch…"
                  className={`${INPUT_BASE} w-full py-1 pl-7`}
                  value={filterText}
                  onChange={(event) => setFilterText(event.target.value)}
                />
              </div>
            )}
          </div>
        )}
      </header>

      {error != null && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <Icon name="AlertCircle" className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      {selection.repository.trim().length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-muted/20 px-4 py-8 text-center">
          <Icon name="GitMerge" className="size-6 text-muted-foreground" aria-hidden />
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium text-foreground">Choose a repository to browse</p>
            <p className="max-w-xs text-xs text-muted-foreground">
              Pick from the dropdown above, or type <code className="rounded bg-muted px-1 py-0.5 font-mono">#</code> in
              chat to reference PRs/MRs inline.
            </p>
          </div>
          {knownRepos.length > 0 && (
            <div className="flex flex-wrap justify-center gap-1.5 pt-1">
              {knownRepos.slice(0, 6).map((repo) => (
                <button
                  key={repoKeyOf(repo)}
                  type="button"
                  className={`${BTN_SECONDARY} px-2.5 py-1 font-mono text-[11px]`}
                  onClick={() =>
                    chooseRepo({
                      provider: repo.provider,
                      host: repo.host,
                      repository: repo.repository,
                    })
                  }
                >
                  <span>{repo.repository}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : selected != null ? (
        detail == null && loadingDetail ? (
          <DetailSkeleton number={selected} provider={selection.provider} onBack={closeItem} />
        ) : detail != null ? (
          <DetailView
            detail={detail}
            busy={busy}
            loadingDiff={loadingDiff}
            onRequestDiff={() => setWantDiff(true)}
            onBack={closeItem}
            act={act}
          />
        ) : (
          <div className="flex flex-col items-start gap-2">
            <button type="button" className={BTN_SECONDARY} onClick={closeItem}>
              <Icon name="ArrowLeft" className="size-3.5" aria-hidden />
              <span>Back to list</span>
            </button>
          </div>
        )
      ) : loadingList && rows == null ? (
        <ListSkeleton />
      ) : filteredRows == null || filteredRows.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-muted/20 px-4 py-8 text-center">
          <Icon name="GitPullRequest" fallback="GitMerge" className="size-6 text-muted-foreground" aria-hidden />
          <p className="text-xs font-medium text-foreground">
            {filterText.trim().length > 0
              ? "No matching change requests"
              : `No ${state === "all" ? "" : `${state} `}${selection.provider === "gitlab" ? "merge requests" : "pull requests"}`}
          </p>
          <div className="flex items-center gap-2">
            {filterText.trim().length > 0 ? (
              <button type="button" className={BTN_SECONDARY} onClick={() => setFilterText("")}>
                Clear filter
              </button>
            ) : (
              state !== "all" && (
                <button type="button" className={BTN_SECONDARY} onClick={() => setState("all")}>
                  Show all states
                </button>
              )
            )}
          </div>
        </div>
      ) : (
        <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {filteredRows.map((row) => (
            <li key={row.number}>
              <button
                type="button"
                className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:outline-none"
                onClick={() => openItem(row.number)}
              >
                <div className="mt-0.5">
                  <StateIcon state={row.state} isDraft={row.isDraft} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <span className="mr-1.5 font-mono text-xs text-muted-foreground">{shortRef(row)}</span>
                      <span className="text-xs font-medium text-foreground">{row.title}</span>
                    </div>
                    <DiffStatCounts additions={row.additions} deletions={row.deletions} className="shrink-0" />
                  </div>

                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    {row.isDraft && <StatusBadge tone="muted">Draft</StatusBadge>}
                    <CiBadge state={row.checksState} />
                    {row.reviewDecision === "approved" && (
                      <StatusBadge tone="ok" icon="Check">Approved</StatusBadge>
                    )}
                    {row.reviewDecision === "changes-requested" && (
                      <StatusBadge tone="bad">Changes requested</StatusBadge>
                    )}
                    {row.reviewDecision === "review-required" && (
                      <StatusBadge tone="warn">Review required</StatusBadge>
                    )}
                    {row.mergeability === "conflicting" && (
                      <StatusBadge tone="bad" icon="AlertCircle">Conflicts</StatusBadge>
                    )}
                    {row.autoMerge === true && (
                      <StatusBadge tone="ok">Auto-merge</StatusBadge>
                    )}
                    {row.labels.map((label) => (
                      <LabelChip key={label.name} label={label} />
                    ))}
                  </div>

                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                    <span className="max-w-52 truncate rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px]">
                      {row.headBranch} → {row.baseBranch}
                    </span>
                    {row.author != null && <span>@{row.author}</span>}
                    {row.updatedAt.length > 0 && (
                      <span title={row.updatedAt}>{formatRelativeTime(row.updatedAt)}</span>
                    )}
                  </div>
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface PickerOption {
  readonly key: string;
  readonly group: "current" | "contributed" | "recent" | "project" | "custom";
  readonly selection: RepoSelection;
  readonly label: string;
  readonly meta: string | null;
  readonly repo?: UiRememberedRepo;
}

function parseCustomRepoInput(raw: string, fallbackProvider: ProviderKind): RepoSelection | null {
  const trimmed = raw.trim().replace(/\.git$/, "");
  if (trimmed.length === 0) return null;
  const httpsMatch = /^https?:\/\/(?:[^@/\s]+@)?([^/]+)\/(.+)$/.exec(trimmed);
  if (httpsMatch !== null) {
    const host = (httpsMatch[1] ?? "").toLowerCase();
    const path = (httpsMatch[2] ?? "").replace(/^\/+/, "").replace(/\/(?:pull|pulls|merge_requests).*$/, "");
    const provider: ProviderKind = host.includes("gitlab") ? "gitlab" : host.includes("github") ? "github" : fallbackProvider;
    return { provider, host: normalizeSelectionHost(provider, host), repository: path };
  }
  const sshMatch = /^[^@/\s]+@([^:/]+):(.+)$/.exec(trimmed);
  if (sshMatch !== null) {
    const host = (sshMatch[1] ?? "").toLowerCase();
    const path = (sshMatch[2] ?? "").replace(/^\/+/, "");
    const provider: ProviderKind = host.includes("gitlab") ? "gitlab" : host.includes("github") ? "github" : fallbackProvider;
    return { provider, host: normalizeSelectionHost(provider, host), repository: path };
  }
  return { provider: fallbackProvider, host: null, repository: trimmed };
}

function providerShortLabel(provider: ProviderKind, host: string | null): string {
  if (host != null && host.length > 0) return host;
  return provider === "gitlab" ? "GL" : "GH";
}

function RepoPicker(props: {
  selection: RepoSelection;
  detectedRepo: RepoSelection | null;
  repositories: readonly UiRememberedRepo[];
  loading: boolean;
  onSelect: (next: RepoSelection) => void;
  onForget: (repo: UiRememberedRepo) => void;
  onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current != null && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const options = useMemo<PickerOption[]>(() => {
    const q = query.trim().toLowerCase();
    const seen = new Set<string>();
    const list: PickerOption[] = [];

    const matchesQuery = (repo: string, projectName: string | null, provider: ProviderKind, host: string | null): boolean => {
      if (q.length === 0) return true;
      const haystack = `${repo} ${projectName ?? ""} ${provider} ${host ?? ""}`.toLowerCase();
      return q.split(/\s+/).every((token) => haystack.includes(token));
    };

    if (props.detectedRepo != null) {
      const key = repoKeyOf(props.detectedRepo);
      const matchingKnown = props.repositories.find((entry) => repoKeyOf(entry) === key);
      if (matchesQuery(props.detectedRepo.repository, matchingKnown?.projectName ?? null, props.detectedRepo.provider, props.detectedRepo.host)) {
        seen.add(key);
        list.push({
          key: `current:${key}`,
          group: "current",
          selection: props.detectedRepo,
          label: props.detectedRepo.repository,
          meta: "this thread",
          repo: matchingKnown,
        });
      }
    }

    for (const repo of props.repositories) {
      const key = repoKeyOf(repo);
      if (seen.has(key)) continue;
      if (!matchesQuery(repo.repository, repo.projectName, repo.provider, repo.host)) continue;
      seen.add(key);
      const timeLabel =
        repo.source === "contributed" && repo.contributedAt != null
          ? formatRelativeTime(new Date(repo.contributedAt).toISOString())
          : repo.source === "recent" && repo.lastUsedAt > 0
            ? formatRelativeTime(new Date(repo.lastUsedAt).toISOString())
            : null;
      const meta =
        repo.source === "project"
          ? repo.projectName && repo.projectName.toLowerCase() !== repo.repository.split("/").pop()?.toLowerCase()
            ? repo.projectName
            : "project"
          : timeLabel;
      list.push({
        key: `${repo.source}:${key}`,
        group: repo.source,
        selection: {
          provider: repo.provider,
          host: normalizeSelectionHost(repo.provider, repo.host),
          repository: repo.repository,
        },
        label: repo.repository,
        meta,
        repo,
      });
    }

    const trimmed = query.trim();
    if (trimmed.length > 0) {
      const looksGitlab = trimmed.toLowerCase().includes("gitlab");
      const firstProvider: ProviderKind = looksGitlab ? "gitlab" : "github";
      const secondProvider: ProviderKind = looksGitlab ? "github" : "gitlab";
      for (const provider of [firstProvider, secondProvider] as const) {
        const parsed = parseCustomRepoInput(trimmed, provider);
        if (parsed == null || parsed.repository.length === 0) continue;
        const key = repoKeyOf(parsed);
        if (seen.has(key)) continue;
        // If user pasted a URL that explicitly named a provider, only offer that one.
        if ((trimmed.startsWith("http") || trimmed.includes("@")) && parsed.provider !== provider) continue;
        seen.add(key);
        list.push({
          key: `custom:${key}`,
          group: "custom",
          selection: parsed,
          label: parsed.repository,
          meta: `Open on ${parsed.provider === "gitlab" ? "GitLab" : "GitHub"}`,
        });
      }
    }

    return list;
  }, [props.detectedRepo, props.repositories, query]);

  const clampedIndex = options.length > 0 ? Math.min(activeIndex, options.length - 1) : 0;

  const grouped = useMemo(() => {
    const order: { id: PickerOption["group"]; heading: string }[] = [
      { id: "current", heading: "Current checkout" },
      { id: "contributed", heading: "Contributed" },
      { id: "recent", heading: "Recent" },
      { id: "project", heading: "BB Projects" },
      { id: "custom", heading: "Load repository" },
    ];
    return order
      .map((section) => ({
        ...section,
        items: options
          .map((option, flatIndex) => ({ option, flatIndex }))
          .filter((entry) => entry.option.group === section.id),
      }))
      .filter((section) => section.items.length > 0);
  }, [options]);

  const activeKey = props.selection.repository.length > 0 ? repoKeyOf(props.selection) : null;
  const isCurrent =
    props.detectedRepo != null && activeKey != null && repoKeyOf(props.detectedRepo) === activeKey;

  const commit = (next: RepoSelection) => {
    setOpen(false);
    props.onSelect(next);
  };

  return (
    <div ref={containerRef} className="relative min-w-0 flex-1">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Select repository"
        className={`${INPUT_BASE} flex w-full items-center justify-between gap-2 text-left transition-colors hover:bg-accent/40`}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) props.onOpen();
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {props.selection.repository.length > 0 ? (
            <>
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                {providerShortLabel(props.selection.provider, props.selection.host)}
              </span>
              {isCurrent && <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />}
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                {props.selection.repository}
              </span>
            </>
          ) : (
            <span className="truncate text-xs text-muted-foreground">
              {props.loading ? "Loading repositories…" : "Select repository…"}
            </span>
          )}
        </div>
        <Icon
          name="ChevronDown"
          fallback="ChevronRight"
          className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden
        />
      </button>

      {open && (
        <div
          role="listbox"
          className="absolute right-0 left-0 top-full z-50 mt-1 overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg"
        >
          <div className="relative border-b border-border p-1.5">
            <Icon
              name="Search"
              className="pointer-events-none absolute top-1/2 left-3.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <input
              ref={inputRef}
              aria-label="Search repositories or enter owner/name"
              placeholder="Search repos or type owner/name…"
              className="w-full rounded-md bg-transparent py-1 pr-2 pl-7 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setActiveIndex((prev) => (options.length > 0 ? (prev + 1) % options.length : 0));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setActiveIndex((prev) => (options.length > 0 ? (prev - 1 + options.length) % options.length : 0));
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  const picked = options[clampedIndex];
                  if (picked != null) commit(picked.selection);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setOpen(false);
                }
              }}
            />
          </div>

          <div className="max-h-72 overflow-y-auto py-1">
            {grouped.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                Type <code className="rounded bg-muted px-1 font-mono">owner/name</code> (GitHub) or{" "}
                <code className="rounded bg-muted px-1 font-mono">group/project</code> (GitLab) and press Enter.
              </p>
            ) : (
              grouped.map((section) => (
                <div key={section.id} className="py-0.5">
                  <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {section.heading}
                  </div>
                  {section.items.map(({ option, flatIndex }) => {
                    const isHighlighted = flatIndex === clampedIndex;
                    const isSelected = activeKey != null && repoKeyOf(option.selection) === activeKey;
                    const canForget =
                      option.repo != null && (option.group === "contributed" || option.group === "recent");
                    return (
                      <div
                        key={option.key}
                        role="option"
                        aria-selected={isSelected}
                        className={`group flex items-center gap-2 px-2.5 py-1.5 text-xs transition-colors ${
                          isHighlighted ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"
                        }`}
                        onMouseEnter={() => setActiveIndex(flatIndex)}
                      >
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 items-center gap-2 text-left focus:outline-none"
                          onClick={() => commit(option.selection)}
                        >
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {providerShortLabel(option.selection.provider, option.selection.host)}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono">{option.label}</span>
                          {option.meta != null && (
                            <span className="shrink-0 text-[10px] text-muted-foreground">{option.meta}</span>
                          )}
                          {isSelected && (
                            <Icon name="Check" className="size-3.5 shrink-0 text-primary" aria-hidden />
                          )}
                        </button>
                        {canForget && option.repo != null && (
                          <button
                            type="button"
                            title={`Forget ${option.label}`}
                            aria-label={`Forget ${option.label}`}
                            className="shrink-0 rounded p-0.5 text-muted-foreground opacity-60 transition-opacity hover:bg-destructive/15 hover:text-destructive group-hover:opacity-100"
                            onClick={(event) => {
                              event.stopPropagation();
                              props.onForget(option.repo!);
                            }}
                          >
                            <Icon name="X" className="size-3" aria-hidden />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ListSkeleton() {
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

function DetailSkeleton(props: { number: number; provider: ProviderKind; onBack: () => void }) {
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

// ---------------------------------------------------------------------------
// Detail view: T3-style — header with change stats, then Summary / Files /
// Checks tabs. Files auto-loads the unified diff and pairs a per-file list
// with BB's native diff viewer (unified or split) stepped with Prev / Next.
// ---------------------------------------------------------------------------

type DetailTab = "summary" | "files" | "checks";

function DetailView(props: {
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
  const stateLabel = detail.state === "open" && detail.isDraft ? "Draft" : detail.state.charAt(0).toUpperCase() + detail.state.slice(1);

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
          <span>Comments {detail.commentsTruncated ? "(latest 20)" : detail.comments.length > 0 ? `(${detail.comments.length})` : ""}</span>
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

// ---------------------------------------------------------------------------
// Files: the unified diff split per file, with per-file counts, a T3-style
// change list, and one file's native bb diff at a time.
// ---------------------------------------------------------------------------

interface DiffFile {
  path: string;
  oldPath: string | null;
  patch: string;
  additions: number;
  deletions: number;
  change: "added" | "deleted" | "renamed" | "modified";
  binary: boolean;
}

/** Split a unified diff into per-file entries with +/- counts. */
export function splitUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  for (const line of diff.split("\n")) {
    const startsFile =
      line.startsWith("diff --git ") ||
      (line.startsWith("--- ") && (current === null || current.patch.includes("@@")));
    if (startsFile) {
      if (current != null) files.push(current);
      current = {
        path: "",
        oldPath: null,
        patch: `${line}\n`,
        additions: 0,
        deletions: 0,
        change: "modified",
        binary: false,
      };
      continue;
    }
    if (current === null) continue;
    if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) {
      current.binary = true;
      current.patch += `${line}\n`;
      continue;
    }
    if (line.startsWith("new file mode")) current.change = "added";
    else if (line.startsWith("deleted file mode")) current.change = "deleted";
    else if (line.startsWith("rename from ")) current.oldPath = line.slice("rename from ".length).trim();
    else if (line.startsWith("rename to ")) current.path = line.slice("rename to ".length).trim();
    else if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
      if (p !== "/dev/null") current.oldPath = p.replace(/^a\//, "");
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p === "/dev/null") {
        current.path = current.oldPath ?? "";
        current.change = "deleted";
      } else {
        current.path = p.replace(/^b\//, "");
        if (current.oldPath == null) current.oldPath = current.path;
      }
    } else if (line.startsWith("+")) {
      current.additions += 1;
      current.patch += `${line}\n`;
      continue;
    } else if (line.startsWith("-")) {
      current.deletions += 1;
      current.patch += `${line}\n`;
      continue;
    }
    current.patch += `${line}\n`;
  }
  if (current != null) files.push(current);
  return files.filter((file) => file.path.length > 0 || (file.oldPath ?? "").length > 0);
}

/** T3's list style: the file name first, the folder dimmed after it. */
function splitPath(path: string): { base: string; dir: string } {
  const cut = path.lastIndexOf("/");
  if (cut < 0) return { base: path, dir: "" };
  return { base: path.slice(cut + 1), dir: path.slice(0, cut + 1) };
}

function changeMark(change: DiffFile["change"]): { letter: string; className: string } {
  switch (change) {
    case "added":
      return {
        letter: "A",
        className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
      };
    case "deleted":
      return {
        letter: "D",
        className: "border-destructive/30 bg-destructive/10 text-destructive",
      };
    case "renamed":
      return {
        letter: "R",
        className: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
      };
    default:
      return {
        letter: "M",
        className: "border-border bg-muted text-muted-foreground",
      };
  }
}

function FilesTab(props: { detail: UiDetail; loadingDiff: boolean; onRequestDiff: () => void }) {
  const { detail } = props;
  const files = useMemo(
    () => (detail.diff != null && detail.diff.length > 0 ? splitUnifiedDiff(detail.diff) : []),
    [detail.diff],
  );
  /** -1 shows the change list; any other value shows that one file's diff. */
  const [index, setIndex] = useState(-1);
  const [diffView, setDiffView] = useState<DiffViewMode>("unified");

  useEffect(() => {
    setIndex(-1);
  }, [detail.number, detail.repository]);

  if (detail.diff == null) {
    if (props.loadingDiff) {
      return (
        <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex items-center justify-between gap-2 py-1">
              <div className="h-3.5 w-2/3 animate-pulse rounded bg-muted" />
              <div className="h-3 w-12 animate-pulse rounded bg-muted" />
            </div>
          ))}
        </div>
      );
    }
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-muted/20 p-6 text-center">
        <Icon name="FileDiff" className="size-5 text-muted-foreground" aria-hidden />
        <p className="text-xs text-muted-foreground">Diff not loaded yet.</p>
        <button type="button" className={BTN_SECONDARY} onClick={props.onRequestDiff}>
          Load diff
        </button>
      </div>
    );
  }

  if (files.length === 0) {
    return (
      <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/20 p-6 text-center">
        <Icon name="FileDiff" className="size-5 text-muted-foreground" aria-hidden />
        <p className="text-xs text-muted-foreground">No file changes reported.</p>
      </div>
    );
  }

  if (index < 0) {
    return (
      <ul className="flex max-h-[55vh] flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card text-xs">
        {files.map((file, i) => {
          const { base, dir } = splitPath(file.path);
          const mark = changeMark(file.change);
          return (
            <li key={`${file.path}:${i}`}>
              <button
                type="button"
                className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:outline-none"
                onClick={() => setIndex(i)}
              >
                <span
                  className={`inline-flex size-4 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-semibold ${mark.className}`}
                >
                  {mark.letter}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-medium text-foreground">{base}</span>
                  {dir.length > 0 && <span className="ml-1.5 text-muted-foreground">{dir}</span>}
                </span>
                <DiffStatCounts additions={file.additions} deletions={file.deletions} className="shrink-0" />
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  const safeIndex = Math.min(index, files.length - 1);
  const file = files[safeIndex];
  if (file == null) return null;

  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={`${BTN_SECONDARY} px-2 py-1 text-[11px]`}
          onClick={() => setIndex(-1)}
          title="Back to the file list"
        >
          <Icon name="ArrowLeft" className="size-3" aria-hidden />
          <span>Files</span>
        </button>
        <div className="inline-flex items-center rounded-md border border-border bg-background">
          <button
            type="button"
            className="inline-flex items-center px-1.5 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
            disabled={safeIndex === 0}
            aria-label="Previous file"
            onClick={() => setIndex(safeIndex - 1)}
          >
            <Icon name="ChevronLeft" className="size-3.5" aria-hidden />
          </button>
          <span className="border-x border-border px-2 font-mono text-[11px] tabular-nums text-muted-foreground">
            {safeIndex + 1}/{files.length}
          </span>
          <button
            type="button"
            className="inline-flex items-center px-1.5 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
            disabled={safeIndex >= files.length - 1}
            aria-label="Next file"
            onClick={() => setIndex(safeIndex + 1)}
          >
            <Icon name="ChevronRight" className="size-3.5" aria-hidden />
          </button>
        </div>

        <div className="ml-auto inline-flex rounded-md bg-muted p-0.5 text-[11px]">
          {(["unified", "split"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`rounded px-2 py-0.5 font-medium capitalize transition-colors ${
                diffView === mode
                  ? "bg-background text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => setDiffView(mode)}
            >
              {mode}
            </button>
          ))}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 rounded-t-lg border border-b-0 border-border bg-muted/40 px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">{file.path}</span>
        <DiffStatCounts additions={file.additions} deletions={file.deletions} className="shrink-0" />
      </div>
      <div className="-mt-2 max-h-[65vh] overflow-y-auto rounded-b-lg border border-border bg-card">
        {file.binary ? (
          <p className="p-3 text-xs text-muted-foreground">Binary file not shown.</p>
        ) : (
          <Diff patch={file.patch} path={file.path} view={diffView} />
        )}
      </div>
    </div>
  );
}
