// Files tab: splits a unified diff per file with +/- counts, renders a T3-style
// file change list, and steps through individual files in BB's native Diff view.
import { useEffect, useMemo, useState } from "react";
import {
  experimental_Diff as Diff,
  experimental_Icon as Icon,
  type DiffViewMode,
} from "@get-bb/plugin-sdk/app";
import type { UiDetail } from "../../ui-contract.js";
import { BTN_SECONDARY, DiffStatCounts } from "./shared.js";

export interface DiffFile {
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

export function FilesTab(props: { detail: UiDetail; loadingDiff: boolean; onRequestDiff: () => void }) {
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
