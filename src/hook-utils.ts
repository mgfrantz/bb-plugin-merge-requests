// Pure helpers for pre-commit hook discovery, output cleanup, and result
// summaries. Shared by the host entry (config parsing) and the server (result
// shaping), with no I/O or SDK imports.

export type HookSource = "pre-commit" | "git-hook";
export type HookRunStatus = "pass" | "fixed" | "fail";

export interface HookDefinition {
  readonly id: string;
  readonly name: string;
  readonly source: HookSource;
}

export interface HookRunResult {
  readonly hookId: string;
  readonly status: HookRunStatus;
  readonly durationMs: number;
  readonly summary: string;
  readonly outputTail: string;
  readonly filesChanged: string[];
}

export const MAX_HOOK_OUTPUT_CHARS = 16_000;

const ANSI_PATTERN =
  // oxlint-disable-next-line no-control-regex -- ANSI escape sequences are the target.
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

export function combineHookOutput(stdout: string, stderr: string): string {
  const out = stdout.trim();
  const err = stderr.trim();
  if (out.length === 0) return err;
  if (err.length === 0 || out.includes(err)) return out;
  if (err.includes(out)) return err;
  return `${out}\n${err}`;
}

export function tailOutput(text: string, maxChars = MAX_HOOK_OUTPUT_CHARS): string {
  const clean = stripAnsi(text).replace(/\r\n?/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  return `…\n${clean.slice(-(maxChars - 2))}`;
}

function yamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const quote = trimmed[0];
  if ((quote === "'" || quote === '"') && trimmed.indexOf(quote, 1) > 0) {
    const end = trimmed.indexOf(quote, 1);
    const inner = trimmed.slice(1, end);
    return quote === "'" ? inner.replace(/''/g, "'") : inner.replace(/\\"/g, '"');
  }
  const comment = trimmed.search(/\s+#/);
  return (comment >= 0 ? trimmed.slice(0, comment) : trimmed).trim();
}

/**
 * Extract hook ids (and optional display names) from a
 * `.pre-commit-config.yaml` subset. Handles quoted scalars, comments, and the
 * standard `repos: -> hooks: -> - id:` layout without a full YAML parser.
 */
export function parsePreCommitConfig(text: string): HookDefinition[] {
  const hooks: HookDefinition[] = [];
  const seen = new Set<string>();
  interface PendingHook {
    readonly indent: number;
    readonly id: string;
    name: string | null;
  }
  let current: PendingHook | null = null;

  const flush = (): void => {
    if (current === null) return;
    const hook = current;
    current = null;
    if (hook.id.length === 0 || seen.has(hook.id)) return;
    seen.add(hook.id);
    hooks.push({
      id: hook.id,
      name: hook.name != null && hook.name.length > 0 ? hook.name : hook.id,
      source: "pre-commit",
    });
  };

  for (const rawLine of text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    const itemMatch = /^(\s*)-\s+id\s*:\s*(.*)$/.exec(rawLine);
    if (itemMatch != null) {
      flush();
      const id = yamlScalar(itemMatch[2] ?? "");
      current = id.length > 0 ? { indent: (itemMatch[1] ?? "").length, id, name: null } : null;
      continue;
    }

    if (current === null) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (/^\s*-/.test(rawLine) && indent <= current.indent) {
      flush();
      continue;
    }
    if (indent < current.indent) {
      flush();
      continue;
    }
    const nameMatch = /^\s+name\s*:\s*(.*)$/.exec(rawLine);
    if (nameMatch != null && current.name == null) {
      const name = yamlScalar(nameMatch[1] ?? "");
      if (name.length > 0) current.name = name;
    }
  }
  flush();
  return hooks;
}

/**
 * Whether a pyproject.toml declares pre-commit as a dependency (project,
 * optional, dependency-group, or uv dev-dependencies). Ignores comments and
 * similarly named packages such as pre-commit-hooks.
 */
export function pyprojectDeclaresPreCommit(text: string): boolean {
  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const commentIndex = trimmed.search(/\s#/);
    const code = commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed;
    if (/["']pre-commit(?:[\s"'<>=!~[;,@]|$)/.test(code)) return true;
  }
  return false;
}

export function summarizeHookOutput(status: HookRunStatus, output: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (status === "fixed") return "files modified";
  if (status === "pass") {
    const passed = lines.some((line) => /\.{2,}Passed$/.test(line));
    if (passed) return "passed";
    const skipped = lines.some((line) => /\.{2,}Skipped$/.test(line) || /no files to check/i.test(line));
    return skipped ? "skipped" : "passed";
  }

  const detail = lines.find(
    (line) =>
      !/\.{2,}(?:Failed|Passed|Skipped)$/.test(line) &&
      !/^-\s+(?:hook id|files were modified|exit code|duration|repo|rev):/i.test(line) &&
      !/^An error has occurred/i.test(line) &&
      !/^==+\s*$/.test(line),
  );
  if (detail == null) return "failed";
  return detail.length <= 120 ? detail : `${detail.slice(0, 119).trimEnd()}…`;
}
