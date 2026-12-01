// Persistent cross-thread repository memory backed by bb.storage.kv, merged
// with repositories discovered from BB projects so users can pick any repo
// they've contributed to or configured from a dropdown (and reference them
// with `#` mentions even outside that repo's thread).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { HostRunner, resolveHostId } from "./exec.js";
import { resolveTargetFromRemoteUrl } from "./resolve.js";
import { GitHubAuth, GitLabAuth } from "./service.js";
import type { ProviderKind, RepoTarget } from "./types.js";

const KV_KEY = "known-repositories-v1";
const MAX_STORED_REPOS = 100;
const PROJECT_CACHE_TTL_MS = 60_000;

const storedRepoSchema = z.object({
  provider: z.enum(["github", "gitlab"]),
  host: z.string().nullable(),
  repository: z.string().min(1).max(200),
  lastUsedAt: z.number(),
  contributedAt: z.number().nullable(),
  useCount: z.number().int().min(0),
});

const storedRepoListSchema = z.array(storedRepoSchema);

export type StoredRepoRecord = z.infer<typeof storedRepoSchema>;

export interface RememberedRepo {
  readonly provider: ProviderKind;
  readonly host: string | null;
  readonly repository: string;
  readonly lastUsedAt: number;
  readonly contributedAt: number | null;
  readonly useCount: number;
  readonly source: "contributed" | "recent" | "project";
  readonly projectName: string | null;
}

/** Normalize default cloud hosts (`github.com`, `gitlab.com`) to `null` so keys never duplicate. */
export function normalizeHost(provider: ProviderKind, host: string | null | undefined): string | null {
  const trimmed = host?.trim().toLowerCase() ?? "";
  if (trimmed.length === 0) return null;
  if (provider === "github" && trimmed === "github.com") return null;
  if (provider === "gitlab" && trimmed === "gitlab.com") return null;
  return trimmed;
}

export function normalizeTarget(target: RepoTarget): RepoTarget {
  return {
    provider: target.provider,
    host: normalizeHost(target.provider, target.host),
    repository: target.repository.trim().replace(/\.git$/, ""),
  };
}

export function repoIdentityKey(target: {
  provider: ProviderKind;
  host?: string | null;
  repository: string;
}): string {
  const host = normalizeHost(target.provider, target.host);
  const repo = target.repository.trim().replace(/\.git$/, "").toLowerCase();
  return `${target.provider}|${host ?? ""}|${repo}`;
}

interface DiscoveredProjectRepo {
  readonly target: RepoTarget;
  readonly projectName: string;
  readonly createdAt: number;
}

export class RepoHistoryStore {
  private records: Map<string, StoredRepoRecord> | null = null;
  private loadPromise: Promise<Map<string, StoredRepoRecord>> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private projectCache: { items: DiscoveredProjectRepo[]; expiresAt: number } | null = null;

  constructor(
    private readonly bb: BbPluginApi,
    private readonly getCliPaths: () => Promise<Partial<Record<"gh" | "glab", string>>>,
  ) {}

  private async load(): Promise<Map<string, StoredRepoRecord>> {
    if (this.records !== null) return this.records;
    if (this.loadPromise !== null) return await this.loadPromise;
    this.loadPromise = (async () => {
      const map = new Map<string, StoredRepoRecord>();
      try {
        const raw = await this.bb.storage.kv.get<unknown>(KV_KEY);
        const parsed = storedRepoListSchema.safeParse(raw);
        if (parsed.success) {
          for (const entry of parsed.data) {
            const normalizedHost = normalizeHost(entry.provider, entry.host);
            const normalizedRepo = entry.repository.trim().replace(/\.git$/, "");
            if (normalizedRepo.length === 0) continue;
            const key = repoIdentityKey({
              provider: entry.provider,
              host: normalizedHost,
              repository: normalizedRepo,
            });
            const existing = map.get(key);
            if (existing === undefined || entry.lastUsedAt > existing.lastUsedAt) {
              map.set(key, {
                provider: entry.provider,
                host: normalizedHost,
                repository: normalizedRepo,
                lastUsedAt: entry.lastUsedAt,
                contributedAt:
                  existing?.contributedAt != null || entry.contributedAt != null
                    ? Math.max(existing?.contributedAt ?? 0, entry.contributedAt ?? 0)
                    : null,
                useCount: Math.max(existing?.useCount ?? 0, entry.useCount),
              });
            }
          }
        }
      } catch {
        // Unreadable or empty KV: start fresh.
      }
      this.records = map;
      return map;
    })().finally(() => {
      this.loadPromise = null;
    });
    return await this.loadPromise;
  }

