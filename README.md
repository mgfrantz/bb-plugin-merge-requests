# bb-plugin-merge-requests

Create, review, approve, merge, and tag **GitHub pull requests** (through `gh`)
and **GitLab merge requests** (through `glab`) from BB.

One command set covers both hosts. Without repository flags, the current
checkout's `origin` decides GitHub or GitLab; pass `--github owner/name` or
`--gitlab group/project` (plus `--host` for self-hosted instances) to act
outside it. Every command accepts `--json`.

## What it does

- `bb mr status` — is `gh`/`glab` installed and logged in on the host machine?
- `bb mr list` — open/closed/merged change requests with CI, review, conflict,
  and label state.
- `bb mr view` — description, per-job CI checks, approvals, reviewers, labels,
  comments, and optionally the full diff.
- `bb mr create` — open a PR/MR from the current branch (`--fill` derives
  title/body from the commits; GitLab needs `--head`).
- `bb mr comment` / `approve` / `request-changes` — review actions.
- `bb mr merge` — merge now with a method, arm or cancel auto-merge, and
  optionally delete the source branch. `--head-sha` refuses to merge a branch
  that moved since it was read.
- `bb mr ready` / `draft` / `close` / `reopen` — lifecycle.
- `bb mr tag add|remove|list` — labels.
- `bb mr update-branch` — bring the source branch up to date (rebase on GitLab).
- `bb mr revert` — open a revert PR (GitHub only in v1).

Agent tools (`mr_list`, `mr_view`, `mr_create`, `mr_comment`, `mr_review`,
`mr_merge`, `mr_tag`, `mr_hook_results`) do the same from a thread without a
shell. The bundled `merge-requests` skill teaches agents the workflow.

## How it runs

Subprocesses never run in the server. The plugin ships a host entry: the
server resolves the invoking thread's host, calls the entry through host RPC,
and that entry runs `gh`/`glab`/`git` on the machine that holds the checkout
and the CLI credentials. Credentials are whatever `gh auth login` /
`glab auth login` (or `GH_TOKEN` / `GL_TOKEN`) already provide on that machine
— this plugin stores none.

Per-host capabilities are declared, not assumed: GitHub offers merge/squash/
rebase, auto-merge, revert, request-changes; GitLab offers merge/squash,
auto-merge (pipeline-based), and request-changes on GitLab 17.2+. Asking for
something a host cannot do is a clean error, never a wrong action.

## Projections

Open a thread's side panel, then switch the Merge Requests panel to
**Projections** to map structural changes without using the GitHub or GitLab
APIs. It reads `.projections/` (or an existing `.github/projections/`), can
write the built-in `repository-map` starter when a repository has none, and
runs the [Projections](https://github.com/githubnext/projections) CLI against
the merge-base of a base revision and the working tree.

No commit is needed: unpublished work includes branch commits, uncommitted
edits, and untracked files. The pane shows a removed/changed/added board (or
entities/relationships for the current tree), before/after fields, evidence
files, and a detail pane. Click a file to open its Git diff in bb's diff
viewer, add notes anchored to the projection target, and send those notes into
the thread as a structured prompt. Notes live in
`.projections/.bb/projections-annotations.json` so they stay host-agnostic and
travel with the checkout. A custom extractor runs only after enabling the
trust checkbox. Set `projectionsCliPath` with `bb plugin config merge-requests`
if the host's `PATH` does not include the CLI.

## Pre-commit hooks

The git action bar discovers hooks from `.pre-commit-config.yaml` (through the
`pre-commit` CLI, e.g. `pipx install pre-commit`) or falls back to
`.git/hooks/pre-commit` (through `git hook run pre-commit`). In a uv project
whose `pyproject.toml` declares pre-commit, hooks run through `uv run --offline
--no-sync pre-commit` instead of the host's `pre-commit` binary. Each hook has
its own run control, and `Run all` runs them in order against the checkout's
changed files. Committing runs every discovered hook first, shows each hook's
status and output tail as it finishes (with copy and, on failure, "Send to
agent" buttons), and blocks the commit on failure. Hook results are kept per
thread so agents can pull successes and failures with `mr_hook_results`; "Send
to agent" also posts the failure output into the thread conversation. Hooks
that rewrite files are restaged before the commit, and git's duplicate hook run
is skipped. This checkout defines `lint`
(`npm run lint`, oxlint) and `typecheck` (`npm run typecheck`, `tsc --noEmit`)
local hooks in `.pre-commit-config.yaml`.

## Setup

1. On each machine that will act on repositories, install and authenticate:
   - GitHub: `gh` ([cli.github.com](https://cli.github.com)) + `gh auth login`
     or a `GH_TOKEN` in the daemon environment.
   - GitLab: `glab` ([gitlab.com/gitlab-org/cli](https://gitlab.com/gitlab-org/cli))
     + `glab auth login` or a `GL_TOKEN`.
- Optional: the [`projections` CLI](https://github.com/githubnext/projections)
  on the checkout's host for the Projections tab.
- Optional settings (`bb plugin config merge-requests`): explicit `gh`/`glab`/
  `projections` binary paths when the daemon's PATH misses them (the plugin
  also probes `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, and `/snap/bin`).

## Building

```
npm install --include=dev
bb plugin build
```

## Publishing

Run `bb plugin publish --check` to validate the Marketplace listing locally.
The command checks the plugin and prints publishing steps. The [BB Marketplace](https://getbb.app/marketplace/publish) reads this repository's newest stable `vX.Y.Z` tag.

GitHub Actions type-checks, builds, tests, and runs the listing check on pull
requests and pushes to `main`. After those checks pass on `main`, Actions pushes
a release tag. To choose a specific release version, set a higher version in
both `package.json` and `package-lock.json` in the pull request. Otherwise,
Actions increments the latest release's patch version and records it in both
files on the tagged release commit.

<!-- smoke-test-marker -->
