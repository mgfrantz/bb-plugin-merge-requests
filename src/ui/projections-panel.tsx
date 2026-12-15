// Projections surface embedded in the Merge Requests panel: sets up
// `.projections`, compares through Git (working tree included), and keeps
// review notes that can be sent to the thread agent with their targets intact.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  experimental_Diff as Diff,
  experimental_Icon as Icon,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  UiContract,
  UiProjectionAnnotation,
  UiProjectionChange,
  UiProjectionDefinition,
  UiProjectionDiff,
  UiProjectionReview,
  UiProjectionWorkspace,
} from "../../ui-contract.js";
import {
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SECONDARY,
  INPUT_BASE,
  StatusBadge,
  type BadgeTone,
} from "./shared.js";

type ProjectionMode = "changes" | "current";

interface StatusMeta {
  readonly label: string;
  readonly mark: string;
  readonly tone: BadgeTone;
  readonly text: string;
  readonly tile: string;
}

function statusMeta(change: UiProjectionChange): StatusMeta {
  if (change.status === "added") {
    return {
      label: "Added",
      mark: "+",
      tone: "ok",
      text: "text-emerald-600 dark:text-emerald-400",
      tile: "border-l-emerald-500/70",
    };
  }
  if (change.status === "removed") {
    return {
      label: "Removed",
      mark: "−",
      tone: "bad",
      text: "text-destructive",
      tile: "border-l-destructive/70",
    };
  }
  if (change.status === "modified") {
    return {
      label: "Changed",
      mark: "~",
      tone: "warn",
      text: "text-amber-600 dark:text-amber-400",
      tile: "border-l-amber-500/70",
    };
  }
  if (change.status === "present") {
    return {
      label: "Current",
      mark: "•",
      tone: "muted",
      text: "text-muted-foreground",
      tile: "border-l-border",
    };
  }
  if (change.correspondence === "declared") {
    return {
      label: "Renamed",
      mark: "R",
      tone: "merged",
      text: "text-purple-600 dark:text-purple-400",
      tile: "border-l-purple-500/70",
    };
  }
  if (change.correspondence === "split") {
    return {
      label: `Split (${change.afterCount})`,
      mark: "S",
      tone: "warn",
      text: "text-sky-600 dark:text-sky-400",
      tile: "border-l-sky-500/70",
    };
  }
  if (change.correspondence === "merge") {
    return {
      label: "Merged",
      mark: "M",
      tone: "merged",
      text: "text-fuchsia-600 dark:text-fuchsia-400",
      tile: "border-l-fuchsia-500/70",
    };
  }
  return {
    label: change.varied ? "Varied" : "Unchanged",
    mark: "≈",
    tone: "muted",
    text: "text-muted-foreground",
    tile: "border-l-border",
  };
}

function rangeLabelOf(review: UiProjectionReview): string {
  if (review.mode === "current") {
    return `working tree${review.range.dirty ? " (dirty)" : ""}`;
  }
  const baseName = review.range.baseRef ?? "base";
  const short = review.range.baseCommit?.slice(0, 8) ?? null;
  const base = short != null && short !== baseName ? `${baseName} (${short})` : baseName;
  return `${base} → working tree${review.range.dirty ? " (dirty)" : ""}`;
}

function annotationsForChange(
  annotations: readonly UiProjectionAnnotation[],
  projectionId: string,
  change: UiProjectionChange,
): UiProjectionAnnotation[] {
  return annotations.filter(
    (annotation) =>
      annotation.projectionId === projectionId &&
      annotation.target.kind === change.target.kind &&
      annotation.target.id === change.target.id &&
      annotation.target.side === change.target.side,
  );
}

function annotationIsStale(annotation: UiProjectionAnnotation, change: UiProjectionChange): boolean {
  return (
    annotation.targetDigest != null &&
    change.targetDigest != null &&
    annotation.targetDigest !== change.targetDigest
  );
}

function evidenceText(path: string, line: number | null): string {
  return line == null ? path : `${path}:${line}`;
}

