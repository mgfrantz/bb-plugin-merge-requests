// Searchable, keyboard-navigable repository combobox grouping the current
// thread checkout, contributed/recent repos across all threads, BB projects,
// and freeform owner/name or URL entry.
import { useEffect, useMemo, useRef, useState } from "react";
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import type { UiRememberedRepo } from "../../ui-contract.js";
import {
  INPUT_BASE,
  formatRelativeTime,
  normalizeSelectionHost,
  repoKeyOf,
  type ProviderKind,
  type RepoSelection,
} from "./shared.js";

interface PickerOption {
  readonly key: string;
  readonly group: "current" | "contributed" | "recent" | "project" | "custom";
  readonly selection: RepoSelection;
  readonly label: string;
  readonly meta: string | null;
  readonly repo?: UiRememberedRepo;
}

export function parseCustomRepoInput(raw: string, fallbackProvider: ProviderKind): RepoSelection | null {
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

export function RepoPicker(props: {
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