  private schedulePersist(): Promise<void> {
    this.writeChain = this.writeChain
      .then(async () => {
        if (this.records === null) return;
        const sorted = [...this.records.values()]
          .sort((a, b) => {
            const aTime = Math.max(a.contributedAt ?? 0, a.lastUsedAt);
            const bTime = Math.max(b.contributedAt ?? 0, b.lastUsedAt);
            return bTime - aTime;
          })
          .slice(0, MAX_STORED_REPOS);
        if (sorted.length < this.records.size) {
          this.records = new Map(sorted.map((entry) => [repoIdentityKey(entry), entry]));
        }
        await this.bb.storage.kv.set(KV_KEY, sorted);
      })
      .catch((error) => {
        this.bb.log.warn(
          `merge-requests: could not persist repository history: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    return this.writeChain;
  }

  /** Record a repository that was viewed, detected, or contributed to across any thread. */
  async record(
    target: RepoTarget,
    options: { contributed?: boolean; now?: number } = {},
  ): Promise<void> {
    const normalized = normalizeTarget(target);
    if (normalized.repository.length === 0) return;
    const map = await this.load();
    const key = repoIdentityKey(normalized);
    const now = options.now ?? Date.now();
    const existing = map.get(key);
    const next: StoredRepoRecord = {
      provider: normalized.provider,
      host: normalized.host,
      repository: normalized.repository,
      lastUsedAt: Math.max(existing?.lastUsedAt ?? 0, now),
      contributedAt: options.contributed
        ? Math.max(existing?.contributedAt ?? 0, now)
        : (existing?.contributedAt ?? null),
      useCount: (existing?.useCount ?? 0) + 1,
    };
    map.set(key, next);
    await this.schedulePersist();
  }

  /** Remove a remembered repository from KV history. */
  async forget(target: {
    provider: ProviderKind;
    host?: string | null;
    repository: string;
  }): Promise<boolean> {
    const map = await this.load();
    const key = repoIdentityKey(target);
    const removed = map.delete(key);
    if (removed) await this.schedulePersist();
    return removed;
  }

  /** Discover GitHub/GitLab repositories configured on BB projects (cached 60s). */
  private async discoverProjectRepos(): Promise<DiscoveredProjectRepo[]> {
    const now = Date.now();
    if (this.projectCache !== null && this.projectCache.expiresAt > now) {
      return this.projectCache.items;
    }
    const items: DiscoveredProjectRepo[] = [];
    try {
      const projects = await this.bb.sdk.projects.list();
      let cliHostsPromise: Promise<{ gh: string[]; glab: string[] }> | null = null;
      const getCliHosts = () => {
        if (cliHostsPromise !== null) return cliHostsPromise;
        cliHostsPromise = (async () => {
          try {
            const hostId = await resolveHostId(this.bb, null);
            const runner = new HostRunner(this.bb, hostId, await this.getCliPaths());
            const [gh, glab] = await Promise.all([
              GitHubAuth.hosts(runner)
                .then((rows) => rows.map((row) => row.host))
                .catch(() => []),
              GitLabAuth.hosts(runner)
                .then((rows) => rows.map((row) => row.host))
                .catch(() => []),
            ]);
            return { gh, glab };
          } catch {
            return { gh: [], glab: [] };
          }
        })();
        return cliHostsPromise;
      };

      const deps = {
        ghHosts: async () => (await getCliHosts()).gh,
        glabHosts: async () => (await getCliHosts()).glab,
      };

      const seen = new Set<string>();
      for (const project of projects) {
        const remote = project.gitRemoteUrl?.trim();
        if (remote == null || remote.length === 0) continue;
        try {
          const target = normalizeTarget(await resolveTargetFromRemoteUrl(remote, deps));
          const key = repoIdentityKey(target);
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({
            target,
            projectName: project.name,
            createdAt: project.createdAt,
          });
        } catch {
          // Non-GitHub/GitLab remote: ignore.
        }
      }
    } catch {
      // Projects listing unavailable in minimal test harnesses.
    }
    this.projectCache = { items, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS };
    return items;
  }

  /**
   * Return all remembered repositories merged with BB project repos:
   * contributed first (most recent), then recently browsed/detected, then
   * configured BB projects alphabetically.
   */
  async listAll(options: { includeProjects?: boolean } = {}): Promise<RememberedRepo[]> {
    const map = await this.load();
    const projects = options.includeProjects === false ? [] : await this.discoverProjectRepos();
    const merged = new Map<string, RememberedRepo>();

    for (const [key, entry] of map) {
      merged.set(key, {
        provider: entry.provider,
        host: entry.host,
        repository: entry.repository,
        lastUsedAt: entry.lastUsedAt,
        contributedAt: entry.contributedAt,
        useCount: entry.useCount,
        source: entry.contributedAt != null ? "contributed" : "recent",
        projectName: null,
      });
    }

    for (const proj of projects) {
      const key = repoIdentityKey(proj.target);
      const existing = merged.get(key);
      if (existing !== undefined) {
        merged.set(key, { ...existing, projectName: proj.projectName });
      } else {
        merged.set(key, {
          provider: proj.target.provider,
          host: proj.target.host,
          repository: proj.target.repository,
          lastUsedAt: proj.createdAt,
          contributedAt: null,
          useCount: 0,
          source: "project",
          projectName: proj.projectName,
        });
      }
    }

    const rank = (source: RememberedRepo["source"]): number =>
      source === "contributed" ? 0 : source === "recent" ? 1 : 2;

    return [...merged.values()].sort((a, b) => {
      const rankDiff = rank(a.source) - rank(b.source);
      if (rankDiff !== 0) return rankDiff;
      if (a.source === "contributed" && b.source === "contributed") {
        const contribDiff = (b.contributedAt ?? 0) - (a.contributedAt ?? 0);
        if (contribDiff !== 0) return contribDiff;
      }
      if (a.source !== "project") {
        const usedDiff = b.lastUsedAt - a.lastUsedAt;
        if (usedDiff !== 0) return usedDiff;
      }
      return a.repository.localeCompare(b.repository);
    });
  }

  /** Fast helper returning top remembered RepoTargets for cross-repo `#` mentions. */
  async recentTargets(limit = 5): Promise<RepoTarget[]> {
    const all = await this.listAll({ includeProjects: true });
    return all.slice(0, limit).map((entry) => ({
      provider: entry.provider,
      host: entry.host,
      repository: entry.repository,
    }));
  }

  clearMemoryCache(): void {
    this.records = null;
    this.loadPromise = null;
    this.projectCache = null;
  }
}
