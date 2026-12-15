// T3-style stacked git action bar (Commit, Commit & push, Commit, push & create
// PR/MR), live progress indicator, default-branch confirmation dialog, and
// customize dialog for file selection, commit message, branch, and PR/MR fields.
import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  useRealtime,
  useRpc,
  experimental_Icon as Icon,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  UiCheckoutFileChange,
  UiCheckoutStatus,
  UiContract,
  UiGitActionResult,
  UiGitStackedAction,
  UiHookDefinition,
} from "../../ui-contract.js";
import { HookStrip, type HookViewState } from "./hook-strip.js";
import {
  buildActionMenuItems,
  crTerms,
  formatElapsed,
  requiresDefaultBranchConfirmation,
  resolveDefaultBranchDialogCopy,
  resolveFeatureBranchUnavailableReason,
  resolveQuickAction,
  type GitActionIconKind,
} from "./git-actions.logic.js";
import {
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SECONDARY,
  DiffStatCounts,
  INPUT_BASE,
  targetOf,
  type RepoSelection,
} from "./shared.js";

interface RunningActionState {
  readonly actionId: string;
  readonly label: string;
  readonly startedAtMs: number;
}

interface PendingActionRequest {
  readonly action: UiGitStackedAction;
  readonly commitMessage?: string;
  readonly featureBranch?: boolean;
  readonly branchName?: string;
  readonly filePaths?: readonly string[];
  readonly prTitle?: string;
  readonly prBody?: string;
  readonly prBase?: string;
  readonly draft?: boolean;
  readonly skipDefaultBranchPrompt?: boolean;
}

interface PendingDefaultBranchPrompt {
  readonly action: Exclude<UiGitStackedAction, "commit">;
  readonly branchName: string;
  readonly includesCommit: boolean;
  readonly request: PendingActionRequest;
}

function createActionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function initialProgressLabel(
  action: UiGitStackedAction,
  featureBranch: boolean,
  provider: "github" | "gitlab",
): string {
  const terms = crTerms(provider);
  if (featureBranch) return "Creating feature branch…";
  if (action === "commit" || action === "commit_push" || action === "commit_push_pr") {
    return "Committing…";
  }
  if (action === "push") return "Pushing…";
  if (action === "update_pr") return `Updating ${terms.short}…`;
  return `Preparing ${terms.short}…`;
}

function ActionIcon(props: { kind: GitActionIconKind; className?: string }) {
  const cls = props.className ?? "size-3.5 shrink-0";
  if (props.kind === "commit") {
    return <Icon name="GitCommitHorizontal" fallback="GitCommit" className={cls} aria-hidden />;
  }
  if (props.kind === "push") {
    return <Icon name="CloudUpload" fallback="Upload" className={cls} aria-hidden />;
  }
  if (props.kind === "pr") {
    return <Icon name="GitPullRequest" fallback="GitMerge" className={cls} aria-hidden />;
  }
  return <Icon name="Info" fallback="AlertCircle" className={cls} aria-hidden />;
}

function fileBadgeStyle(status: UiCheckoutFileChange["status"]): string {
  switch (status) {
    case "A":
    case "??":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
    case "D":
    case "U":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    case "R":
    case "C":
      return "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400";
    default:
      return "border-border bg-muted text-muted-foreground";
  }
}

function splitFilePath(filePath: string): { base: string; dir: string } {
  const cut = filePath.lastIndexOf("/");
  if (cut < 0) return { base: filePath, dir: "" };
  return { base: filePath.slice(cut + 1), dir: filePath.slice(0, cut + 1) };
}

