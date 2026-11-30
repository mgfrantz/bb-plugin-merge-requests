// The Merge Requests side panel: pick a repository, browse open/closed/merged
// change requests, and act on one — comment, review, merge (with auto-merge),
// label, close/reopen. All work happens through the plugin's server entry;
// the panel holds no credentials.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  useRpc,
  useRealtime,
  useBbNavigate,
  Markdown,
  experimental_useAppPanel as useAppPanel,
  experimental_Diff as Diff,
  experimental_THREAD_CONTEXT_SEGMENT_GROUPS as SEGMENT_GROUPS,
  type JsonValue,
  type PluginNavPanelProps,
  type PluginTimelineRendererProps,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { UiAuth, UiContract, UiDetail, UiSummary, UiTarget } from "./ui-contract.js";

type Client = ReturnType<typeof useRpc<UiContract>>;

const PANEL_ID = "merge-requests";
const STORE_KEY = "bb-plugin-merge-requests:target";

function loadTarget(key: string): { provider: "github" | "gitlab"; repository: string } {
  try {
    const raw = localStorage.getItem(key);
    if (raw != null) {
      const parsed = JSON.parse(raw) as { provider?: string; repository?: string };
      if (parsed.repository != null && parsed.repository.length > 0) {
        return {
          provider: parsed.provider === "gitlab" ? "gitlab" : "github",
          repository: parsed.repository,
        };
      }
    }
  } catch {
    // Corrupt or missing local state: fall through to defaults.
  }
  return { provider: "github", repository: "" };
}

function targetOf(selection: { provider: "github" | "gitlab"; repository: string }): UiTarget {
  // RPC inputs must be JSON values: keys with `undefined` are refused at the
  // wire boundary, so the absent side is omitted, never set to undefined.
  const repository = selection.repository.trim();
  if (repository.length === 0) return {};
  return selection.provider === "github" ? { github: repository } : { gitlab: repository };
}

function crArgs(cr: { provider: "github" | "gitlab"; repository: string }): UiTarget {
  return cr.provider === "github" ? { github: cr.repository } : { gitlab: cr.repository };
}

