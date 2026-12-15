// Errors agents and users can act on. Every failure path in the providers
// maps to one of these, so `bb mr` prints a next step instead of a stack.
export type MrErrorCode =
  | "tool-missing"
  | "unauthenticated"
  | "not-found"
  | "unsupported"
  | "conflict"
  | "failed"
  | "projection-failed"
  | "trust-required"
  | "missing-cli"
  | "invalid_value";

export class MrError extends Error {
  readonly code: MrErrorCode;
  readonly hint: string | undefined;

  constructor(message: string, code: MrErrorCode, hint?: string) {
    super(message);
    this.name = "MrError";
    this.code = code;
    this.hint = hint;
  }
}

export const HINT_GH_SETUP =
  "Install the GitHub CLI (https://cli.github.com) and run `gh auth login`, " +
  "or set GH_TOKEN, then reload: `bb plugin reload merge-requests`.";
export const HINT_GLAB_SETUP =
  "Install the GitLab CLI (https://gitlab.com/gitlab-org/cli) and run " +
  "`glab auth login`, or set GL_TOKEN, then reload: `bb plugin reload merge-requests`.";
