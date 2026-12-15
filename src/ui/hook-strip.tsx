// Compact pre-commit hook strip for the git action bar: status per hook, a
// per-hook run button, a run-all button, and expandable output tails.
import { useEffect, useRef, useState } from "react";
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import type { UiHookDefinition, UiHookResult } from "../../ui-contract.js";

export interface HookViewState {
  readonly hookId: string;
  readonly status: "running" | UiHookResult["status"];
  readonly durationMs?: number;
  readonly summary?: string;
  readonly outputTail?: string;
  readonly filesChanged?: readonly string[];
}

function formatHookDuration(durationMs: number): string {
  if (durationMs < 10_000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.round(durationMs / 1000)}s`;
}

function chipClass(state: HookViewState | undefined, running: boolean): string {
  if (running || state?.status === "running") {
    return "border-border bg-muted/70 text-foreground";
  }
  if (state?.status === "pass") {
    return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  }
  if (state?.status === "fixed") {
    return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  }
  if (state?.status === "fail") {
    return "border-destructive/35 bg-destructive/10 text-destructive";
  }
  return "border-border bg-background text-muted-foreground hover:bg-accent hover:text-accent-foreground";
}

function CopyOutputButton(props: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(props.text);
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <button
      type="button"
      title="Copy output"
      aria-label="Copy hook output"
      onClick={() => void copy()}
      className="shrink-0 underline decoration-border underline-offset-2 hover:text-foreground"
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function HookStatusIcon(props: { state: HookViewState | undefined; running: boolean }) {
  if (props.running || props.state?.status === "running") {
    return <Icon name="RefreshCw" className="size-3 shrink-0 animate-spin text-primary" aria-hidden />;
  }
  if (props.state?.status === "pass") {
    return <Icon name="Check" className="size-3 shrink-0" aria-hidden />;
  }
  if (props.state?.status === "fixed") {
    return <Icon name="Check" className="size-3 shrink-0" aria-hidden />;
  }
  if (props.state?.status === "fail") {
    return <Icon name="AlertCircle" className="size-3 shrink-0" aria-hidden />;
  }
  return <span className="size-1.5 shrink-0 rounded-full bg-current opacity-50" aria-hidden />;
}

export function HookStrip(props: {
  hooks: readonly UiHookDefinition[];
  states: Readonly<Record<string, HookViewState>>;
  runningHookId: string | null;
  busy: boolean;
  expanded: Readonly<Record<string, boolean>>;
  sendingHookId: string | null;
  onToggle: (hookId: string) => void;
  onRun: (hook: UiHookDefinition) => void;
  onRunAll: () => void;
  onSendToAgent: (hook: UiHookDefinition) => void;
}) {
  if (props.hooks.length === 0) return null;
  return (
    <section aria-label="Pre-commit hooks" className="flex flex-col gap-1.5 border-t border-border pt-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          Hooks
        </span>
        {props.hooks.map((hook) => {
          const state = props.states[hook.id];
          const running = props.runningHookId === hook.id || state?.status === "running";
          const expanded = props.expanded[hook.id] ?? state?.status === "fail";
          const canExpand =
            state != null &&
            state.status !== "running" &&
            ((state.outputTail ?? "").length > 0 || state.status === "fail");
          const title =
            state == null
              ? `Run ${hook.name}`
              : `${hook.name}: ${state.status}${state.summary != null ? ` — ${state.summary}` : ""}`;
          return (
            <div
              key={hook.id}
              className={`inline-flex items-center overflow-hidden rounded-md border text-[11px] ${chipClass(state, running)}`}
            >
              <button
                type="button"
                disabled={props.busy}
                title={title}
                onClick={() => props.onRun(hook)}
                className="inline-flex max-w-52 items-center gap-1.5 px-2 py-1 font-medium disabled:cursor-not-allowed disabled:opacity-60"
              >
                <HookStatusIcon state={state} running={running} />
                <span className="truncate">{hook.name}</span>
                {state != null && state.status !== "running" && state.durationMs != null && (
                  <span className="shrink-0 font-mono text-[10px] tabular-nums opacity-75">
                    {formatHookDuration(state.durationMs)}
                  </span>
                )}
              </button>
              {canExpand && (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-label={`${expanded ? "Hide" : "Show"} ${hook.name} output`}
                  title={`${expanded ? "Hide" : "Show"} output`}
                  onClick={() => props.onToggle(hook.id)}
                  className="border-l border-border px-1.5 py-1 text-[10px] opacity-75 hover:opacity-100"
                >
                  {expanded ? "Hide" : "Output"}
                </button>
              )}
            </div>
          );
        })}
        <button
          type="button"
          disabled={props.busy}
          onClick={props.onRunAll}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-60"
        >
          Run all
        </button>
      </div>

      {props.hooks.map((hook) => {
        const state = props.states[hook.id];
        if (state == null || state.status === "running") return null;
        const output = state.outputTail ?? "";
        if (output.length === 0 && state.status !== "fail") return null;
        const displayOutput = output.length > 0 ? output : (state.summary ?? "");
        const expanded = props.expanded[hook.id] ?? state.status === "fail";
        if (!expanded) return null;
        return (
          <div
            key={`${hook.id}-output`}
            className="overflow-hidden rounded-md border border-border bg-muted/30"
          >
            <div className="flex items-center justify-between gap-2 px-2 py-1 text-[10px] text-muted-foreground">
              <span className="truncate">
                <span className="font-medium text-foreground">{hook.name}</span>
                {state.summary != null && state.summary.length > 0 ? ` · ${state.summary}` : ""}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                {state.status === "fail" && (
                  <button
                    type="button"
                    disabled={props.sendingHookId != null}
                    title="Send this hook failure to the thread agent"
                    onClick={() => props.onSendToAgent(hook)}
                    className="shrink-0 underline decoration-border underline-offset-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {props.sendingHookId === hook.id ? "Sending…" : "Send to agent"}
                  </button>
                )}
                <CopyOutputButton text={displayOutput} />
                <button
                  type="button"
                  className="shrink-0 underline decoration-border underline-offset-2 hover:text-foreground"
                  onClick={() => props.onToggle(hook.id)}
                >
                  Hide
                </button>
              </div>
            </div>
            <pre className="max-h-40 overflow-auto border-t border-border bg-background px-2 py-1.5 font-mono text-[10px] leading-relaxed whitespace-pre-wrap text-foreground">
              {displayOutput.length > 0 ? displayOutput : "No output captured."}
            </pre>
          </div>
        );
      })}
    </section>
  );
}