function ref(summary: { repository: string; provider: string; number: number }): string {
  return `${summary.repository}${summary.provider === "gitlab" ? "!" : "#"}${summary.number}`;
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

function badge(text: string, tone: "ok" | "warn" | "bad" | "muted"): string {
  const tones = {
    ok: "border-emerald-500/40 text-emerald-600 dark:text-emerald-400",
    warn: "border-amber-500/40 text-amber-600 dark:text-amber-400",
    bad: "border-red-500/40 text-red-600 dark:text-red-400",
    muted: "border-neutral-500/30 text-neutral-500",
  } as const;
  return `inline-block rounded border px-1.5 py-0.5 text-[10px] leading-none ${tones[tone]}`;
}

function ciBadge(state: UiSummary["checksState"]): string | null {
  if (state == null || state === "none") return null;
  const text = { passing: "ci ✓", pending: "ci …", failing: "ci ✗", none: "" }[state];
  return badge(text, state === "passing" ? "ok" : state === "failing" ? "bad" : "warn");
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
  provider: "github" | "gitlab";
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
  const open = (announce: Announce) => {
    const ref = `${announce.repository}${announce.provider === "gitlab" ? "!" : "#"}${announce.number}`;
    panel.openTab({
      tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" },
      params: { provider: announce.provider, repository: announce.repository, number: announce.number } as unknown as JsonValue,
      title: ref,
    });
  };
  useRealtime("merge-requests-open", (payload) => {
    const announce = readAnnounce(payload);
    if (announce == null) return;
    if (announce.threadId != null && announce.threadId !== props.threadId) return;
    setLast(announce);
    lastHandledAnnounce = announce.key;
    open(announce);
  });
  const label = last != null ? `${last.repository}${last.provider === "gitlab" ? "!" : "#"}${last.number}` : "MR";
  return (
    <button
      type="button"
      className="max-w-40 truncate rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] text-neutral-600 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700"
      title={last != null ? `Open ${label} in the Merge Requests panel` : "Open the Merge Requests panel"}
      onClick={() => {
        if (last != null) open(last);
        else panel.openTab({ tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" }, title: "Merge Requests" });
      }}
    >
      {label}
    </button>
  );
}

interface CrPreset {
  provider: "github" | "gitlab";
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
  provider: "github" | "gitlab";
  repository: string;
  number: number;
  title: string;
  url: string;
  state: string;
  checksState: string | null;
  reviewDecision: string;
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
    checksState: typeof candidate.checksState === "string" ? candidate.checksState : null,
    reviewDecision: typeof candidate.reviewDecision === "string" ? candidate.reviewDecision : "none",
  };
}

function CrCard({ card }: { card: CrCardData }) {
  const panel = useAppPanel();
  const ref = `${card.repository}${card.provider === "gitlab" ? "!" : "#"}${card.number}`;
  const open = () => {
    panel.openTab({
      tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" },
      params: { provider: card.provider, repository: card.repository, number: card.number } as unknown as JsonValue,
      title: ref,
    });
  };
  return (
    <div className="flex items-center justify-between gap-2 rounded border border-neutral-300 bg-neutral-50 px-2 py-1.5 dark:border-neutral-700 dark:bg-neutral-900">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-[10px] text-neutral-500">{ref}</span>
          <span className="truncate text-xs font-medium">{card.title}</span>
        </div>
        <div className="text-[10px] text-neutral-400">
          {card.state}
          {card.checksState != null && card.checksState !== "none" ? ` · ci ${card.checksState}` : ""}
          {card.reviewDecision !== "none" ? ` · ${card.reviewDecision.replace("-", " ")}` : ""}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {card.url.length > 0 && (
          <a className="text-[10px] text-neutral-400 underline" href={card.url} target="_blank" rel="noreferrer">
            host
          </a>
        )}
        <button
          type="button"
          className="rounded bg-neutral-800 px-2 py-1 text-[10px] text-white dark:bg-neutral-200 dark:text-black"
          onClick={open}
        >
          Open in panel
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
      const ref = `${announce.repository}${announce.provider === "gitlab" ? "!" : "#"}${announce.number}`;
      const opened = panel.openTab({
        tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" },
        params: { provider: announce.provider, repository: announce.repository, number: announce.number } as unknown as JsonValue,
        title: ref,
      });
      if (opened) {
        lastHandledAnnounce = key;
        toast(`Opened ${ref} in the panel`);
        return;
      }
      // Declined (no side panel here): the full panel page always exists.
      navigate.toPluginPanel("mr", {
        subPath: `open/${announce.provider}/${announce.repository}/${announce.number}`,
      });
      lastHandledAnnounce = key;
      toast(`Opened ${ref} in the Merge Requests page`);
    }, 400);
  });
  return null;
}

