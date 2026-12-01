// Composer `#` mention provider for GitHub pull requests and GitLab merge
// requests. Resolves the current thread's or project's repository, serves fast
// cached search results inside BB's 2-second mention time-box, and expands a
// chosen mention into rich agent-only context at send time.
import type {
  BbPluginApi,
  PluginMentionItem,
  PluginMentionSearchContext,
} from "@get-bb/plugin-sdk";
import { resolveHostId } from "./exec.js";
import { detailText } from "./format.js";
import { repoIdentityKey, type RepoHistoryStore } from "./repo-history.js";
import { MrService, type DetectedRepo } from "./service.js";
import type { CrDetail, CrMentionCandidate, CrSummary, ProviderKind, RepoTarget } from "./types.js";

const TARGET_HIT_TTL_MS = 60_000;
const TARGET_MISS_TTL_MS = 5_000;
const LIST_FRESH_TTL_MS = 30_000;
const LIST_STALE_TTL_MS = 5 * 60_000;
const SINGLE_HIT_TTL_MS = 60_000;
const SINGLE_MISS_TTL_MS = 15_000;
const MENTION_LIST_LIMIT = 50;
const MENTION_RESULT_LIMIT = 15;
const MENTION_FETCH_TIMEOUT_MS = 8_000;
const MENTION_SINGLE_TIMEOUT_MS = 1_500;

export interface MentionItemRef {
  readonly provider: ProviderKind;
  readonly host: string | null;
  readonly repository: string;
  readonly number: number;
  readonly hostId: string | null;
}

/**
 * Encode a change request reference into a wire-safe mention `itemId` (no `:`
 * characters, so it stays unambiguous under BB's `<providerId>:<itemId>` key).
 */
export function encodeMentionItemId(ref: MentionItemRef): string {
  return [
    "v1",
    ref.provider,
    encodeURIComponent(ref.host ?? ""),
    encodeURIComponent(ref.repository),
    String(ref.number),
    encodeURIComponent(ref.hostId ?? ""),
  ].join("|");
}

/** Strictly validate and decode a mention `itemId` back into a typed target. */
export function decodeMentionItemId(itemId: string): MentionItemRef | null {
  const parts = itemId.split("|");
  if (parts.length !== 6 || parts[0] !== "v1") return null;
  const provider = parts[1];
  if (provider !== "github" && provider !== "gitlab") return null;
  let hostRaw: string;
  let repository: string;
  let hostIdRaw: string;
  try {
    hostRaw = decodeURIComponent(parts[2] ?? "").trim();
    repository = decodeURIComponent(parts[3] ?? "").trim();
    hostIdRaw = decodeURIComponent(parts[5] ?? "").trim();
  } catch {
    return null;
  }
  const number = Number(parts[4]);
  if (repository.length === 0 || repository.length > 200) return null;
  if (hostRaw.length > 200 || hostIdRaw.length > 128) return null;
  if (!Number.isInteger(number) || number < 1) return null;
  return {
    provider,
    host: hostRaw.length > 0 ? hostRaw : null,
    repository,
    number,
    hostId: hostIdRaw.length > 0 ? hostIdRaw : null,
  };
}