function startId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function ChangeTile(props: {
  change: UiProjectionChange;
  selected: boolean;
  notes: number;
  onSelect: () => void;
}) {
  const meta = statusMeta(props.change);
  return (
    <button
      type="button"
      aria-pressed={props.selected}
      className={`flex w-full min-w-0 flex-col gap-1 rounded-md border border-l-2 border-border bg-card p-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        meta.tile
      } ${
        props.selected
          ? "border-primary/50 bg-primary/10"
          : "hover:bg-accent/50"
      }`}
      onClick={props.onSelect}
    >
      <span className="flex min-w-0 items-start gap-1.5">
        <span
          className={`mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded border border-current/20 bg-background font-mono text-[9px] font-semibold ${meta.text}`}
          aria-hidden
        >
          {meta.mark}
        </span>
        <span className="min-w-0 flex-1 break-words text-[11px] font-medium leading-tight text-foreground">
          {props.change.label}
        </span>
        {props.notes > 0 && (
          <span
            className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-border bg-background px-1 py-0.5 text-[9px] font-medium text-muted-foreground"
            title={`${props.notes} note${props.notes === 1 ? "" : "s"}`}
          >
            <Icon name="MessageSquare" className="size-2.5" aria-hidden />
            {props.notes}
          </span>
        )}
      </span>
      <span className="flex min-w-0 items-center gap-1 pl-5 text-[10px] text-muted-foreground">
        <span className="truncate font-mono">{props.change.kind}</span>
        <span>·</span>
        <span className={`shrink-0 ${meta.text}`}>{meta.label}</span>
      </span>
      {props.change.summary != null && props.change.summary.trim().length > 0 && (
        <span className="line-clamp-2 pl-5 text-[10px] leading-snug text-muted-foreground">
          {props.change.summary}
        </span>
      )}
    </button>
  );
}

function ChangeColumns(props: {
  review: UiProjectionReview;
  annotations: readonly UiProjectionAnnotation[];
  selectedChangeId: string | null;
  onSelect: (id: string) => void;
}) {
  const { review } = props;
  const columns =
    review.mode === "current"
      ? [
          {
            key: "entities",
            title: "Entities",
            tone: "text-muted-foreground",
            changes: review.changes.filter((change) => change.kind === "entity"),
          },
          {
            key: "relationships",
            title: "Relationships",
            tone: "text-muted-foreground",
            changes: review.changes.filter((change) => change.kind === "relationship"),
          },
        ]
      : [
          {
            key: "removed",
            title: "Removed",
            tone: "text-destructive",
            changes: review.changes.filter((change) => change.status === "removed"),
          },
          {
            key: "changed",
            title: "Changed",
            tone: "text-amber-600 dark:text-amber-400",
            changes: review.changes.filter(
              (change) =>
                change.status === "modified" ||
                (change.status === "unchanged" && change.correspondence !== "exact") ||
                change.varied,
            ),
          },
          {
            key: "added",
            title: "Added",
            tone: "text-emerald-600 dark:text-emerald-400",
            changes: review.changes.filter((change) => change.status === "added"),
          },
        ];
  const gridClass = review.mode === "current" ? "grid-cols-2" : "grid-cols-3";
  return (
    <div className={`grid min-h-0 flex-1 ${gridClass} gap-1.5`}>
      {columns.map((column) => (
        <section
          key={column.key}
          className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-muted/20"
        >
          <header className="flex shrink-0 items-center justify-between gap-1 border-b border-border bg-muted/50 px-2 py-1.5 text-[10px] font-medium uppercase tracking-wide">
            <span className={`truncate ${column.tone}`}>{column.title}</span>
            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
              {column.changes.length}
            </span>
          </header>
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-1.5">
            {column.changes.length === 0 ? (
              <span className="px-1 py-2 text-center text-[10px] text-muted-foreground">None</span>
            ) : (
              column.changes.map((change) => (
                <ChangeTile
                  key={change.id}
                  change={change}
                  selected={props.selectedChangeId === change.id}
                  notes={annotationsForChange(props.annotations, review.projection.id, change).length}
                  onSelect={() => props.onSelect(change.id)}
                />
              ))
            )}
          </div>
        </section>
      ))}
    </div>
  );
}

