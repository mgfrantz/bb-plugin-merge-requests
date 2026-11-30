// Repo target resolution: an explicit flag wins, otherwise the current
// checkout's git remote names the host and repository.
import { HINT_GH_SETUP, HINT_GLAB_SETUP, MrError } from "./errors.js";
import type { RunResult } from "./exec.js";
import type { RepoTarget, ProviderKind } from "./types.js";

export interface TargetInput {
  readonly github?: string | undefined;
  readonly gitlab?: string | undefined;
  /** Host override for a self-hosted GitHub or a private GitLab instance. */
  readonly host?: string | undefined;
  readonly cwd?: string | undefined;
}

export interface RemoteDetectionDeps {
  /** `git remote get-url origin` on the target host; null when not a checkout. */
  remoteUrl(cwd: string): Promise<string | null>;
  /** Hosts glab is authenticated to, for private-instance matching. */
  glabHosts(): Promise<string[]>;
  /** Hosts gh is authenticated to, for GitHub Enterprise matching. */
  ghHosts(): Promise<string[]>;
}

/** GitHub SSH/scp form: git@github.com:owner/name.git */
function parseSshRemote(url: string): { host: string; path: string } | null {
  const match = /^git@([^:/]+):(.+?)(?:\.git)?$/.exec(url.trim());
  if (match === null) return null;
  return { host: match[1] ?? "", path: match[2] ?? "" };
}

function parseHttpsRemote(url: string): { host: string; path: string } | null {
  const match = /^https?:\/\/([^/]+)\/(.+?)(?:\.git)?$/.exec(url.trim());
  if (match === null) return null;
  return { host: match[1] ?? "", path: match[2] ?? "" };
}

/**
 * A GitLab checkout may live under a subfolder; the repository path is what
 * comes after the host. Only the host name matters for glab's --hostname.
 */
function stripLeadingSlash(path: string): string {
  return path.replace(/^\/+/, "");
}

export async function resolveTarget(
  input: TargetInput,
  deps: RemoteDetectionDeps,
): Promise<RepoTarget> {
  if (input.github != null && input.github.trim().length > 0) {
    return {
      provider: "github",
      host: input.host?.trim() || null,
      repository: input.github.trim().replace(/\.git$/, ""),
    };
  }
  if (input.gitlab != null && input.gitlab.trim().length > 0) {
    const gitlab = input.gitlab.trim().replace(/\.git$/, "");
    // A full URL also works: --gitlab https://gitlab.example.com/group/proj
    const url = parseHttpsRemote(gitlab);
    if (url !== null && !/^(gitlab\.com)$/i.test(url.host)) {
      return { provider: "gitlab", host: url.host, repository: stripLeadingSlash(url.path) };
    }
    return { provider: "gitlab", host: input.host?.trim() || null, repository: gitlab };
  }
  if (input.host != null && input.host.trim().length > 0) {
    throw new MrError(
      "--host needs a repository: pass --github owner/name or --gitlab group/project.",
      "failed",
    );
  }
  if (input.cwd == null || input.cwd.length === 0) {
    throw new MrError(
      "No repository given. Run inside a checkout, or pass --github owner/name / --gitlab group/project.",
      "failed",
      "The github and gitlab options can also take a full URL.",
    );
  }

  const url = await deps.remoteUrl(input.cwd);
  if (url === null) {
    throw new MrError(
      `"${input.cwd}" has no origin remote, so the repository could not be detected. ` +
        "Pass --github owner/name or --gitlab group/project.",
      "failed",
    );
  }
  const ssh = parseSshRemote(url) ?? parseHttpsRemote(url);
  if (ssh === null) {
    throw new MrError(
      `The origin remote "${url}" is not a GitHub or GitLab URL this plugin understands.`,
      "failed",
    );
  }
  const provider = await detectProvider(ssh.host, ssh.path, deps);
  return { provider, host: ssh.host, repository: stripLeadingSlash(ssh.path) };
}

async function detectProvider(
  host: string,
  path: string,
  deps: RemoteDetectionDeps,
): Promise<ProviderKind> {
  const normalized = host.toLowerCase();
  if (normalized === "github.com" || /\.github\.com$/i.test(normalized)) return "github";
  if (normalized === "gitlab.com") return "gitlab";
  // Private instances: a host that glab is authenticated to is GitLab.
  const glabHosts = await deps.glabHosts();
  if (glabHosts.some((candidate) => candidate.toLowerCase() === normalized)) return "gitlab";
  const ghHosts = await deps.ghHosts();
  if (ghHosts.some((candidate) => candidate.toLowerCase() === normalized)) return "github";
  throw new MrError(
    `The host "${host}" is neither github.com nor a GitLab host that glab is logged in to. ` +
      "Pass --github owner/name or --gitlab group/project to say which it is.",
    "failed",
    HINT_GH_SETUP + " / " + HINT_GLAB_SETUP,
  );
}

/** A provider's default output label: `owner/name!12` (GitLab) or `owner/name#12`. */
export function crRef(target: RepoTarget, number: number): string {
  return `${target.repository}${target.provider === "gitlab" ? "!" : "#"}${number}`;
}
