// Chat-surface integrations: the thread context-row chip that follows agent
// announcements, the app-wide fallback overlay, and the mr_view/mr_create
// timeline card.
import { useCallback, useState } from "react";
import {
  UrlLink,
  useBbNavigate,
  useRealtime,
  experimental_useAppPanel as useAppPanel,
  experimental_Icon as Icon,
  type ExperimentalThreadContextSegmentProps,
  type JsonValue,
  type PluginTimelineRendererProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import {
  BTN_GHOST,
  BTN_SECONDARY,
  CiBadge,
  DiffStatCounts,
  PANEL_ID,
  StateIcon,
  StatusBadge,
  crRef,
  shortRef,
  type BadgeTone,
  type ProviderKind,
} from "./shared.js";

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
export function AgentPrSegment(props: ExperimentalThreadContextSegmentProps) {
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

/** The agent's mr_view / mr_create tool rows become a change-request card. */
const MR_TOOLS = new Set(["mr_view", "mr_create"]);

export function MrToolCard(props: PluginTimelineRendererProps) {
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
export function FollowAgent() {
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