function truncate(text: string, max: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function compareUpdatedDesc(a: CrMentionCandidate, b: CrMentionCandidate): number {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
  return b.number - a.number;
}

/**
 * Filter and rank PR/MR candidates against the text typed after `#`.
 * Empty queries surface open items first (most recently updated), followed by
 * recently merged/closed items so e.g. `#2` is immediately selectable.
 */
export function rankAndFilterCandidates(
  candidates: readonly CrMentionCandidate[],
  rawQuery: string,
  limit = MENTION_RESULT_LIMIT,
): CrMentionCandidate[] {
  const normalized = rawQuery.trim().replace(/^[#!]+/, "").toLowerCase();
  if (normalized.length === 0) {
    return [...candidates]
      .sort((a, b) => {
        const openDiff = Number(b.state === "open") - Number(a.state === "open");
        if (openDiff !== 0) return openDiff;
        return compareUpdatedDesc(a, b);
      })
      .slice(0, limit);
  }

  const tokens = normalized.split(/\s+/).filter((token) => token.length > 0);
  const scored: { candidate: CrMentionCandidate; score: number }[] = [];

  for (const candidate of candidates) {
    const numberStr = String(candidate.number);
    const repoLower = candidate.repository.toLowerCase();
    const repoShort = repoLower.includes("/") ? repoLower.slice(repoLower.lastIndexOf("/") + 1) : repoLower;
    const titleLower = candidate.title.toLowerCase();
    const headLower = candidate.headBranch.toLowerCase();
    const baseLower = candidate.baseBranch.toLowerCase();
    const authorLower = (candidate.author ?? "").toLowerCase();
    const stateLower = candidate.state === "open" && candidate.isDraft ? "draft open" : candidate.state;
    const haystack = `#${numberStr} !${numberStr} ${numberStr} ${repoLower} ${repoShort}#${numberStr} ${repoLower}#${numberStr} ${titleLower} ${headLower} ${baseLower} ${authorLower} ${stateLower}`;

    let score = 0;
    if (numberStr === normalized || `${repoShort}#${numberStr}` === normalized || `${repoLower}#${numberStr}` === normalized) {
      score = 1_000;
    } else if (numberStr.startsWith(normalized)) {
      score = 800;
    } else if (titleLower.startsWith(normalized)) {
      score = 650;
    } else if (titleLower.includes(normalized)) {
      score = 550;
    } else if (headLower.includes(normalized)) {
      score = 450;
    } else if (repoShort.includes(normalized) || repoLower.includes(normalized)) {
      score = 400;
    } else if (authorLower.length > 0 && authorLower.includes(normalized)) {
      score = 350;
    } else if (tokens.length > 0 && tokens.every((token) => haystack.includes(token))) {
      score = 300;
    }

    if (score > 0) scored.push({ candidate, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const openDiff = Number(b.candidate.state === "open") - Number(a.candidate.state === "open");
    if (openDiff !== 0) return openDiff;
    return compareUpdatedDesc(a.candidate, b.candidate);
  });

  return scored.slice(0, limit).map((entry) => entry.candidate);
}

/** Build the BB composer mention row (`title` also appears in the inserted pill). */
export function formatMentionItem(
  candidate: CrMentionCandidate,
  target: RepoTarget,
  hostId: string | null,
  options: { includeRepoPrefix?: boolean } = {},
): PluginMentionItem {
  const sigil = candidate.provider === "gitlab" ? "!" : "#";
  const repoShort = candidate.repository.includes("/")
    ? candidate.repository.slice(candidate.repository.lastIndexOf("/") + 1)
    : candidate.repository;
  const refPrefix = options.includeRepoPrefix ? `${repoShort}${sigil}${candidate.number}` : `${sigil}${candidate.number}`;
  const stateLabel = candidate.state === "open" && candidate.isDraft ? "draft" : candidate.state;
  const branchSpan =
    candidate.headBranch.length > 0 && candidate.baseBranch.length > 0
      ? `${candidate.headBranch} → ${candidate.baseBranch}`
      : candidate.headBranch || null;
  const subtitleParts = [
    options.includeRepoPrefix ? candidate.repository : null,
    stateLabel,
    branchSpan,
    candidate.author != null ? `@${candidate.author}` : null,
  ].filter((part): part is string => part !== null && part.length > 0);

  return {
    id: encodeMentionItemId({
      provider: target.provider,
      host: target.host,
      repository: target.repository,
      number: candidate.number,
      hostId,
    }),
    title: `${refPrefix} ${truncate(candidate.title, options.includeRepoPrefix ? 60 : 72)}`,
    subtitle: subtitleParts.join(" · "),
    icon: candidate.state === "merged" ? "GitMerge" : "GitPullRequest",
  };
}

/** Format agent-only context attached when the user sends a `#` PR/MR mention. */
export function formatResolvedMentionContext(detail: CrDetail): string {
  const sigil = detail.provider === "gitlab" ? "!" : "#";
  const kind = detail.provider === "gitlab" ? "GitLab merge request" : "GitHub pull request";
  const ref = `${detail.repository}${sigil}${detail.number}`;
  const headerLines = [`Referenced ${kind} ${ref}`];
  if (detail.url.length > 0) headerLines.push(`URL: ${detail.url}`);
  if (detail.headSha != null) headerLines.push(`Head SHA: ${detail.headSha}`);
  if (detail.additions != null || detail.deletions != null || detail.changedFiles != null) {
    const stats = [
      detail.additions != null ? `+${detail.additions}` : null,
      detail.deletions != null ? `-${detail.deletions}` : null,
      detail.changedFiles != null ? `${detail.changedFiles} files` : null,
    ].filter((part): part is string => part !== null);
    headerLines.push(`Changes: ${stats.join(" ")}`);
  }
  headerLines.push(
    "",
    detailText(detail),
    "",
    `Tip: call mr_view (or \`bb mr view ${detail.number} --diff\`) with ${
      detail.provider === "gitlab" ? `gitlab="${detail.repository}"` : `github="${detail.repository}"`
    } if you need the full diff.`,
  );
  return headerLines.join("\n");
}

function repoCacheKey(hostId: string, target: RepoTarget): string {
  return `${hostId}|${target.provider}|${(target.host ?? "").toLowerCase()}|${target.repository.toLowerCase()}`;
}

function contextCacheKey(threadId: string | null, projectId: string | null): string {
  return `${threadId ?? ""}|${projectId ?? ""}`;
}

function summaryToCandidate(summary: CrSummary): CrMentionCandidate {
  return {
    provider: summary.provider,
    repository: summary.repository,
    number: summary.number,
    title: summary.title,
    url: summary.url,
    state: summary.state,
    isDraft: summary.isDraft,
    headBranch: summary.headBranch,
    baseBranch: summary.baseBranch,
    author: summary.author,
    updatedAt: summary.updatedAt,
  };
}

export class MrMentionProvider {
  private readonly targetCache = new Map<string, { value: DetectedRepo | null; expiresAt: number }>();
  private readonly inFlightTargets = new Map<string, Promise<DetectedRepo | null>>();
  private readonly rememberedThreadTargets = new Map<string, DetectedRepo>();
  private readonly listCache = new Map<string, { items: CrMentionCandidate[]; fetchedAt: number }>();
  private readonly inFlightLists = new Map<string, Promise<CrMentionCandidate[]>>();
  private readonly singleCache = new Map<string, { item: CrMentionCandidate | null; expiresAt: number }>();

  constructor(
    private readonly bb: BbPluginApi,
    private readonly getCliPaths: () => Promise<Partial<Record<"gh" | "glab", string>>>,
    private readonly repoHistory?: RepoHistoryStore,
  ) {}

  /** Remember a repository explicitly opened in a thread's Merge Requests panel. */
  rememberThreadTarget(threadId: string | null | undefined, detected: DetectedRepo): void {
    if (threadId == null || threadId.length === 0) return;
    this.rememberedThreadTargets.set(threadId, detected);
    this.targetCache.set(contextCacheKey(threadId, null), {
      value: detected,
      expiresAt: Date.now() + TARGET_HIT_TTL_MS,
    });
  }

  /** Seed the mention cache when a panel/tool already fetched `state: "all"` rows. */
  seedCandidates(hostId: string, target: RepoTarget, summaries: readonly CrSummary[]): void {
    const key = repoCacheKey(hostId, target);
    this.listCache.set(key, {
      items: summaries.map(summaryToCandidate),
      fetchedAt: Date.now(),
    });
  }

  /** Invalidate cached PR/MR lists for a repository after a mutation (create/merge/state). */
  invalidateRepository(provider: ProviderKind, repository: string): void {
    const suffix = `|${repository.toLowerCase()}`;
    const needle = `|${provider}|`;
    for (const key of this.listCache.keys()) {
      if (key.includes(needle) && key.endsWith(suffix)) {
        this.listCache.delete(key);
      }
    }
    for (const key of this.singleCache.keys()) {
      if (key.includes(needle) && key.includes(suffix)) {
        this.singleCache.delete(key);
      }
    }
  }

  /** Best-effort background warm so the very first `#` keystroke hits cache. */
  warm(threadId: string | null, projectId: string | null): void {
    void this.resolveTargetForContext(threadId, projectId)
      .then((detected) => {
        if (detected != null) void this.getCandidates(detected);
      })
      .catch(() => {
        // Warming is strictly best-effort.
      });
  }

  clear(): void {
    this.targetCache.clear();
    this.inFlightTargets.clear();
    this.rememberedThreadTargets.clear();
    this.listCache.clear();
    this.inFlightLists.clear();
    this.singleCache.clear();
  }

  async search(ctx: PluginMentionSearchContext): Promise<PluginMentionItem[]> {
    const detected = await this.resolveTargetForContext(ctx.threadId, ctx.projectId);
    const cleanedQuery = ctx.query.trim().replace(/^[#!]+/, "");

    if (detected !== null) {
      // Check if the user is explicitly targeting another remembered repo, e.g.
      // `#other-repo#5` or `#other-repo` where `other-repo` is in history.
      const crossRepo = await this.matchCrossRepoQuery(cleanedQuery, detected);
      if (crossRepo !== null) {
        const items = await this.searchOneRepo(crossRepo.detected, crossRepo.innerQuery, true);
        if (items.length > 0) return items;
      }

      const localItems = await this.searchOneRepo(detected, cleanedQuery, false);
      if (localItems.length > 0 || cleanedQuery.length === 0) return localItems;

      // Zero local matches for a non-empty query: see if a remembered repo matches.
      const fallbackCross = await this.matchCrossRepoQuery(cleanedQuery, detected, true);
      if (fallbackCross !== null) {
        return await this.searchOneRepo(fallbackCross.detected, fallbackCross.innerQuery, true);
      }
      return [];
    }

    // No current checkout repo: fall back to recently contributed/used repos
    // across all threads so `#` still auto-populates useful PRs/MRs.
    if (this.repoHistory === undefined) return [];
    const recent = await this.repoHistory.recentTargets(3);
    if (recent.length === 0) return [];

    let hostId: string;
    try {
      hostId = await resolveHostId(this.bb, ctx.threadId);
    } catch {
      return [];
    }

    const targets = recent.map((target) => ({ target, hostId }));
    const results = await Promise.all(
      targets.map(async (entry) => {
        try {
          const items = await this.getCandidates(entry);
          return items.map((candidate) => ({ candidate, detected: entry }));
        } catch {
          return [];
        }
      }),
    );

    const flat = results.flat();
    const targetByRepo = new Map<string, DetectedRepo>();
    for (const entry of targets) {
      targetByRepo.set(`${entry.target.provider}|${entry.target.repository.toLowerCase()}`, entry);
    }

    const ranked = rankAndFilterCandidates(
      flat.map((entry) => entry.candidate),
      cleanedQuery,
      MENTION_RESULT_LIMIT,
    );
    return ranked.map((candidate) => {
      const owner = targetByRepo.get(`${candidate.provider}|${candidate.repository.toLowerCase()}`) ?? targets[0]!;
      return formatMentionItem(candidate, owner.target, owner.hostId, { includeRepoPrefix: true });
    });
  }

  private async searchOneRepo(
    detected: DetectedRepo,
    cleanedQuery: string,
    includeRepoPrefix: boolean,
  ): Promise<PluginMentionItem[]> {
    const candidates = await this.getCandidates(detected);
    let pool = candidates;

    // If the user typed an explicit PR/MR number not present in the top 50,
    // do a fast targeted lookup so older PRs still auto-populate.
    if (/^\d+$/.test(cleanedQuery)) {
      const requestedNumber = Number(cleanedQuery);
      if (
        Number.isInteger(requestedNumber) &&
        requestedNumber >= 1 &&
        !candidates.some((item) => item.number === requestedNumber)
      ) {
        const single = await this.getSingleCandidate(detected, requestedNumber);
        if (single !== null) pool = [single, ...candidates];
      }
    }

    const ranked = rankAndFilterCandidates(pool, cleanedQuery, MENTION_RESULT_LIMIT);
    return ranked.map((candidate) =>
      formatMentionItem(candidate, detected.target, detected.hostId, { includeRepoPrefix }),
    );
  }

  private async matchCrossRepoQuery(
    cleanedQuery: string,
    current: DetectedRepo,
    loose = false,
  ): Promise<{ detected: DetectedRepo; innerQuery: string } | null> {
    if (this.repoHistory === undefined || cleanedQuery.length < 2) return null;
    const explicitMatch = /^([^#!\s]+)[#!](.*)$/.exec(cleanedQuery);
    const repoTerm = (explicitMatch ? explicitMatch[1] : cleanedQuery)?.toLowerCase() ?? "";
    const innerQuery = explicitMatch ? (explicitMatch[2] ?? "").trim() : "";

    // Without an explicit `repo#query` or slash, only match other repos loosely when local returned nothing.
    if (!explicitMatch && !repoTerm.includes("/") && !loose) return null;

    const all = await this.repoHistory.listAll({ includeProjects: true });
    const currentKey = repoIdentityKey(current.target);
    const match = all.find((entry) => {
      if (repoIdentityKey(entry) === currentKey) return false;
      const full = entry.repository.toLowerCase();
      const short = full.includes("/") ? full.slice(full.lastIndexOf("/") + 1) : full;
      return full === repoTerm || short === repoTerm || (repoTerm.length >= 3 && (short.includes(repoTerm) || full.includes(repoTerm)));
    });
    if (match === undefined) return null;
    return {
      detected: {
        hostId: current.hostId,
        target: { provider: match.provider, host: match.host, repository: match.repository },
      },
      innerQuery,
    };
  }

  async resolve(itemId: string): Promise<{ context: string }> {
    const ref = decodeMentionItemId(itemId);
    if (ref === null) {
      throw new Error(`Invalid merge-request mention id: "${itemId}".`);
    }
    const paths = await this.getCliPaths();
    const service = new MrService(
      this.bb,
      { threadId: null, cwd: null, hostId: ref.hostId },
      paths,
    );
    const detail = await service.view({
      github: ref.provider === "github" ? ref.repository : undefined,
      gitlab: ref.provider === "gitlab" ? ref.repository : undefined,
      host: ref.host ?? undefined,
      number: ref.number,
      withComments: 20,
      withDiff: false,
    });
    void this.repoHistory?.record(
      { provider: ref.provider, host: ref.host, repository: ref.repository },
      { contributed: false },
    );
    return { context: formatResolvedMentionContext(detail) };
  }

  private async resolveTargetForContext(
    threadId: string | null,
    projectId: string | null,
  ): Promise<DetectedRepo | null> {
    const key = contextCacheKey(threadId, projectId);
    const now = Date.now();
    const cached = this.targetCache.get(key);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.value;
    }

    const existing = this.inFlightTargets.get(key);
    if (existing !== undefined) return await existing;

    const work = (async (): Promise<DetectedRepo | null> => {
      const remembered = threadId != null ? this.rememberedThreadTargets.get(threadId) ?? null : null;
      const paths = await this.getCliPaths();
      const service = new MrService(this.bb, { threadId, projectId, cwd: null }, paths);
      const detected =
        (await service.detectWithHost({}, {
          preferredRepository: remembered?.target.repository ?? null,
          timeoutMs: 2_500,
        })) ?? remembered;

      if (detected !== null) {
        void this.repoHistory?.record(detected.target, { contributed: false });
      }

      this.targetCache.set(key, {
        value: detected,
        expiresAt: Date.now() + (detected !== null ? TARGET_HIT_TTL_MS : TARGET_MISS_TTL_MS),
      });
      return detected;
    })().finally(() => {
      this.inFlightTargets.delete(key);
    });

    this.inFlightTargets.set(key, work);
    return await work;
  }

  private async getCandidates(detected: DetectedRepo): Promise<CrMentionCandidate[]> {
    const key = repoCacheKey(detected.hostId, detected.target);
    const now = Date.now();
    const cached = this.listCache.get(key);

    if (cached !== undefined) {
      const age = now - cached.fetchedAt;
      if (age <= LIST_FRESH_TTL_MS) return cached.items;
      if (age <= LIST_STALE_TTL_MS) {
        // Stale-while-revalidate: answer immediately and refresh in background.
        void this.fetchCandidates(key, detected).catch(() => {});
        return cached.items;
      }
    }

    return await this.fetchCandidates(key, detected);
  }

  private async fetchCandidates(key: string, detected: DetectedRepo): Promise<CrMentionCandidate[]> {
    const existing = this.inFlightLists.get(key);
    if (existing !== undefined) return await existing;

    const work = (async (): Promise<CrMentionCandidate[]> => {
      const paths = await this.getCliPaths();
      const service = new MrService(
        this.bb,
        { threadId: null, cwd: null, hostId: detected.hostId },
        paths,
      );
      const items = await service.listMentions(detected.target, MENTION_LIST_LIMIT, MENTION_FETCH_TIMEOUT_MS);
      this.listCache.set(key, { items, fetchedAt: Date.now() });
      return items;
    })().finally(() => {
      this.inFlightLists.delete(key);
    });

    this.inFlightLists.set(key, work);
    return await work;
  }

  private async getSingleCandidate(
    detected: DetectedRepo,
    number: number,
  ): Promise<CrMentionCandidate | null> {
    const key = `${repoCacheKey(detected.hostId, detected.target)}#${number}`;
    const now = Date.now();
    const cached = this.singleCache.get(key);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.item;
    }
    try {
      const paths = await this.getCliPaths();
      const service = new MrService(
        this.bb,
        { threadId: null, cwd: null, hostId: detected.hostId },
        paths,
      );
      const item = await service.viewMention(detected.target, number, MENTION_SINGLE_TIMEOUT_MS);
      this.singleCache.set(key, {
        item,
        expiresAt: Date.now() + (item !== null ? SINGLE_HIT_TTL_MS : SINGLE_MISS_TTL_MS),
      });
      return item;
    } catch {
      return null;
    }
  }
}