/** The thread tab hands the panel the thread, so it can auto-detect the repo. */
function PanelTab(props: { threadId: string; params: unknown }) {
  const preset = readPreset(props.params);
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
  // The follow-the-agent fallback encodes the change request in the route.
  const routePreset = readRoutePreset(subPath);
  const effectivePreset = preset ?? routePreset;
  const rpc = useRpc<UiContract>();
  /** Thread tabs remember per thread; the sidebar page keeps one shared choice. */
  const storeKey = threadId != null && threadId.length > 0 ? `${STORE_KEY}:${threadId}` : STORE_KEY;
  const [selection, setSelection] = useState(() => loadTarget(storeKey));
  const [repositoryDraft, setRepositoryDraft] = useState(selection.repository);
  const [detected, setDetected] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [state, setState] = useState<"open" | "closed" | "merged" | "all">("open");
  const [rows, setRows] = useState<UiSummary[] | null>(null);
  const [auths, setAuths] = useState<UiAuth[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<UiDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wantDiff, setWantDiff] = useState(false);
  /** One automatic diff fetch per change request; further ones are manual. */
  const autoDiffKey = useRef<string | null>(null);

  const loadList = useCallback(async () => {
    if (selection.repository.trim().length === 0) {
      setRows(null);
      return;
    }
    setError(null);
    try {
      const result = await retryTransient(() =>
        rpc.call("list", {
          ...targetOf(selection),
          state,
          limit: 30,
        }),
      );
      setRows(result.rows);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [rpc, selection, state]);

  const loadStatus = useCallback(async () => {
    try {
      setAuths((await rpc.call("status", null)).auths);
    } catch {
      setAuths(null);
    }
  }, [rpc]);

  const loadDetail = useCallback(
    async (number: number, withDiff: boolean) => {
      setError(null);
      try {
        const result = await retryTransient(() =>
          rpc.call("view", {
            ...targetOf(selection),
            number,
            withDiff,
            comments: 20,
          }),
        );
        setDetail(result.detail);
      } catch (cause) {
        setDetail(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [rpc, selection],
  );

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  /** A thread tab prefills from the thread's own checkout every time it opens. */
  const detectFromThread = useCallback(async () => {
    if (threadId == null || threadId.length === 0) return;
    setDetecting(true);
    try {
      const { target } = await rpc.call("detect", { threadId });
      if (target != null && target.repository.length > 0) {
        setRepositoryDraft(target.repository);
        setSelection({ provider: target.provider, repository: target.repository });
        localStorage.setItem(
          storeKey,
          JSON.stringify({ provider: target.provider, repository: target.repository }),
        );
        setDetected(true);
      }
    } catch {
      // No checkout to read; the picker stays manual.
    } finally {
      setDetecting(false);
    }
  }, [rpc, threadId, storeKey]);

  useEffect(() => {
    // A preset (an agent announcing a change request, via tab params or the
    // panel route) wins: focus it.
    if (effectivePreset != null && effectivePreset.repository.length > 0) {
      setRepositoryDraft(effectivePreset.repository);
      setSelection({ provider: effectivePreset.provider, repository: effectivePreset.repository });
      localStorage.setItem(
        storeKey,
        JSON.stringify({ provider: effectivePreset.provider, repository: effectivePreset.repository }),
      );
      if (effectivePreset.number != null) setSelected(effectivePreset.number);
      return;
    }
    // Otherwise a thread tab detects from the thread's own checkout.
    if (threadId != null) void detectFromThread();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectivePreset, threadId]);

  useEffect(() => {
    if (selected != null) void loadDetail(selected, wantDiff);
  }, [selected, wantDiff, loadDetail]);

  const applyTarget = () => {
    const repository = repositoryDraft.trim().replace(/\.git$/, "");
    const next = { provider: selection.provider, repository };
    localStorage.setItem(storeKey, JSON.stringify(next));
    setSelection(next);
    setSelected(null);
    setDetail(null);
    setDetected(false);
  };

  /** One mutation at a time; every action refreshes the open views. */
  const act = async (work: (rpc: Client) => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      const message = await work(rpc);
      toast(message);
      if (selected != null) await loadDetail(selected, wantDiff);
      await loadList();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };


  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4 text-sm">
      <header className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <select
            aria-label="Host provider"
            className="rounded border border-neutral-300 bg-transparent px-1.5 py-1 text-xs dark:border-neutral-700"
            value={selection.provider}
            onChange={(event) =>
              setSelection({ provider: event.target.value === "gitlab" ? "gitlab" : "github", repository: repositoryDraft })
            }
          >
            <option value="github">GitHub</option>
            <option value="gitlab">GitLab</option>
          </select>
          <input
            aria-label="Repository"
            placeholder={selection.provider === "github" ? "owner/name" : "group/project"}
            className="min-w-0 flex-1 rounded border border-neutral-300 bg-transparent px-2 py-1 text-xs dark:border-neutral-700"
            value={repositoryDraft}
            onChange={(event) => setRepositoryDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") applyTarget();
            }}
          />
          <button
            type="button"
            className="rounded bg-neutral-800 px-2 py-1 text-xs text-white dark:bg-neutral-200 dark:text-black"
            onClick={applyTarget}
          >
            Load
          </button>
        </div>
        {threadId != null && (
          <div className="flex items-center justify-end gap-2">
            {detected && <span className="text-[10px] text-neutral-400">from this thread's checkout</span>}
            <button
              type="button"
              className="text-[10px] text-neutral-400 underline disabled:opacity-50"
              disabled={detecting}
              onClick={() => void detectFromThread()}
            >
              {detecting ? "detecting…" : "detect repository"}
            </button>
          </div>
        )}
        <div className="flex items-center gap-1">
          {(["open", "closed", "merged", "all"] as const).map((option) => (
            <button
              key={option}
              type="button"
              className={`rounded px-2 py-1 text-xs ${
                state === option
                  ? "bg-neutral-800 text-white dark:bg-neutral-200 dark:text-black"
                  : "text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100"
              }`}
              onClick={() => setState(option)}
            >
              {option}
            </button>
          ))}
          <span className="ml-auto text-[10px] text-neutral-400">
            {auths
              ? auths
                  .map((auth) => `${auth.tool}: ${auth.installed ? "ready" : "missing"}`)
                  .join(" · ")
              : ""}
          </span>
        </div>
      </header>

      {error != null && (
        <div className="rounded border border-red-500/40 bg-red-500/5 px-2 py-1.5 text-xs text-red-600 dark:text-red-400">
          {error}
        </div>
      )}

      {selection.repository.trim().length === 0 ? (
        <p className="text-xs text-neutral-500">
          Enter a repository above — GitHub as <code>owner/name</code>, GitLab as{" "}
          <code>group/project</code>. The choice is remembered on this device.
        </p>
      ) : detail === null ? (
        rows === null ? (
          <p className="text-xs text-neutral-500">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-xs text-neutral-500">Nothing matches.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-neutral-200 dark:divide-neutral-800">
            {rows.map((row) => (
              <li key={row.number}>
                <button
                  type="button"
                  className="w-full px-1 py-2 text-left hover:bg-neutral-100 dark:hover:bg-neutral-900"
                  onClick={() => setSelected(row.number)}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs text-neutral-500">{ref(row)}</span>
                    <span className="text-xs font-medium">{row.title}</span>
                    {row.isDraft && badge("draft", "muted")}
                    {ciBadge(row.checksState)}
                    {row.reviewDecision === "approved" && badge("approved", "ok")}
                    {row.reviewDecision === "changes-requested" && badge("changes requested", "bad")}
                    {row.reviewDecision === "review-required" && badge("review required", "warn")}
                    {row.mergeability === "conflicting" && badge("conflicts", "bad")}
                    {row.autoMerge === true && badge("auto-merge", "ok")}
                    {row.labels.map((label) => (
                      <span key={label.name} className={badge(label.name, "muted")} />
                    ))}
                  </div>
                  <div className="mt-0.5 text-[10px] text-neutral-400">
                    {row.headBranch} → {row.baseBranch} · {row.author ?? "unknown"}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : (
        <DetailView
          detail={detail}
          busy={busy}
          onRequestDiff={() => setWantDiff(true)}
          onBack={() => {
            setSelected(null);
            setDetail(null);
          }}
          act={act}
        />
      )}
    </div>
  );
}


// ---------------------------------------------------------------------------
// Detail view: T3-style — header with change stats, then Summary / Files /
// Checks tabs. Files is the review surface: a change list with per-file
// counts beside one file's native diff, stepped with previous/next.
// ---------------------------------------------------------------------------

type DetailTab = "summary" | "files" | "checks";

function DetailView(props: {
  detail: UiDetail;
  busy: boolean;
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

  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="rounded border border-neutral-300 px-2 py-0.5 text-xs dark:border-neutral-700"
          onClick={props.onBack}
        >
          ← List
        </button>
        <span className="font-mono text-xs text-neutral-500">{ref(detail)}</span>
        <a className="ml-auto text-[10px] text-neutral-400 underline" href={detail.url} target="_blank" rel="noreferrer">
          open on host ↗
        </a>
      </div>

      <div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium leading-snug">{detail.title}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {badge(detail.isDraft ? "draft" : detail.state, detail.state === "open" ? "ok" : "muted")}
          {ciBadge(detail.checksState)}
          {detail.reviewDecision === "approved" && badge(`✓ ${detail.approvedBy.join(", ")}`.trim(), "ok")}
          {detail.reviewDecision === "changes-requested" && badge("changes requested", "bad")}
          {detail.mergeability === "conflicting" && badge("conflicts", "bad")}
          {detail.autoMerge === true && badge("auto-merge armed", "ok")}
          <StatPill label="+" value={detail.additions} tone="add" />
          <StatPill label="−" value={detail.deletions} tone="del" />
          {detail.changedFiles != null && <span className={badge(`${detail.changedFiles} files`, "muted")} />}
        </div>
        <div className="mt-1 text-[10px] text-neutral-400">
          {detail.headBranch} → {detail.baseBranch}
          {detail.headSha != null ? ` · ${detail.headSha.slice(0, 10)}` : ""} · {detail.author ?? "unknown"}
        </div>
      </div>

      <div className="flex items-center gap-1 border-b border-neutral-200 dark:border-neutral-800">
        {(
          [
            ["summary", "Summary"],
            ["files", `Files${detail.changedFiles != null ? ` ${detail.changedFiles}` : ""}`],
            ["checks", `Checks${detail.checks.length > 0 ? ` ${detail.checks.length}` : ""}`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`px-2 py-1 text-xs ${
              tab === key
                ? "border-b-2 border-neutral-800 font-medium dark:border-neutral-200"
                : "text-neutral-500"
            }`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1">
        {tab === "summary" && (
          <SummaryTab detail={detail} busy={props.busy} act={act} />
        )}
        {tab === "files" && (
          <FilesTab detail={detail} onRequestDiff={props.onRequestDiff} />
        )}
        {tab === "checks" && <ChecksTab detail={detail} />}
      </div>

      {/* Review composer and merge controls travel with every tab, like T3's
          action bar: the change is one click away from any view. */}
      {isOpen && (
        <section className="flex flex-col gap-1 border-t border-neutral-200 pt-2 dark:border-neutral-800">
          <textarea
            aria-label="Review note"
            rows={2}
            placeholder="Comment, approval note, or what needs changing…"
            className="rounded border border-neutral-300 bg-transparent px-2 py-1 text-xs dark:border-neutral-700"
            value={commentDraft}
            onChange={(event) => setCommentDraft(event.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="rounded border border-neutral-300 px-2 py-1 text-xs disabled:opacity-50 dark:border-neutral-700"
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
              className="rounded border border-emerald-500/50 px-2 py-1 text-xs text-emerald-600 disabled:opacity-50 dark:text-emerald-400"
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
              Approve
            </button>
            <button
              type="button"
              className="rounded border border-red-500/50 px-2 py-1 text-xs text-red-600 disabled:opacity-50 dark:text-red-400"
              disabled={props.busy || commentDraft.trim().length === 0}
              title="Request changes; needs text"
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
            <span className="mx-1 h-4 w-px bg-neutral-300 dark:bg-neutral-700" />
            <select
              aria-label="Merge method"
              className="rounded border border-neutral-300 bg-transparent px-1 py-1 text-xs dark:border-neutral-700"
              value={mergeMethod}
              onChange={(event) => setMergeMethod(event.target.value as typeof mergeMethod)}
            >
              <option value="merge">merge</option>
              <option value="squash">squash</option>
              {isGithub && <option value="rebase">rebase</option>}
            </select>
            <label className="flex items-center gap-1 text-[10px]">
              <input type="checkbox" checked={autoMerge} onChange={(event) => setAutoMerge(event.target.checked)} />
              auto
            </label>
            <label className="flex items-center gap-1 text-[10px]">
              <input type="checkbox" checked={deleteBranch} onChange={(event) => setDeleteBranch(event.target.checked)} />
              del branch
            </label>
            <button
              type="button"
              className="rounded bg-neutral-800 px-2 py-1 text-xs text-white disabled:opacity-50 dark:bg-neutral-200 dark:text-black"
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
              {autoMerge ? "Auto-merge" : "Merge"}
            </button>
            <button
              type="button"
              className="rounded border border-neutral-300 px-2 py-1 text-xs disabled:opacity-50 dark:border-neutral-700"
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
            {!detail.isDraft ? (
              <button
                type="button"
                className="rounded border border-neutral-300 px-2 py-1 text-xs disabled:opacity-50 dark:border-neutral-700"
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
                className="rounded border border-neutral-300 px-2 py-1 text-xs disabled:opacity-50 dark:border-neutral-700"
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
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {detail.labels.map((label) => (
              <button
                key={label.name}
                type="button"
                className={badge(`✕ ${label.name}`, "muted")}
                title={`Remove label ${label.name}`}
                disabled={props.busy}
                onClick={() =>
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
              placeholder="add labels…"
              className="w-32 rounded border border-neutral-300 bg-transparent px-1.5 py-0.5 text-[10px] dark:border-neutral-700"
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
      )}

      {detail.state !== "open" && (
        <button
          type="button"
          className="self-start rounded border border-neutral-300 px-2 py-1 text-xs disabled:opacity-50 dark:border-neutral-700"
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
  );
}

function StatPill(props: { label: string; value: number | null; tone: "add" | "del" }) {
  if (props.value == null) return null;
  const tones = {
    add: "text-emerald-600 dark:text-emerald-400",
    del: "text-red-600 dark:text-red-400",
  } as const;
  return (
    <span className={`font-mono text-[10px] ${tones[props.tone]}`}>
      {props.label}
      {props.value}
    </span>
  );
}

function SummaryTab(props: { detail: UiDetail; busy: boolean; act: (work: (rpc: Client) => Promise<string>) => Promise<void> }) {
  const { detail } = props;
  return (
    <div className="flex flex-col gap-3 overflow-y-auto pb-2 text-xs">
      {detail.body.length > 0 && (
        <div className="rounded border border-neutral-200 p-2 dark:border-neutral-800">
          <Markdown content={detail.body} />
        </div>
      )}
      {(detail.reviewers.length > 0 || detail.assignees.length > 0) && (
        <div className="text-[11px] text-neutral-500">
          {detail.reviewers.length > 0 && <div>Reviewers: {detail.reviewers.join(", ")}</div>}
          {detail.assignees.length > 0 && <div>Assignees: {detail.assignees.join(", ")}</div>}
        </div>
      )}
      <section>
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-neutral-400">
          Comments {detail.commentsTruncated ? "(first 20)" : ""}
        </h3>
        <ul className="mt-1 flex flex-col gap-2">
          {detail.comments.length === 0 && <li className="text-neutral-400">None.</li>}
          {detail.comments.map((comment, index) => (
            <li key={`${comment.createdAt}:${index}`} className="rounded border border-neutral-200 p-1.5 dark:border-neutral-800">
              <div className="text-[10px] text-neutral-400">
                {comment.author ?? "unknown"} · {comment.createdAt.slice(0, 10)}
              </div>
              <div className="mt-0.5 whitespace-pre-wrap">{comment.body}</div>
            </li>
          ))}
        </ul>
      </section>
      {detail.pipelineUrl != null && (
        <a className="self-start text-[10px] text-neutral-400 underline" href={detail.pipelineUrl} target="_blank" rel="noreferrer">
          pipeline ↗
        </a>
      )}
    </div>
  );
}

function ChecksTab(props: { detail: UiDetail }) {
  const { detail } = props;
  if (detail.checks.length === 0 && detail.pipelineUrl == null) {
    return <p className="p-2 text-xs text-neutral-500">No CI reported for this change.</p>;
  }
  return (
    <ul className="flex flex-col gap-0.5 overflow-y-auto pb-2 text-[11px]">
      {detail.checks.map((check) => (
        <li key={`${check.name}:${check.url ?? ""}`} className="flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-neutral-100 dark:hover:bg-neutral-900">
          <span
            className={
              check.state === "success"
                ? "text-emerald-600 dark:text-emerald-400"
                : check.state === "failure"
                  ? "text-red-600 dark:text-red-400"
                  : "text-amber-600 dark:text-amber-400"
            }
          >
            {check.state === "success" ? "✓" : check.state === "failure" ? "✗" : check.state === "pending" ? "…" : "·"}
          </span>
          {check.url != null ? (
            <a className="min-w-0 flex-1 truncate underline" href={check.url} target="_blank" rel="noreferrer">
              {check.name}
            </a>
          ) : (
            <span className="min-w-0 flex-1 truncate">{check.name}</span>
          )}
        </li>
      ))}
      {detail.checks.length === 0 && detail.pipelineUrl != null && (
        <li className="text-neutral-400">
          Per-job checks not reported —{" "}
          <a className="underline" href={detail.pipelineUrl} target="_blank" rel="noreferrer">
            pipeline ↗
          </a>
        </li>
      )}
    </ul>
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

function changeMark(change: DiffFile["change"]): string {
  switch (change) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    default:
      return "M";
  }
}

function FilesTab(props: { detail: UiDetail; onRequestDiff: () => void }) {
  const { detail } = props;
  const files = useMemo(
    () => (detail.diff != null && detail.diff.length > 0 ? splitUnifiedDiff(detail.diff) : []),
    [detail.diff],
  );
  /** -1 shows the change list; any other value shows that one file's diff. */
  const [index, setIndex] = useState(-1);

  if (detail.diff == null) {
    return (
      <div className="flex flex-col items-center gap-2 p-4">
        <p className="text-xs text-neutral-500">The diff is not loaded yet.</p>
        <button
          type="button"
          className="rounded border border-neutral-300 px-2 py-1 text-xs dark:border-neutral-700"
          onClick={props.onRequestDiff}
        >
          Load diff
        </button>
      </div>
    );
  }
  if (files.length === 0) {
    return <p className="p-2 text-xs text-neutral-500">No file changes reported.</p>;
  }
  if (index < 0) {
    return (
      <ul className="flex flex-col overflow-y-auto pb-2 text-xs">
        {files.map((file, i) => {
          const { base, dir } = splitPath(file.path);
          return (
            <li key={`${file.path}:${i}`}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded px-1 py-1 text-left hover:bg-neutral-100 dark:hover:bg-neutral-900"
                onClick={() => setIndex(i)}
              >
                <span
                  className={`shrink-0 font-mono text-[10px] ${
                    file.change === "added"
                      ? "text-emerald-600 dark:text-emerald-400"
                      : file.change === "deleted"
                        ? "text-red-600 dark:text-red-400"
                        : "text-neutral-400"
                  }`}
                >
                  {changeMark(file.change)}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-medium">{base}</span>
                  {dir.length > 0 && <span className="text-neutral-400"> {dir}</span>}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-emerald-600 dark:text-emerald-400">+{file.additions}</span>
                <span className="shrink-0 font-mono text-[10px] text-red-600 dark:text-red-400">−{file.deletions}</span>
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
    <div className="flex h-full flex-col gap-2 text-xs">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className="rounded border border-neutral-300 px-1.5 py-0.5 text-[10px] dark:border-neutral-700"
          onClick={() => setIndex(-1)}
          title="Back to the file list"
        >
          ← Files
        </button>
        <button
          type="button"
          className="rounded border border-neutral-300 px-1.5 py-0.5 text-[10px] disabled:opacity-40 dark:border-neutral-700"
          disabled={safeIndex === 0}
          onClick={() => setIndex(safeIndex - 1)}
        >
          ‹ Prev
        </button>
        <span className="text-[10px] text-neutral-400">
          {safeIndex + 1} / {files.length}
        </span>
        <button
          type="button"
          className="rounded border border-neutral-300 px-1.5 py-0.5 text-[10px] disabled:opacity-40 dark:border-neutral-700"
          disabled={safeIndex >= files.length - 1}
          onClick={() => setIndex(safeIndex + 1)}
        >
          Next ›
        </button>
        <span className="min-w-0 flex-1 truncate text-right font-mono text-[10px] text-neutral-400">{file.path}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto rounded border border-neutral-200 dark:border-neutral-800">
        {file.binary ? (
          <p className="p-2 text-neutral-500">Binary file not shown.</p>
        ) : (
          <Diff patch={file.patch} path={file.path} />
        )}
      </div>
    </div>
  );
}