function ChangeDetailPane(props: {
  change: UiProjectionChange;
  annotations: UiProjectionAnnotation[];
  saving: boolean;
  draft: string;
  onDraftChange: (value: string) => void;
  onAddNote: () => void;
  onDeleteAnnotation: (id: string) => void;
  onOpenDiff: (path: string) => void;
  loadingDiffPath: string | null;
  onClose: () => void;
}) {
  const { change } = props;
  const meta = statusMeta(change);
  return (
    <section className="flex min-h-0 shrink-0 basis-[42%] flex-col overflow-hidden rounded-lg border border-border bg-card">
      <header className="flex shrink-0 items-start justify-between gap-2 border-b border-border px-2.5 py-2">
        <div className="flex min-w-0 items-start gap-2">
          <span
            className={`mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border border-current/20 bg-background font-mono text-[10px] font-semibold ${meta.text}`}
            aria-hidden
          >
            {meta.mark}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h4 className="break-words text-xs font-semibold leading-snug text-foreground">
                {change.label}
              </h4>
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {change.kind}
              </span>
              <span className={`text-[10px] font-medium ${meta.text}`}>{meta.label}</span>
            </div>
            {change.summary != null && change.summary.trim().length > 0 && (
              <p className="mt-1 text-[11px] leading-snug text-muted-foreground">{change.summary}</p>
            )}
          </div>
        </div>
        <button
          type="button"
          className={`${BTN_GHOST} shrink-0 px-1.5 py-0.5`}
          title="Close details"
          aria-label="Close details"
          onClick={props.onClose}
        >
          <Icon name="X" className="size-3.5" aria-hidden />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-2.5">
        {(change.beforeLabel != null || change.afterLabel != null) && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            {change.beforeLabel != null && (
              <span className="max-w-full truncate rounded bg-muted px-1.5 py-0.5">
                before: {change.beforeLabel}
              </span>
            )}
            {change.afterLabel != null && (
              <span className="max-w-full truncate rounded bg-muted px-1.5 py-0.5">
                after: {change.afterLabel}
              </span>
            )}
          </div>
        )}

        {change.fields.length > 0 && (
          <div className="overflow-hidden rounded-md border border-border">
            <table className="w-full table-fixed text-[11px]">
              <thead className="bg-muted/50 text-muted-foreground">
                <tr>
                  <th className="w-1/4 px-2 py-1 text-left font-medium">Field</th>
                  <th className="px-2 py-1 text-left font-medium">Before</th>
                  <th className="px-2 py-1 text-left font-medium">After</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {change.fields.map((field) => (
                  <tr key={field.path}>
                    <td className="truncate px-2 py-1 font-mono text-foreground" title={field.path}>
                      {field.path.replace(/^\/data\//, "")}
                    </td>
                    <td className="break-words px-2 py-1 font-mono text-muted-foreground">
                      {field.before ?? "—"}
                    </td>
                    <td className="break-words px-2 py-1 font-mono text-foreground">
                      {field.after ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {change.evidence.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              Evidence
            </span>
            <div className="flex flex-wrap gap-1">
              {change.evidence.map((evidence) => {
                const text = evidenceText(evidence.path, evidence.line);
                return (
                  <button
                    key={text}
                    type="button"
                    className="inline-flex max-w-full items-center gap-1 rounded border border-border bg-background px-1.5 py-1 font-mono text-[10px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground disabled:opacity-50"
                    disabled={props.loadingDiffPath === evidence.path}
                    onClick={() => props.onOpenDiff(evidence.path)}
                    title={`Open diff for ${text}`}
                  >
                    <Icon
                      name={props.loadingDiffPath === evidence.path ? "RefreshCw" : "FileDiff"}
                      className={`size-3 shrink-0 ${
                        props.loadingDiffPath === evidence.path ? "animate-spin" : ""
                      }`}
                      aria-hidden
                    />
                    <span className="truncate">{text}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {props.annotations.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              Notes
            </span>
            {props.annotations.map((annotation) => (
              <div
                key={annotation.id}
                className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-2 py-1.5"
              >
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[11px] leading-snug text-foreground">
                  {annotation.note}
                  {annotationIsStale(annotation, change) && (
                    <span className="mt-1 block text-[10px] text-amber-600 dark:text-amber-400">
                      Saved on an earlier version of this item.
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className={`${BTN_GHOST} shrink-0 px-1.5 py-0.5`}
                  title="Delete note"
                  aria-label="Delete note"
                  disabled={props.saving}
                  onClick={() => props.onDeleteAnnotation(annotation.id)}
                >
                  <Icon name="Trash2" className="size-3" aria-hidden />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <textarea
            aria-label={`Note for ${change.label}`}
            rows={2}
            placeholder="What should the agent change or check?"
            className={`${INPUT_BASE} resize-y`}
            value={props.draft}
            onChange={(event) => props.onDraftChange(event.target.value)}
          />
          <div className="flex items-center justify-end">
            <button
              type="button"
              className={BTN_SECONDARY}
              disabled={props.saving || props.draft.trim().length === 0}
              onClick={props.onAddNote}
            >
              <Icon name="Plus" className="size-3.5" aria-hidden />
              <span>Add note</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

function DiffPane(props: {
  diff: UiProjectionDiff;
  onClose: () => void;
}) {
  return (
    <section className="flex min-h-0 shrink-0 basis-[42%] flex-col overflow-hidden rounded-lg border border-border bg-card">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon name="FileDiff" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate font-mono text-[11px] text-foreground">{props.diff.path}</span>
          {props.diff.truncated && <StatusBadge tone="warn">truncated</StatusBadge>}
        </div>
        <button
          type="button"
          className={`${BTN_GHOST} shrink-0 px-1.5 py-0.5`}
          title="Back to details"
          aria-label="Back to details"
          onClick={props.onClose}
        >
          <Icon name="ArrowLeft" className="size-3.5" aria-hidden />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {props.diff.patch.trim().length === 0 ? (
          <p className="px-3 py-4 text-[11px] text-muted-foreground">
            No diff against the selected base for this path.
          </p>
        ) : (
          <Diff patch={props.diff.patch} path={props.diff.path} />
        )}
      </div>
    </section>
  );
}

export function ProjectionsView(props: { threadId: string }) {
  const { threadId } = props;
  const rpc = useRpc<UiContract>();

  const [workspace, setWorkspace] = useState<UiProjectionWorkspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<ProjectionMode>("changes");
  const [baseRef, setBaseRef] = useState("");
  const [trust, setTrust] = useState(false);
  const [review, setReview] = useState<UiProjectionReview | null>(null);
  const [running, setRunning] = useState(false);
  const [selectedChangeId, setSelectedChangeId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);
  const [askingAgent, setAskingAgent] = useState(false);
  const [diff, setDiff] = useState<UiProjectionDiff | null>(null);
  const [loadingDiffPath, setLoadingDiffPath] = useState<string | null>(null);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await rpc.call("projectionsWorkspace", { threadId });
      setWorkspace(result.workspace);
      if (result.workspace.definitions.length > 0) {
        setSelectedId((current) =>
          current != null && result.workspace.definitions.some((entry) => entry.id === current)
            ? current
            : (result.workspace.definitions[0]?.id ?? null),
        );
      } else {
        setSelectedId(null);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [rpc, threadId]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  const selectedDefinition: UiProjectionDefinition | null = useMemo(() => {
    if (workspace == null || selectedId == null) return null;
    return workspace.definitions.find((entry) => entry.id === selectedId) ?? null;
  }, [workspace, selectedId]);

  const resetReview = () => {
    setReview(null);
    setSelectedChangeId(null);
    setDraftNote("");
    setDiff(null);
  };

  const chooseDefinition = (id: string) => {
    if (id === selectedId) return;
    setSelectedId(id);
    resetReview();
    setError(null);
  };

  const chooseMode = (next: ProjectionMode) => {
    if (next === mode) return;
    setMode(next);
    resetReview();
    setError(null);
  };

  const runReview = async () => {
    if (selectedId == null) return;
    setRunning(true);
    setError(null);
    try {
      const result = await rpc.call("projectionsReview", {
        threadId,
        projectionId: selectedId,
        mode,
        ...(baseRef.trim().length > 0 ? { baseRef: baseRef.trim() } : {}),
        trust,
      });
      setReview(result.review);
      setSelectedChangeId(null);
      setDraftNote("");
      setDiff(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setReview(null);
    } finally {
      setRunning(false);
    }
  };

  const setupStarter = async () => {
    setSetupBusy(true);
    setError(null);
    try {
      const result = await rpc.call("projectionsSetup", {
        threadId,
        id: "repository-map",
        title: "Repository map",
      });
      setWorkspace(result.workspace);
      setSelectedId(result.workspace.definitions[0]?.id ?? null);
      resetReview();
      toast.success("Created .projections/repository-map/projection.json");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error(message);
    } finally {
      setSetupBusy(false);
    }
  };

  const askAgent = async (kind: "install" | "setup" | "design") => {
    setAskingAgent(true);
    setError(null);
    try {
      await rpc.call("projectionsAgentPrompt", { threadId, kind });
      toast.success(
        kind === "install"
          ? "Asked the agent to install the Projections CLI"
          : kind === "setup"
            ? "Asked the agent to set up .projections"
            : "Asked the agent to design projections for this repository",
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error(message);
    } finally {
      setAskingAgent(false);
    }
  };

  const saveAnnotations = useCallback(
    async (annotations: UiProjectionAnnotation[]): Promise<UiProjectionAnnotation[]> => {
      const result = await rpc.call("projectionsSaveAnnotations", { threadId, annotations });
      setWorkspace((current) => (current == null ? current : { ...current, annotations: result.annotations }));
      return result.annotations;
    },
    [rpc, threadId],
  );

  const makeAnnotation = (change: UiProjectionChange, note: string): UiProjectionAnnotation | null => {
    if (review == null) return null;
    return {
      id: startId(),
      projectionId: review.projection.id,
      target: change.target,
      targetDigest: change.targetDigest,
      label: change.label,
      note,
      createdAt: new Date().toISOString(),
      range: {
        mode: review.mode,
        baseRef: review.range.baseRef,
        baseCommit: review.range.baseCommit,
        headCommit: review.range.headCommit,
      },
    };
  };

  const addNote = async (change: UiProjectionChange) => {
    const note = draftNote.trim();
    if (note.length === 0 || workspace == null) return;
    const annotation = makeAnnotation(change, note);
    if (annotation == null) return;
    setSaving(true);
    setError(null);
    try {
      await saveAnnotations([...workspace.annotations, annotation]);
      setDraftNote("");
      toast.success("Note saved");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const deleteAnnotation = async (id: string) => {
    if (workspace == null) return;
    setSaving(true);
    setError(null);
    try {
      await saveAnnotations(workspace.annotations.filter((annotation) => annotation.id !== id));
      toast.success("Note deleted");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const openDiff = async (path: string) => {
    setLoadingDiffPath(path);
    setError(null);
    try {
      const result = await rpc.call("projectionsDiff", {
        threadId,
        path,
        mode,
        ...(baseRef.trim().length > 0 ? { baseRef: baseRef.trim() } : {}),
      });
      setDiff(result.diff);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error(message);
    } finally {
      setLoadingDiffPath(null);
    }
  };

  const selectedChange: UiProjectionChange | null = useMemo(() => {
    if (review == null || selectedChangeId == null) return null;
    return review.changes.find((change) => change.id === selectedChangeId) ?? null;
  }, [review, selectedChangeId]);

  const selectedAnnotations = useMemo(() => {
    if (review == null || selectedChange == null || workspace == null) return [];
    return annotationsForChange(workspace.annotations, review.projection.id, selectedChange);
  }, [review, selectedChange, workspace]);

  const placedNotes = useMemo(() => {
    if (review == null || workspace == null) return 0;
    const seen = new Set<string>();
    for (const change of review.changes) {
      for (const annotation of annotationsForChange(workspace.annotations, review.projection.id, change)) {
        seen.add(annotation.id);
      }
    }
    return seen.size;
  }, [review, workspace]);

  const sendFeedback = async () => {
    if (review == null || workspace == null) return;
    setSending(true);
    setError(null);
    try {
      let annotations = workspace.annotations;
      if (selectedChange != null && draftNote.trim().length > 0) {
        const annotation = makeAnnotation(selectedChange, draftNote.trim());
        if (annotation != null) {
          annotations = await saveAnnotations([...annotations, annotation]);
          setDraftNote("");
        }
      }
      const seen = new Set<string>();
      const items = [];
      for (const change of review.changes) {
        for (const annotation of annotationsForChange(annotations, review.projection.id, change)) {
          if (seen.has(annotation.id)) continue;
          seen.add(annotation.id);
          items.push({
            label: change.label,
            kind: change.kind,
            status: statusMeta(change).label,
            summary: change.summary ?? null,
            note: annotation.note,
            target: change.target,
            evidence: change.evidence.map((entry) => evidenceText(entry.path, entry.line)),
          });
        }
      }
      if (items.length === 0) {
        toast.error("Add a note before sending feedback.");
        return;
      }
      await rpc.call("projectionsSendFeedback", {
        threadId,
        projectionId: review.projection.id,
        projectionTitle: review.projection.title,
        rangeLabel: rangeLabelOf(review),
        items: items.slice(0, 100),
      });
      toast.success(`Sent ${items.length} note${items.length === 1 ? "" : "s"} to the agent`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error(message);
    } finally {
      setSending(false);
    }
  };

  const cliMissing = workspace != null && !workspace.cli.installed;
  const noDefinitions = workspace != null && workspace.definitions.length === 0;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 text-sm text-foreground">
      <header className="flex shrink-0 flex-col gap-2">
        <div className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Icon name="Network" fallback="GitBranch" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground">Projections</h2>
              {workspace != null && (
                <p className="truncate text-[11px] text-muted-foreground">
                  <span className="font-mono">{workspace.repository ?? workspace.root.split("/").pop() ?? "checkout"}</span>
                  {workspace.branch != null && (
                    <>
                      <span className="mx-1">·</span>
                      <span className="font-mono">{workspace.branch}</span>
                    </>
                  )}
                  <span className="mx-1">·</span>
                  <span className="font-mono">{workspace.definitionDirectory ?? ".projections"}</span>
                </p>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {workspace != null &&
              (workspace.cli.installed ? (
                <StatusBadge tone="ok" icon="Check">
                  {workspace.cli.version != null ? `CLI ${workspace.cli.version}` : "CLI ready"}
                </StatusBadge>
              ) : (
                <StatusBadge tone="warn" icon="AlertCircle">
                  CLI missing
                </StatusBadge>
              ))}
            <button
              type="button"
              className={`${BTN_SECONDARY} shrink-0 px-2 py-1`}
              title="Refresh projections and annotations"
              aria-label="Refresh projections"
              disabled={loading}
              onClick={() => void loadWorkspace()}
            >
              <Icon name="RefreshCw" className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden />
            </button>
          </div>
        </div>
      </header>

      {error != null && (
        <div
          role="alert"
          className="flex shrink-0 items-start gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <Icon name="AlertCircle" className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      {loading && workspace == null ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <div className="h-20 animate-pulse rounded-lg border border-border bg-muted/30" />
          <div className="min-h-0 flex-1 animate-pulse rounded-lg border border-border bg-muted/30" />
        </div>
      ) : workspace == null ? null : noDefinitions ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          <section className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
            <div className="flex items-center gap-2">
              <Icon name="FolderTree" fallback="Folder" className="size-4 text-muted-foreground" aria-hidden />
              <h3 className="text-xs font-semibold text-foreground">No projections in this repository yet</h3>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Projections map a codebase&apos;s structure—dependencies, schemas, workflows, files—and show how a
              change reshapes it. This panel reads definitions from{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono">.projections/</code> (or an existing{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono">.github/projections/</code>) and compares
              with Git, so it works the same on GitHub and GitLab.
            </p>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={setupBusy}
                onClick={() => void setupStarter()}
              >
                <Icon name="Plus" className="size-3.5" aria-hidden />
                <span>{setupBusy ? "Creating…" : "Create starter projection"}</span>
              </button>
              <button
                type="button"
                className={BTN_SECONDARY}
                disabled={askingAgent}
                onClick={() => void askAgent("design")}
              >
                <Icon name="Sparkles" fallback="Wand2" className="size-3.5" aria-hidden />
                <span>{askingAgent ? "Asking…" : "Ask agent to design projections"}</span>
              </button>
            </div>
            <p className="text-[11px] leading-snug text-muted-foreground">
              The starter writes{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono">
                .projections/repository-map/projection.json
              </code>{" "}
              with a built-in extractor that needs no repository code. Designing custom projections sends a
              prompt to this thread&apos;s agent.
            </p>
          </section>

          {cliMissing && (
            <section className="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
              <div className="flex items-center gap-2 text-xs font-medium text-amber-700 dark:text-amber-400">
                <Icon name="AlertCircle" className="size-3.5" aria-hidden />
                <span>Projections CLI is not installed on this host</span>
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground">
                Definitions and annotations are still saved, but extraction and comparison need the{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono">projections</code> CLI on the machine
                that holds this checkout.
              </p>
              <div>
                <button
                  type="button"
                  className={BTN_SECONDARY}
                  disabled={askingAgent}
                  onClick={() => void askAgent("install")}
                >
                  <Icon name="Download" className="size-3.5" aria-hidden />
                  <span>{askingAgent ? "Asking…" : "Ask agent to install it"}</span>
                </button>
              </div>
            </section>
          )}

          {workspace.invalidDefinitions.length > 0 && (
            <section className="flex flex-col gap-1.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
              <span className="text-xs font-medium text-destructive">Invalid projection definitions</span>
              {workspace.invalidDefinitions.map((entry) => (
                <div key={entry.path} className="text-[11px] text-destructive">
                  <span className="font-mono">{entry.path}</span>: {entry.error}
                </div>
              ))}
            </section>
          )}
        </div>
      ) : (
        <>
          <div className="flex shrink-0 flex-col gap-2">
            <div className="flex flex-wrap gap-1.5">
              {workspace.definitions.map((definition) => {
                const active = definition.id === selectedId;
                return (
                  <button
                    key={definition.id}
                    type="button"
                    aria-pressed={active}
                    className={`flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      active
                        ? "border-primary/50 bg-primary/10 text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                    onClick={() => chooseDefinition(definition.id)}
                  >
                    <span className="truncate font-medium">{definition.title}</span>
                    <span className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {definition.renderer}
                    </span>
                  </button>
                );
              })}
            </div>

            {workspace.invalidDefinitions.length > 0 && (
              <div className="flex flex-col gap-1 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-[11px] text-destructive">
                {workspace.invalidDefinitions.map((entry) => (
                  <span key={entry.path}>
                    <span className="font-mono">{entry.path}</span>: {entry.error}
                  </span>
                ))}
              </div>
            )}

            <section className="flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <div role="tablist" aria-label="Projection range" className="inline-flex rounded-lg bg-muted p-0.5">
                  {(
                    [
                      ["changes", "Unpublished changes"],
                      ["current", "Current tree"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={mode === key}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        mode === key
                          ? "bg-background text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                      onClick={() => chooseMode(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className={`${BTN_PRIMARY} ml-auto`}
                  disabled={running || selectedDefinition == null || cliMissing}
                  onClick={() => void runReview()}
                >
                  <Icon
                    name={running ? "RefreshCw" : "Play"}
                    className={`size-3.5 ${running ? "animate-spin" : ""}`}
                    aria-hidden
                  />
                  <span>{running ? "Projecting…" : review == null ? "Run" : "Run again"}</span>
                </button>
              </div>

              {mode === "changes" && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span className="shrink-0">Base</span>
                      <input
                        aria-label="Base revision"
                        className={`${INPUT_BASE} min-w-0 flex-1 py-1 font-mono text-[11px]`}
                        placeholder={workspace.baseLabel}
                        value={baseRef}
                        onChange={(event) => setBaseRef(event.target.value)}
                      />
                    </label>
                  </div>
                  <p className="text-[10px] leading-snug text-muted-foreground">
                    No commit needed: compares the base merge-base with the working tree, including branch
                    commits, uncommitted edits, and untracked files.
                  </p>
                </>
              )}

              <label className="flex items-start gap-2 text-[11px] text-muted-foreground">
                <input
                  type="checkbox"
                  className="mt-0.5 size-3.5 shrink-0"
                  checked={trust}
                  onChange={(event) => setTrust(event.target.checked)}
                />
                <span>
                  Allow repository extractors (<code className="rounded bg-muted px-1 py-0.5 font-mono">--trust</code>
                  ). Custom extractors run code from this checkout; leave off unless you reviewed it.
                </span>
              </label>
              {selectedDefinition != null && selectedDefinition.needsTrust && !trust && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400">
                  {selectedDefinition.id} uses a custom extractor and needs this enabled.
                </p>
              )}
            </section>

            {cliMissing && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-400">
                <span>Projections CLI is not installed on this host. Definitions and notes are still saved.</span>
                <button
                  type="button"
                  className={BTN_SECONDARY}
                  disabled={askingAgent}
                  onClick={() => void askAgent("install")}
                >
                  <Icon name="Download" className="size-3" aria-hidden />
                  <span>{askingAgent ? "Asking…" : "Ask agent to install"}</span>
                </button>
              </div>
            )}
          </div>

          {review == null ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-muted/20 px-4 py-8 text-center">
              <Icon name="GitCompare" className="size-6 text-muted-foreground" aria-hidden />
              <div className="flex flex-col gap-1">
                <p className="text-xs font-medium text-foreground">
                  {selectedDefinition?.title ?? "Select a projection"}
                </p>
                <p className="max-w-sm text-[11px] text-muted-foreground">
                  {mode === "changes"
                    ? "Run to compare the base with the working tree. The board fills the pane; select an item to inspect fields, open its diff, or add a note for the agent."
                    : "Run to extract the current working tree and inspect its entities and relationships."}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <section className="flex shrink-0 flex-col gap-1.5 rounded-lg border border-border bg-card px-2.5 py-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <h3 className="truncate text-xs font-semibold text-foreground">
                      {review.projection.title}
                    </h3>
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {review.projection.renderer}
                    </span>
                  </div>
                  <span className="text-[10px] text-muted-foreground">{rangeLabelOf(review)}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {review.mode === "changes" ? (
                    <>
                      {review.counts.added > 0 && (
                        <StatusBadge tone="ok">{`+${review.counts.added} added`}</StatusBadge>
                      )}
                      {review.counts.removed > 0 && (
                        <StatusBadge tone="bad">{`−${review.counts.removed} removed`}</StatusBadge>
                      )}
                      {review.counts.modified > 0 && (
                        <StatusBadge tone="warn">{`~${review.counts.modified} changed`}</StatusBadge>
                      )}
                      {review.counts.renamed > 0 && (
                        <StatusBadge tone="merged">{`${review.counts.renamed} renamed`}</StatusBadge>
                      )}
                      {review.counts.varied > 0 && (
                        <StatusBadge tone="muted">{`≈${review.counts.varied} varied`}</StatusBadge>
                      )}
                      {review.status === "unchanged" && (
                        <StatusBadge tone="muted">No structural changes</StatusBadge>
                      )}
                    </>
                  ) : (
                    <StatusBadge tone="muted">{`${review.counts.present} items in working tree`}</StatusBadge>
                  )}
                  {review.truncated && (
                    <StatusBadge tone="warn">
                      {`Showing ${review.changes.length} of ${review.totalChanges}`}
                    </StatusBadge>
                  )}
                </div>
                {review.notices.length > 0 && (
                  <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/30 px-2 py-1.5 text-[10px] text-muted-foreground">
                    {review.notices.map((notice, index) => (
                      <span key={`${index}-${notice}`}>{notice}</span>
                    ))}
                  </div>
                )}
              </section>

              <ChangeColumns
                review={review}
                annotations={workspace.annotations}
                selectedChangeId={selectedChangeId}
                onSelect={(id) => {
                  setSelectedChangeId(id);
                  setDraftNote("");
                  setDiff(null);
                }}
              />

              {diff != null ? (
                <DiffPane diff={diff} onClose={() => setDiff(null)} />
              ) : selectedChange != null ? (
                <ChangeDetailPane
                  change={selectedChange}
                  annotations={selectedAnnotations}
                  saving={saving}
                  draft={draftNote}
                  onDraftChange={setDraftNote}
                  onAddNote={() => void addNote(selectedChange)}
                  onDeleteAnnotation={(id) => void deleteAnnotation(id)}
                  onOpenDiff={(path) => void openDiff(path)}
                  loadingDiffPath={loadingDiffPath}
                  onClose={() => {
                    setSelectedChangeId(null);
                    setDraftNote("");
                    setDiff(null);
                  }}
                />
              ) : (
                <div className="shrink-0 rounded-lg border border-dashed border-border bg-muted/20 px-3 py-2 text-center text-[11px] text-muted-foreground">
                  Select a card above to inspect fields, open a diff, or add a note.
                </div>
              )}

              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2">
                <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Icon name="MessageSquare" className="size-3.5 shrink-0" aria-hidden />
                  <span>
                    {placedNotes} {placedNotes === 1 ? "note" : "notes"} on this projection
                  </span>
                </div>
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  disabled={
                    sending ||
                    saving ||
                    (placedNotes === 0 && !(selectedChange != null && draftNote.trim().length > 0))
                  }
                  onClick={() => void sendFeedback()}
                >
                  <Icon
                    name={sending ? "RefreshCw" : "Send"}
                    className={`size-3.5 ${sending ? "animate-spin" : ""}`}
                    aria-hidden
                  />
                  <span>{sending ? "Sending…" : "Send to agent"}</span>
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
