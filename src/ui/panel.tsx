// Main Merge Requests panel (shared by the standalone nav panel and the
// per-thread side-panel tab): coordinates repository selection, PR/MR list
// browsing and filtering, and drilling into DetailView.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useRpc,
  experimental_usePluginId as usePluginId,
  experimental_useTabVisible as useTabVisible,
  experimental_Icon as Icon,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  UiAuth,
  UiCheckoutStatus,
  UiContract,
  UiDetail,
  UiGitActionResult,
  UiRememberedRepo,
  UiSummary,
} from "../../ui-contract.js";
import { DetailView } from "./detail-view.js";
import { GitActionsBar } from "./git-actions-bar.js";
import { shouldShowCreateBar } from "./git-actions.logic.js";
import { ProjectionsView } from "./projections-panel.js";
import { RepoPicker } from "./repo-picker.js";
import {
  BTN_SECONDARY,
  CiBadge,
  DetailSkeleton,
  DiffStatCounts,
  INPUT_BASE,
  LabelChip,
  ListSkeleton,
  StateIcon,
  StatusBadge,
  formatRelativeTime,
  loadTarget,
  normalizeSelectionHost,
  repoKeyOf,
  retryTransient,
  saveTarget,
  shortRef,
  targetOf,
  type Client,
  type ListFilterState,
  type ProviderKind,
  type RepoSelection,
} from "./shared.js";

interface CrPreset {
  provider: ProviderKind;
  repository: string;
  number: number | null;
}

type PanelSurface = "changes" | "projections";

function SurfaceSwitch(props: {
  value: PanelSurface;
  onChange: (next: PanelSurface) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Merge Requests panel surface"
      className="inline-flex shrink-0 self-start rounded-lg bg-muted p-0.5"
    >
      {(
        [
          ["changes", "Changes"],
          ["projections", "Projections"],
        ] as const
      ).map(([key, label]) => {
        const active = props.value === key;
        return (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={active}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              active
                ? "bg-background text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => props.onChange(key)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

/** The thread tab hands the panel the thread, so it can auto-detect the repo. */
export function PanelTab(props: { threadId: string; params: unknown }) {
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
    number:
      typeof candidate.number === "number" && Number.isInteger(candidate.number) && candidate.number >= 1
        ? candidate.number
        : null,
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

export function Panel({
  threadId,
  preset,
  subPath,
}: PluginNavPanelProps & { threadId?: string | null; preset?: CrPreset | null }) {
  const pluginId = usePluginId();
  const routePreset = useMemo(() => readRoutePreset(subPath), [subPath]);
  const effectivePreset = preset ?? routePreset;
  const rpc = useRpc<UiContract>();
  const [surface, setSurface] = useState<PanelSurface>("changes");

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
  const [checkoutStatus, setCheckoutStatus] = useState<UiCheckoutStatus | null>(null);
  const detailRequestId = useRef(0);
  const checkoutRequestId = useRef(0);
  const tabVisible = useTabVisible();
  const prevTabVisible = useRef(tabVisible);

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

  const effectiveCheckoutStatus = useMemo(() => {
    if (checkoutStatus == null) return null;
    if (
      checkoutStatus.openCr != null ||
      checkoutStatus.branch == null ||
      checkoutStatus.isDefaultBranch ||
      rows == null
    ) {
      return checkoutStatus;
    }
    const open = rows.find(
      (row) => row.state === "open" && row.headBranch === checkoutStatus.branch,
    );
    if (open == null) return checkoutStatus;
    return {
      ...checkoutStatus,
      openCr: {
        number: open.number,
        title: open.title,
        url: open.url,
        isDraft: open.isDraft,
        baseBranch: open.baseBranch,
        headBranch: open.headBranch,
      },
    };
  }, [checkoutStatus, rows]);

  const activeToolAuth = useMemo(() => {
    if (auths == null) return null;
    const tool = selection.provider === "gitlab" ? "glab" : "gh";
    return auths.find((entry) => entry.tool === tool) ?? null;
  }, [auths, selection.provider]);

  const isCurrentCheckout =
    detectedRepo != null &&
    selection.repository.length > 0 &&
    repoKeyOf(detectedRepo) === repoKeyOf(selection);

  const loadCheckoutStatus = useCallback(async () => {
    if (
      threadId == null ||
      threadId.length === 0 ||
      !isCurrentCheckout ||
      selected != null ||
      selection.repository.trim().length === 0
    ) {
      checkoutRequestId.current += 1;
      setCheckoutStatus(null);
      return;
    }
    const reqId = ++checkoutRequestId.current;
    try {
      const result = await retryTransient(() =>
        rpc.call("checkoutStatus", {
          ...targetOf(selection),
          threadId,
        }),
      );
      if (reqId !== checkoutRequestId.current) return;
      setCheckoutStatus(result.status);
    } catch {
      if (reqId !== checkoutRequestId.current) return;
      setCheckoutStatus(null);
    }
  }, [rpc, selection, threadId, isCurrentCheckout, selected]);

  useEffect(() => {
    void loadCheckoutStatus();
  }, [loadCheckoutStatus]);

  useEffect(() => {
    const becameVisible = !prevTabVisible.current && tabVisible;
    prevTabVisible.current = tabVisible;
    if (!becameVisible) return;
    if (selection.repository.trim().length > 0) {
      void loadList();
      void loadCheckoutStatus();
    }
  }, [tabVisible, selection.repository, loadList, loadCheckoutStatus]);

  const handleGitActionComplete = useCallback(
    (result: UiGitActionResult) => {
      toast.success(
        result.toast.title,
        result.toast.description != null ? { description: result.toast.description } : undefined,
      );
      void loadList();
      void loadCheckoutStatus();
      void loadRepositories();
      if (result.pr.summary != null) {
        setDetail(null);
        setWantDiff(false);
        setSelected(result.pr.summary.number);
      }
    },
    [loadList, loadCheckoutStatus, loadRepositories],
  );

  if (threadId != null && threadId.length > 0 && surface === "projections") {
    return (
      <div className="flex h-full min-h-0 flex-col gap-2 p-3.5 text-sm text-foreground">
        <SurfaceSwitch value={surface} onChange={setSurface} />
        <div className="min-h-0 flex-1">
          <ProjectionsView threadId={threadId} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3.5 text-sm text-foreground">
      {threadId != null && threadId.length > 0 && (
        <SurfaceSwitch value={surface} onChange={setSurface} />
      )}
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
              void loadCheckoutStatus();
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
      ) : (
        <>
          {threadId != null &&
            isCurrentCheckout &&
            (state === "open" || state === "all") &&
            effectiveCheckoutStatus != null &&
            shouldShowCreateBar(effectiveCheckoutStatus, rows) && (
              <GitActionsBar
                threadId={threadId}
                selection={selection}
                status={effectiveCheckoutStatus}
                busy={busy}
                onStatusRefresh={() => void loadCheckoutStatus()}
                onActionStarted={() => setError(null)}
                onActionComplete={handleGitActionComplete}
                onActionFailed={(message) => setError(message)}
              />
            )}

          {loadingList && rows == null ? (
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
        </>
      )}
    </div>
  );
}
