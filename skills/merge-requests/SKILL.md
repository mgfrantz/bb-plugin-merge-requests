---
name: merge-requests
description: Create, review, approve, merge, and tag GitHub pull requests and GitLab merge requests with the `bb mr` CLI and mr_* tools. Use when the user asks to open, check CI on, comment on, approve, request changes on, merge, auto-merge, label, close, or reopen a PR or MR, or to see what is open.
---

# Merge requests

One command set for GitHub pull requests (`gh`) and GitLab merge requests
(`glab`). Commands run against the repository of the current checkout — pass
`--github owner/name` or `--gitlab group/project` (plus `--host` for
self-hosted) to act outside it. Add `--json` to any command for
machine-readable output.

First, check the tooling: `bb mr status` shows whether gh/glab are installed
and logged in on the host machine. If not, tell the user what to run — this
plugin does not hold credentials itself.

## Commands

| Command | Effect |
| --- | --- |
| `bb mr status` | gh/glab installed? logged in where? |
| `bb mr list [--state open\|closed\|merged\|all] [--author login] [--label name]` | List change requests with CI, review, conflict, label state. |
| `bb mr view <number> [--diff] [--comments N]` | Description, per-job CI checks, approvals, reviewers, labels, comments, optional diff. |
| `bb mr create [--title T] [--body B] [--base B] [--head H] [--draft] [--fill]` | Create from the current branch; `--fill` derives title/body from commits (GitLab needs `--head`). |
| `bb mr comment <number> --body TEXT` | Post a comment. |
| `bb mr approve <number> [--body TEXT]` | Approve, optionally with a note. |
| `bb mr request-changes <number> --body TEXT` | Request changes (GitLab needs 17.2+). |
| `bb mr merge <number> [--method merge\|squash\|rebase] [--auto] [--disable-auto] [--delete-branch] [--head-sha SHA]` | Merge now, arm/cancel auto-merge. |
| `bb mr ready <number>` / `bb mr draft <number>` | Toggle draft state. |
| `bb mr close <number> [--comment TEXT]` / `bb mr reopen <number>` | Close or reopen. |
| `bb mr tag add <number> <labels...>` / `tag remove <number> <labels...>` / `tag list` | Change or list labels. |
| `bb mr update-branch <number>` | Update the source branch from the target (rebase on GitLab). |
| `bb mr revert <number>` | Open a revert PR for a merged one (GitHub only). |

## Workflow for agents

1. Commit and push before creating: `bb mr create --fill` (or give a title).
2. `bb mr view <number>` before acting — it reports `headSha`, CI, conflicts,
   and approvals.
3. Merge with `--head-sha <sha from the view>` so a branch that moved since
   the read is refused instead of merged.
4. Prefer `--auto` when CI is still running and the user asked for a merge.
5. GitLab merge methods are merge and squash; GitHub adds rebase. Asking for
   an undeclared method is a clean error, not a wrong merge.
6. Writes (create, review, merge) may pause for the user's approval; that is
   expected behavior, not a failure.

The `mr_*` agent tools (mr_list, mr_view, mr_create, mr_comment, mr_review,
mr_merge, mr_tag, mr_hook_results) do the same from a thread without a shell.
Use `mr_hook_results` to inspect recent pre-commit hook successes and failures
(summaries and output tails) for the thread's checkout; hook failures may also
be sent into the conversation from the Merge Requests panel. Users can also
type `#` in the chat composer to autocomplete pull/merge requests from the
current repository; picked mentions resolve into agent-only context at send
time.

## Projections

The Merge Requests thread panel also has a **Projections** surface beside
**Changes**. It uses the [Projections](https://github.com/githubnext/projections)
CLI and Git only, so it is host-agnostic. Definitions live under `.projections/`
(existing `.github/projections/` directories are read too); review notes live
in `.projections/.bb/projections-annotations.json`. Comparisons use the base
merge-base against the working tree, so uncommitted and untracked changes show
without creating a commit. When the user asks to set up projections in a
repository with none, use `.projections` as the definition directory
(`projections init <id> --definition-directory .projections`) and verify with
`projections check`. The panel can send projection review notes into the
thread as a prompt containing the projection, range, target, summary, evidence
paths, and the user's feedback. Custom extractors run only when the user
enables the panel's trust checkbox or explicitly authorizes `--trust`.