export function GitActionsBar(props: {
  threadId: string;
  selection: RepoSelection;
  status: UiCheckoutStatus;
  busy: boolean;
  onActionStarted?: () => void;
  onActionComplete: (result: UiGitActionResult) => void;
  onActionFailed?: (message: string) => void;
  onStatusRefresh?: () => void;
}) {
  const { threadId, selection, status, busy } = props;
  const rpc = useRpc<UiContract>();
  const terms = crTerms(status.provider);
  const hooks = useMemo<readonly UiHookDefinition[]>(() => status.hooks ?? [], [status.hooks]);
  const checkoutKey = `${threadId}|${selection.provider}|${selection.host ?? ""}|${selection.repository}`;

  const [running, setRunning] = useState<RunningActionState | null>(null);
  const [hookRun, setHookRun] = useState<string | null>(null);
  const [sendingHookId, setSendingHookId] = useState<string | null>(null);
  const [hookStates, setHookStates] = useState<Record<string, HookViewState>>({});
  const [expandedHooks, setExpandedHooks] = useState<Record<string, boolean>>({});
  const hookBusyRef = useRef(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const activeActionIdRef = useRef<string | null>(null);

  const [pendingDefaultBranch, setPendingDefaultBranch] =
    useState<PendingDefaultBranchPrompt | null>(null);

  // Customize dialog state
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(new Set());
  const [isEditingFiles, setIsEditingFiles] = useState(false);
  const [createFeatureBranch, setCreateFeatureBranch] = useState(false);
  const [branchName, setBranchName] = useState("");
  const [showPrOptions, setShowPrOptions] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBase, setPrBase] = useState(status.defaultBranch);
  const [draft, setDraft] = useState(false);

  // Update-open-PR/MR dialog state
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateNumber, setUpdateNumber] = useState<number | null>(null);
  const [updateTitle, setUpdateTitle] = useState("");
  const [updateBody, setUpdateBody] = useState("");
  const [loadingUpdate, setLoadingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const updateDetailRequestId = useRef(0);

  const isRunning = running !== null || busy || hookRun !== null;

  useEffect(() => {
    setHookStates({});
    setExpandedHooks({});
    setSendingHookId(null);
  }, [checkoutKey]);

  useEffect(() => {
    if (running === null && hookRun === null) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [running, hookRun]);

  useRealtime("merge-requests-git-progress", (payload) => {
    if (payload === null || typeof payload !== "object") return;
    const event = payload as { actionId?: unknown; label?: unknown; hook?: unknown };
    if (
      typeof event.actionId !== "string" ||
      event.actionId !== activeActionIdRef.current ||
      typeof event.label !== "string"
    ) {
      return;
    }
    const nextLabel = event.label;
    setRunning((prev) => (prev != null && prev.actionId === event.actionId ? { ...prev, label: nextLabel } : prev));
    if (event.hook != null && typeof event.hook === "object") {
      const raw = event.hook as {
        hookId?: unknown;
        status?: unknown;
        durationMs?: unknown;
        summary?: unknown;
        outputTail?: unknown;
        filesChanged?: unknown;
      };
      if (
        typeof raw.hookId === "string" &&
        (raw.status === "running" ||
          raw.status === "pass" ||
          raw.status === "fixed" ||
          raw.status === "fail")
      ) {
        const hookId = raw.hookId;
        const next: HookViewState = {
          hookId,
          status: raw.status,
          ...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {}),
          ...(typeof raw.summary === "string" ? { summary: raw.summary } : {}),
          ...(typeof raw.outputTail === "string" ? { outputTail: raw.outputTail } : {}),
          ...(Array.isArray(raw.filesChanged)
            ? { filesChanged: raw.filesChanged.filter((value): value is string => typeof value === "string") }
            : {}),
        };
        setHookStates((prev) => ({ ...prev, [hookId]: next }));
      }
    }
  });

  const quickAction = useMemo(() => resolveQuickAction(status, isRunning), [status, isRunning]);
  const menuItems = useMemo(() => buildActionMenuItems(status, isRunning), [status, isRunning]);

  const executeAction = async (request: PendingActionRequest): Promise<boolean> => {
    if (isRunning) return false;

    const wantsFeatureBranch = request.featureBranch === true;
    const effectiveIsDefault = wantsFeatureBranch ? false : status.isDefaultBranch;
    const includesCommit =
      (request.action === "commit" ||
        request.action === "commit_push" ||
        request.action === "commit_push_pr") &&
      (status.hasWorkingTreeChanges || wantsFeatureBranch);

    if (
      !request.skipDefaultBranchPrompt &&
      requiresDefaultBranchConfirmation(request.action, effectiveIsDefault) &&
      status.branch != null &&
      request.action !== "commit"
    ) {
      setPendingDefaultBranch({
        action: request.action,
        branchName: status.branch,
        includesCommit,
        request,
      });
      return false;
    }

    const actionId = createActionId();
    activeActionIdRef.current = actionId;
    setRunning({
      actionId,
      label: initialProgressLabel(request.action, wantsFeatureBranch, status.provider),
      startedAtMs: Date.now(),
    });
    const willCommit =
      request.action === "commit" ||
      request.action === "commit_push" ||
      request.action === "commit_push_pr";
    if (willCommit && hooks.length > 0) {
      setHookStates({});
      setExpandedHooks({});
    }
    props.onActionStarted?.();

    try {
      const trimmedCommit = request.commitMessage?.trim() ?? "";
      const trimmedBranch = request.branchName?.trim() ?? "";
      const trimmedTitle = request.prTitle?.trim() ?? "";
      const trimmedBase = request.prBase?.trim() ?? "";
      const hasBody = request.prBody !== undefined && request.prBody.trim().length > 0;
      const shouldSendBody = request.action === "update_pr" || hasBody;

      const result = await rpc.call("runGitAction", {
        ...targetOf(selection),
        threadId,
        actionId,
        action: request.action,
        ...(trimmedCommit.length > 0 ? { commitMessage: trimmedCommit } : {}),
        ...(wantsFeatureBranch ? { featureBranch: true } : {}),
        ...(trimmedBranch.length > 0 ? { branchName: trimmedBranch } : {}),
        ...(request.filePaths != null && request.filePaths.length > 0
          ? { filePaths: [...request.filePaths] }
          : {}),
        ...(trimmedTitle.length > 0 ? { prTitle: trimmedTitle } : {}),
        ...(shouldSendBody && request.prBody !== undefined ? { prBody: request.prBody } : {}),
        ...(trimmedBase.length > 0 ? { prBase: trimmedBase } : {}),
        ...(request.draft ? { draft: true } : {}),
      });

      setExcludedFiles(new Set());
      if (result.commit.hooks != null && result.commit.hooks.length > 0) {
        const finalHooks: Record<string, HookViewState> = {};
        for (const hookResult of result.commit.hooks) {
          finalHooks[hookResult.hookId] = { ...hookResult };
        }
        setHookStates(finalHooks);
      }
      props.onActionComplete(result);
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      toast.error(message);
      props.onActionFailed?.(message);
      return false;
    } finally {
      if (activeActionIdRef.current === actionId) {
        activeActionIdRef.current = null;
      }
      setRunning(null);
    }
  };

  const runHooks = async (list: readonly UiHookDefinition[]): Promise<void> => {
    if (list.length === 0 || isRunning || hookBusyRef.current) return;
    hookBusyRef.current = true;
    try {
      for (const hook of list) {
        const startedAtMs = Date.now();
        setHookRun(hook.id);
        setExpandedHooks((prev) => {
          if (!(hook.id in prev)) return prev;
          const next = { ...prev };
          delete next[hook.id];
          return next;
        });
        setHookStates((prev) => ({
          ...prev,
          [hook.id]: { hookId: hook.id, status: "running" },
        }));
        try {
          const response = await rpc.call("runGitHook", {
            ...targetOf(selection),
            threadId,
            hookId: hook.id,
          });
          setHookStates((prev) => ({
            ...prev,
            [hook.id]: { ...response.result },
          }));
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          setHookStates((prev) => ({
            ...prev,
            [hook.id]: {
              hookId: hook.id,
              status: "fail",
              durationMs: Date.now() - startedAtMs,
              summary: message,
              outputTail: message,
              filesChanged: [],
            },
          }));
          toast.error(`${hook.name}: ${message}`);
        }
      }
    } finally {
      hookBusyRef.current = false;
      setHookRun(null);
      props.onStatusRefresh?.();
    }
  };

  const toggleHookOutput = (hookId: string): void => {
    setExpandedHooks((prev) => {
      const current = prev[hookId] ?? hookStates[hookId]?.status === "fail";
      return { ...prev, [hookId]: !current };
    });
  };

  const sendHookToAgent = async (hook: UiHookDefinition): Promise<void> => {
    const state = hookStates[hook.id];
    if (state == null || state.status === "running" || sendingHookId != null) return;
    setSendingHookId(hook.id);
    try {
      await rpc.call("sendHookToAgent", {
        ...targetOf(selection),
        threadId,
        hookId: hook.id,
        hookName: hook.name,
        status: state.status,
        durationMs: state.durationMs ?? 0,
        summary: (state.summary ?? "").slice(0, 1000),
        outputTail: (state.outputTail ?? "").slice(-20_000),
      });
      toast.success(`Sent ${hook.name} output to the agent`);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSendingHookId(null);
    }
  };

  const openCustomizeDialog = () => {
    setCommitMessage("");
    setExcludedFiles(new Set());
    setIsEditingFiles(false);
    setCreateFeatureBranch(status.isDefaultBranch && status.hasWorkingTreeChanges);
    setBranchName("");
    setShowPrOptions(false);
    setPrTitle("");
    setPrBody("");
    setPrBase(status.defaultBranch);
    setDraft(false);
    setCustomizeOpen(true);
  };

  const loadUpdateDetail = async (number: number, fallbackTitle: string) => {
    const reqId = ++updateDetailRequestId.current;
    setLoadingUpdate(true);
    setUpdateError(null);
    setUpdateTitle(fallbackTitle);
    setUpdateBody("");
    try {
      const result = await rpc.call("view", {
        ...targetOf(selection),
        ...(threadId.length > 0 ? { threadId } : {}),
        number,
        withDiff: false,
        comments: 0,
      });
      if (reqId !== updateDetailRequestId.current) return;
      if (result.detail == null) {
        throw new Error(`Could not load ${terms.singular} ${terms.prefix}${number}.`);
      }
      setUpdateTitle(result.detail.title);
      setUpdateBody(result.detail.body);
    } catch (cause) {
      if (reqId !== updateDetailRequestId.current) return;
      setUpdateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (reqId === updateDetailRequestId.current) {
        setLoadingUpdate(false);
      }
    }
  };

  const openUpdateDialog = () => {
    const openCr = status.openCr;
    if (openCr == null) return;
    setUpdateNumber(openCr.number);
    setUpdateOpen(true);
    void loadUpdateDetail(openCr.number, openCr.title);
  };

  const closeUpdateDialog = () => {
    updateDetailRequestId.current += 1;
    setUpdateOpen(false);
    setUpdateNumber(null);
    setLoadingUpdate(false);
    setUpdateError(null);
  };

  const submitUpdateDialog = () => {
    const number = updateNumber;
    const title = updateTitle.trim();
    if (number == null || title.length === 0) return;
    closeUpdateDialog();
    void executeAction({
      action: "update_pr",
      prTitle: title,
      prBody: updateBody,
    });
  };

  const allFiles = status.workingTree.files;
  const selectedFiles = allFiles.filter((f) => !excludedFiles.has(f.path));
  const allSelected = selectedFiles.length === allFiles.length;
  const noneSelected = selectedFiles.length === 0;
  const selectedInsertions = selectedFiles.reduce((sum, f) => sum + f.insertions, 0);
  const selectedDeletions = selectedFiles.reduce((sum, f) => sum + f.deletions, 0);

  const runFromCustomize = async (action: UiGitStackedAction) => {
    const savedCommit = commitMessage;
    const savedBranchName = branchName;
    const savedFeatureBranch = createFeatureBranch && status.hasWorkingTreeChanges;
    const savedFilePaths =
      status.hasWorkingTreeChanges && !allSelected
        ? selectedFiles.map((f) => f.path)
        : undefined;
    const savedPrTitle = prTitle;
    const savedPrBody = prBody;
    const savedPrBase = prBase;
    const savedDraft = draft;

    setCustomizeOpen(false);
    const ok = await executeAction({
      action,
      commitMessage: savedCommit,
      featureBranch: savedFeatureBranch,
      branchName: savedBranchName,
      filePaths: savedFilePaths,
      prTitle: savedPrTitle,
      prBody: savedPrBody,
      prBase: savedPrBase,
      draft: savedDraft,
      skipDefaultBranchPrompt: savedFeatureBranch,
    });
    if (!ok) {
      // Preserve typed values if the user didn't cancel into default-branch dialog.
      if (savedCommit.trim().length > 0) setCommitMessage((cur) => cur || savedCommit);
    }
  };

  const defaultBranchCopy = pendingDefaultBranch
    ? resolveDefaultBranchDialogCopy({
        action: pendingDefaultBranch.action,
        branchName: pendingDefaultBranch.branchName,
        includesCommit: pendingDefaultBranch.includesCommit,
        provider: status.provider,
      })
    : null;

  const featureBranchUnavailableReason = pendingDefaultBranch
    ? resolveFeatureBranchUnavailableReason({
        action: pendingDefaultBranch.action,
        branchName: pendingDefaultBranch.branchName,
        hasWorkingTreeChanges: status.hasWorkingTreeChanges,
      })
    : null;

  const elapsed = running != null ? formatElapsed(running.startedAtMs, nowMs) : null;
  const needsPushForCleanPr = !status.hasUpstream || status.aheadCount > 0;
  const cleanCommitsCount = Math.max(status.aheadCount, status.aheadOfDefaultCount);

  return (
    <>
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="inline-flex max-w-44 items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
            <Icon name="GitBranch" fallback="GitMerge" className="size-3 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{status.branch ?? "(detached HEAD)"}</span>
          </span>

          {status.isDefaultBranch && (
            <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-600 dark:text-amber-400">
              Default branch
            </span>
          )}

          {status.hasWorkingTreeChanges ? (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>
                {status.workingTree.fileCount}{" "}
                {status.workingTree.fileCount === 1 ? "file" : "files"}
              </span>
              {(status.workingTree.insertions > 0 || status.workingTree.deletions > 0) && (
                <DiffStatCounts
                  additions={status.workingTree.insertions}
                  deletions={status.workingTree.deletions}
                />
              )}
              {status.aheadCount > 0 && <span>· {status.aheadCount} ahead</span>}
            </span>
          ) : (
            <span className="text-[11px] text-muted-foreground">
              {cleanCommitsCount}{" "}
              {cleanCommitsCount === 1 ? "commit" : "commits"}{" "}
              {status.aheadCount > 0 ? "to push" : `ahead of ${status.defaultBranch}`}
            </span>
          )}
        </div>

        {running != null ? (
          <div
            role="status"
            aria-live="polite"
            className="inline-flex shrink-0 items-center gap-2 rounded-md border border-border bg-muted/60 px-2.5 py-1.5 text-xs text-foreground"
          >
            <Icon name="RefreshCw" className="size-3.5 shrink-0 animate-spin text-primary" aria-hidden />
            <span className="truncate font-medium">{running.label}</span>
            {elapsed != null && (
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {elapsed}
              </span>
            )}
          </div>
        ) : (
          <div role="group" aria-label="Git and change request actions" className="inline-flex shrink-0 items-stretch">
            <button
              type="button"
              className={`${BTN_PRIMARY} rounded-r-none`}
              disabled={quickAction.disabled}
              title={quickAction.hint ?? quickAction.label}
              onClick={() => {
                if (quickAction.disabled) return;
                if (quickAction.action === "update_pr") {
                  openUpdateDialog();
                } else {
                  void executeAction({ action: quickAction.action });
                }
              }}
            >
              <ActionIcon kind={quickAction.icon} />
              <span>{quickAction.label}</span>
            </button>

            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label="More commit and PR/MR actions"
                  disabled={isRunning}
                  className={`${BTN_PRIMARY} rounded-l-none border-l border-primary-foreground/25 px-2`}
                >
                  <Icon name="ChevronDown" fallback="ChevronRight" className="size-3.5" aria-hidden />
                </button>
              </DropdownMenu.Trigger>

              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={4}
                  className="z-50 min-w-56 overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                >
                  {menuItems.map((item) => (
                    <DropdownMenu.Item
                      key={item.id}
                      disabled={item.disabled}
                      title={item.disabledReason ?? item.label}
                      onSelect={() => {
                        if (item.disabled) return;
                        if (item.action === "update_pr") {
                          openUpdateDialog();
                        } else {
                          void executeAction({ action: item.action });
                        }
                      }}
                      className="flex cursor-pointer flex-col gap-0.5 rounded-md px-2.5 py-1.5 text-xs outline-none transition-colors data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                    >
                      <div className="flex items-center gap-2 font-medium">
                        <ActionIcon kind={item.icon} className="size-3.5 shrink-0" />
                        <span>{item.label}</span>
                      </div>
                      {item.disabled && item.disabledReason != null && (
                        <span className="pl-5 text-[10px] text-muted-foreground">
                          {item.disabledReason}
                        </span>
                      )}
                    </DropdownMenu.Item>
                  ))}

                  <DropdownMenu.Separator className="my-1 h-px bg-border" />

                  <DropdownMenu.Item
                    disabled={isRunning}
                    onSelect={openCustomizeDialog}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium outline-none transition-colors data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                  >
                    <Icon name="SlidersHorizontal" fallback="Settings" className="size-3.5 shrink-0" aria-hidden />
                    <span>Customize commit &amp; {terms.short}…</span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        )}
        </div>
        <HookStrip
          hooks={hooks}
          states={hookStates}
          runningHookId={hookRun}
          busy={isRunning}
          expanded={expandedHooks}
          sendingHookId={sendingHookId}
          onToggle={toggleHookOutput}
          onRun={(hook) => void runHooks([hook])}
          onRunAll={() => void runHooks(hooks)}
          onSendToAgent={(hook) => void sendHookToAgent(hook)}
        />
      </div>

      {/* Default-branch confirmation dialog */}
      <Dialog.Root
        open={pendingDefaultBranch !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDefaultBranch(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <Dialog.Content className="fixed top-1/2 left-1/2 z-50 flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-xl border border-border bg-card p-4 text-sm text-foreground shadow-xl">
            <div className="flex flex-col gap-1.5">
              <Dialog.Title className="text-sm font-semibold text-foreground">
                {defaultBranchCopy?.title ?? "Run action on default branch?"}
              </Dialog.Title>
              <Dialog.Description className="text-xs leading-relaxed text-muted-foreground">
                {defaultBranchCopy?.description}
              </Dialog.Description>
              {featureBranchUnavailableReason != null && (
                <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                  {featureBranchUnavailableReason}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                className={`${BTN_SECONDARY} mr-auto`}
                onClick={() => setPendingDefaultBranch(null)}
              >
                Cancel
              </button>
              {defaultBranchCopy?.allowDirectContinue && (
                <button
                  type="button"
                  className={BTN_SECONDARY}
                  onClick={() => {
                    const current = pendingDefaultBranch;
                    setPendingDefaultBranch(null);
                    if (current != null) {
                      void executeAction({
                        ...current.request,
                        featureBranch: false,
                        skipDefaultBranchPrompt: true,
                      });
                    }
                  }}
                >
                  {defaultBranchCopy.continueLabel}
                </button>
              )}
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={featureBranchUnavailableReason !== null}
                onClick={() => {
                  const current = pendingDefaultBranch;
                  setPendingDefaultBranch(null);
                  if (current != null) {
                    void executeAction({
                      ...current.request,
                      featureBranch: true,
                      skipDefaultBranchPrompt: true,
                    });
                  }
                }}
              >
                Create feature branch &amp; continue
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Customize commit, branch, and PR/MR dialog */}
      <Dialog.Root open={customizeOpen} onOpenChange={setCustomizeOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <Dialog.Content className="fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-y-auto rounded-xl border border-border bg-card p-4 text-sm text-foreground shadow-xl">
            <div className="flex flex-col gap-1">
              <Dialog.Title className="text-sm font-semibold text-foreground">
                {status.openCr != null
                  ? `Commit & update ${terms.short}`
                  : `Commit & create ${terms.short}`}
              </Dialog.Title>
              <Dialog.Description className="text-xs text-muted-foreground">
                {status.openCr != null
                  ? `Choose files, write an optional commit message, or update the open ${terms.singular}.`
                  : `Choose files, write an optional commit message, or customize the ${terms.singular}.`}
              </Dialog.Description>
            </div>

            <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/30 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Branch</span>
                <div className="flex items-center gap-2">
                  <span className="font-mono font-medium text-foreground">
                    {status.branch ?? "(detached HEAD)"}
                  </span>
                  {status.isDefaultBranch && (
                    <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                      Default branch
                    </span>
                  )}
                </div>
              </div>

              {status.hasWorkingTreeChanges && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      {isEditingFiles && allFiles.length > 0 && (
                        <input
                          type="checkbox"
                          aria-label="Include all files"
                          className="accent-primary"
                          checked={allSelected}
                          onChange={() =>
                            setExcludedFiles(
                              allSelected ? new Set(allFiles.map((f) => f.path)) : new Set(),
                            )
                          }
                        />
                      )}
                      <span className="text-muted-foreground">Files</span>
                      {!allSelected && (
                        <span className="text-muted-foreground">
                          ({selectedFiles.length} of {allFiles.length})
                        </span>
                      )}
                    </div>
                    {allFiles.length > 0 && (
                      <button
                        type="button"
                        className={`${BTN_GHOST} px-1.5 py-0.5 text-[11px]`}
                        onClick={() => setIsEditingFiles((prev) => !prev)}
                      >
                        {isEditingFiles ? "Done" : "Edit"}
                      </button>
                    )}
                  </div>

                  <div className="max-h-44 overflow-y-auto rounded-md border border-border bg-background p-1">
                    {allFiles.map((file) => {
                      const excluded = excludedFiles.has(file.path);
                      const { base, dir } = splitFilePath(file.path);
                      return (
                        <label
                          key={file.path}
                          className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 font-mono text-[11px] hover:bg-accent/50"
                        >
                          {isEditingFiles && (
                            <input
                              type="checkbox"
                              className="accent-primary"
                              checked={!excluded}
                              onChange={() => {
                                setExcludedFiles((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(file.path)) next.delete(file.path);
                                  else next.add(file.path);
                                  return next;
                                });
                              }}
                            />
                          )}
                          <span
                            className={`inline-flex size-4 shrink-0 items-center justify-center rounded border text-[9px] font-semibold ${fileBadgeStyle(file.status)}`}
                          >
                            {file.status}
                          </span>
                          <span className={`min-w-0 flex-1 truncate ${excluded ? "text-muted-foreground line-through" : "text-foreground"}`}>
                            <span className="font-medium">{base}</span>
                            {dir.length > 0 && (
                              <span className="ml-1 text-muted-foreground">{dir}</span>
                            )}
                          </span>
                          <span className="shrink-0">
                            {excluded ? (
                              <span className="text-[10px] text-muted-foreground">Excluded</span>
                            ) : (
                              <DiffStatCounts additions={file.insertions} deletions={file.deletions} />
                            )}
                          </span>
                        </label>
                      );
                    })}
                  </div>

                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>
                      {status.workingTree.fileCount > allFiles.length
                        ? `Showing first ${allFiles.length} of ${status.workingTree.fileCount} files`
                        : `${selectedFiles.length} selected`}
                    </span>
                    <DiffStatCounts additions={selectedInsertions} deletions={selectedDeletions} />
                  </div>
                </div>
              )}
            </div>

            {status.hasWorkingTreeChanges && (
              <>
                <div className="flex flex-col gap-1">
                  <label htmlFor="mr-commit-message" className="text-xs font-medium text-foreground">
                    Commit message (optional)
                  </label>
                  <textarea
                    id="mr-commit-message"
                    rows={2}
                    placeholder="Leave empty to auto-generate"
                    className={`${INPUT_BASE} resize-y`}
                    value={commitMessage}
                    onChange={(event) => setCommitMessage(event.target.value)}
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={createFeatureBranch}
                      onChange={(event) => setCreateFeatureBranch(event.target.checked)}
                    />
                    <span>Commit on a new branch</span>
                  </label>
                  {createFeatureBranch && (
                    <input
                      aria-label="New branch name (optional)"
                      placeholder="New branch name (leave empty to auto-name)"
                      className={INPUT_BASE}
                      value={branchName}
                      onChange={(event) => setBranchName(event.target.value)}
                    />
                  )}
                </div>
              </>
            )}

            <div className="flex flex-col gap-2 border-t border-border pt-2">
              {status.openCr != null ? (
                <div className="flex flex-col gap-1 rounded-lg border border-border bg-muted/20 p-2.5 text-xs">
                  <span className="text-muted-foreground">Open {terms.singular}</span>
                  <span className="font-medium text-foreground">
                    {terms.prefix}
                    {status.openCr.number}: {status.openCr.title}
                  </span>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className="flex items-center gap-1 self-start text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    aria-expanded={showPrOptions}
                    onClick={() => setShowPrOptions((prev) => !prev)}
                  >
                    <Icon
                      name="ChevronDown"
                      fallback="ChevronRight"
                      className={`size-3.5 transition-transform ${showPrOptions ? "" : "-rotate-90"}`}
                      aria-hidden
                    />
                    <span>{terms.short} options</span>
                  </button>

                  {showPrOptions && (
                    <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-2.5">
                      <input
                        aria-label={`${terms.short} title (optional)`}
                        placeholder="Title (leave empty to generate from commits)"
                        className={INPUT_BASE}
                        value={prTitle}
                        onChange={(event) => setPrTitle(event.target.value)}
                      />
                      <textarea
                        aria-label={`${terms.short} description (optional)`}
                        rows={3}
                        placeholder="Description (leave empty to generate from commits)"
                        className={`${INPUT_BASE} resize-y`}
                        value={prBody}
                        onChange={(event) => setPrBody(event.target.value)}
                      />
                      <div className="flex flex-wrap items-center gap-3">
                        <label className="flex min-w-36 flex-1 items-center gap-2 text-xs text-muted-foreground">
                          <span className="shrink-0">Base</span>
                          <input
                            aria-label="Base branch"
                            className={`${INPUT_BASE} w-full`}
                            value={prBase}
                            onChange={(event) => setPrBase(event.target.value)}
                          />
                        </label>
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
                          <input
                            type="checkbox"
                            className="accent-primary"
                            checked={draft}
                            onChange={(event) => setDraft(event.target.checked)}
                          />
                          <span>Create as draft</span>
                        </label>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
              <button
                type="button"
                className={`${BTN_SECONDARY} mr-auto`}
                onClick={() => setCustomizeOpen(false)}
              >
                Cancel
              </button>

              {status.hasWorkingTreeChanges ? (
                <>
                  <button
                    type="button"
                    className={BTN_SECONDARY}
                    disabled={isRunning || noneSelected}
                    onClick={() => void runFromCustomize("commit")}
                  >
                    Commit
                  </button>
                  <button
                    type="button"
                    className={BTN_SECONDARY}
                    disabled={
                      isRunning ||
                      noneSelected ||
                      !status.hasPrimaryRemote ||
                      (!createFeatureBranch && (status.branch == null || status.behindCount > 0))
                    }
                    onClick={() => void runFromCustomize("commit_push")}
                  >
                    Commit &amp; push
                  </button>
                  {status.openCr != null && (
                    <button
                      type="button"
                      className={BTN_SECONDARY}
                      disabled={isRunning}
                      onClick={() => {
                        setCustomizeOpen(false);
                        openUpdateDialog();
                      }}
                    >
                      Update {terms.short}…
                    </button>
                  )}
                  <button
                    type="button"
                    className={status.openCr != null ? BTN_SECONDARY : BTN_PRIMARY}
                    disabled={
                      isRunning ||
                      status.openCr != null ||
                      noneSelected ||
                      !status.hasPrimaryRemote ||
                      (!createFeatureBranch && (status.branch == null || status.behindCount > 0))
                    }
                    title={
                      status.openCr != null
                        ? `An open ${terms.singular} already exists for this branch.`
                        : undefined
                    }
                    onClick={() => void runFromCustomize("commit_push_pr")}
                  >
                    Commit, push &amp; create {terms.short}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={BTN_SECONDARY}
                    disabled={
                      isRunning ||
                      status.branch == null ||
                      !status.hasPrimaryRemote ||
                      status.behindCount > 0 ||
                      status.aheadCount <= 0
                    }
                    onClick={() => void runFromCustomize("push")}
                  >
                    Push
                  </button>
                  <button
                    type="button"
                    className={status.openCr != null ? BTN_SECONDARY : BTN_PRIMARY}
                    disabled={
                      isRunning ||
                      status.openCr != null ||
                      status.branch == null ||
                      !status.hasPrimaryRemote ||
                      status.behindCount > 0 ||
                      status.isDefaultBranch ||
                      (status.aheadOfDefaultCount <= 0 && status.aheadCount <= 0)
                    }
                    title={
                      status.openCr != null
                        ? `An open ${terms.singular} already exists for this branch.`
                        : undefined
                    }
                    onClick={() => void runFromCustomize("create_pr")}
                  >
                    {needsPushForCleanPr ? `Push & create ${terms.short}` : `Create ${terms.short}`}
                  </button>
                  {status.openCr != null && (
                    <button
                      type="button"
                      className={BTN_PRIMARY}
                      disabled={isRunning}
                      onClick={() => {
                        setCustomizeOpen(false);
                        openUpdateDialog();
                      }}
                    >
                      Update {terms.short}…
                    </button>
                  )}
                </>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Update open PR/MR dialog */}
      <Dialog.Root
        open={updateOpen}
        onOpenChange={(open) => {
          if (!open) closeUpdateDialog();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <Dialog.Content className="fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-y-auto rounded-xl border border-border bg-card p-4 text-sm text-foreground shadow-xl">
            <div className="flex flex-col gap-1">
              <Dialog.Title className="text-sm font-semibold text-foreground">
                Update {terms.short}
                {updateNumber != null ? ` ${terms.prefix}${updateNumber}` : ""}
              </Dialog.Title>
              <Dialog.Description className="text-xs text-muted-foreground">
                Update the {terms.singular} title and description. Pushed commits appear automatically.
              </Dialog.Description>
            </div>

            {updateError != null && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <Icon name="AlertCircle" className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 break-words">{updateError}</span>
              </div>
            )}

            {loadingUpdate ? (
              <div className="rounded-lg border border-border bg-muted/30 px-3 py-4 text-xs text-muted-foreground">
                Loading current {terms.singular} details…
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                  <span>Title</span>
                  <input
                    aria-label={`${terms.short} title`}
                    className={INPUT_BASE}
                    value={updateTitle}
                    onChange={(event) => setUpdateTitle(event.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                  <span>Description</span>
                  <textarea
                    aria-label={`${terms.short} description`}
                    rows={6}
                    className={`${INPUT_BASE} resize-y`}
                    value={updateBody}
                    onChange={(event) => setUpdateBody(event.target.value)}
                  />
                </label>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
              <button
                type="button"
                className={`${BTN_SECONDARY} mr-auto`}
                onClick={closeUpdateDialog}
              >
                Cancel
              </button>
              {updateError != null && updateNumber != null && (
                <button
                  type="button"
                  className={BTN_SECONDARY}
                  onClick={() => void loadUpdateDetail(updateNumber, updateTitle)}
                >
                  Retry
                </button>
              )}
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={
                  isRunning ||
                  loadingUpdate ||
                  updateError != null ||
                  updateNumber == null ||
                  updateTitle.trim().length === 0
                }
                onClick={submitUpdateDialog}
              >
                Update {terms.short}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
