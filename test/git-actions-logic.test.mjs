import assert from "node:assert/strict";
import test from "node:test";
import {
  buildActionMenuItems,
  formatElapsed,
  requiresDefaultBranchConfirmation,
  resolveDefaultBranchDialogCopy,
  resolveFeatureBranchUnavailableReason,
  resolveQuickAction,
  shouldShowCreateBar,
} from "../src/ui/git-actions.logic.ts";

function makeStatus(overrides = {}) {
  return {
    isRepo: true,
    provider: "github",
    host: null,
    repository: "acme/widget",
    branch: "feat/demo",
    isUnborn: false,
    defaultBranch: "main",
    isDefaultBranch: false,
    hasPrimaryRemote: true,
    primaryRemote: "origin",
    hasUpstream: false,
    upstreamRef: null,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      fileCount: 0,
      insertions: 0,
      deletions: 0,
    },
    openCr: null,
    ...overrides,
  };
}

test("shouldShowCreateBar stays visible for open PRs so commits, pushes, and updates remain available", () => {
  assert.equal(shouldShowCreateBar(null, null), false);
  assert.equal(shouldShowCreateBar(makeStatus({ isRepo: false, hasWorkingTreeChanges: true }), null), false);
  assert.equal(shouldShowCreateBar(makeStatus(), null), false);

  // Dirty working tree -> show
  assert.equal(shouldShowCreateBar(makeStatus({ hasWorkingTreeChanges: true }), []), true);
  // Ahead of default -> show
  assert.equal(shouldShowCreateBar(makeStatus({ aheadOfDefaultCount: 2 }), []), true);

  const openCr = {
    number: 12,
    title: "Demo",
    url: "https://x",
    isDraft: false,
    baseBranch: "main",
    headBranch: "feat/demo",
  };
  // Open CR with uncommitted changes -> keep bar for commit & push
  assert.equal(
    shouldShowCreateBar(makeStatus({ hasWorkingTreeChanges: true, openCr }), null),
    true,
  );
  // Open CR on a clean, up-to-date branch -> keep bar for updating the description
  assert.equal(shouldShowCreateBar(makeStatus({ openCr }), null), true);
  // Open PR in openRows matching current branch -> show
  assert.equal(
    shouldShowCreateBar(makeStatus({ hasWorkingTreeChanges: true }), [
      { state: "open", headBranch: "feat/demo" },
    ]),
    true,
  );
  assert.equal(
    shouldShowCreateBar(makeStatus(), [{ state: "open", headBranch: "feat/demo" }]),
    true,
  );
  // Closed/merged PR on same branch name does NOT hide create bar
  assert.equal(
    shouldShowCreateBar(makeStatus({ hasWorkingTreeChanges: true }), [
      { state: "merged", headBranch: "feat/demo" },
    ]),
    true,
  );
});

test("resolveQuickAction covers GitHub PR and GitLab MR state matrix", () => {
  // Busy
  assert.equal(resolveQuickAction(makeStatus({ hasWorkingTreeChanges: true }), true).disabled, true);

  // Detached HEAD
  const detached = resolveQuickAction(makeStatus({ branch: null, hasWorkingTreeChanges: true }), false);
  assert.equal(detached.disabled, true);
  assert.match(detached.hint, /Detached HEAD/);

  // Dirty + remote + not behind -> Commit, push & create PR / MR
  const dirtyGh = resolveQuickAction(makeStatus({ hasWorkingTreeChanges: true }), false);
  assert.deepEqual(
    { label: dirtyGh.label, action: dirtyGh.action, disabled: dirtyGh.disabled },
    { label: "Commit, push & create PR", action: "commit_push_pr", disabled: false },
  );
  const dirtyGl = resolveQuickAction(makeStatus({ provider: "gitlab", hasWorkingTreeChanges: true }), false);
  assert.deepEqual(
    { label: dirtyGl.label, action: dirtyGl.action, disabled: dirtyGl.disabled },
    { label: "Commit, push & create MR", action: "commit_push_pr", disabled: false },
  );

  // Dirty + behind or no remote -> Commit
  assert.equal(resolveQuickAction(makeStatus({ hasWorkingTreeChanges: true, behindCount: 1 }), false).action, "commit");
  assert.equal(resolveQuickAction(makeStatus({ hasWorkingTreeChanges: true, hasPrimaryRemote: false }), false).action, "commit");

  // Clean + diverged / behind
  assert.equal(resolveQuickAction(makeStatus({ aheadCount: 1, behindCount: 2 }), false).label, "Sync branch");
  assert.equal(resolveQuickAction(makeStatus({ behindCount: 2 }), false).label, "Pull required");

  // Clean + unpushed on default branch -> Push
  const pushDefault = resolveQuickAction(makeStatus({ isDefaultBranch: true, branch: "main", aheadCount: 2 }), false);
  assert.deepEqual(
    { label: pushDefault.label, action: pushDefault.action, disabled: pushDefault.disabled },
    { label: "Push", action: "push", disabled: false },
  );

  // Clean + unpushed on feature branch -> Push & create PR/MR
  assert.equal(resolveQuickAction(makeStatus({ aheadCount: 2 }), false).label, "Push & create PR");
  assert.equal(resolveQuickAction(makeStatus({ provider: "gitlab", aheadCount: 2 }), false).label, "Push & create MR");

  // Clean + pushed ahead of default -> Create PR/MR
  assert.equal(
    resolveQuickAction(makeStatus({ hasUpstream: true, aheadCount: 0, aheadOfDefaultCount: 3 }), false).label,
    "Create PR",
  );

  // Open PR/MR changes actions: commit & push, push, and update instead of create
  const openCr = {
    number: 12,
    title: "Demo",
    url: "https://x",
    isDraft: false,
    baseBranch: "main",
    headBranch: "feat/demo",
  };
  const openDirty = resolveQuickAction(makeStatus({ hasWorkingTreeChanges: true, openCr }), false);
  assert.deepEqual(
    { label: openDirty.label, action: openDirty.action, disabled: openDirty.disabled },
    { label: "Commit & push", action: "commit_push", disabled: false },
  );
  const openAhead = resolveQuickAction(makeStatus({ hasUpstream: true, aheadCount: 2, openCr }), false);
  assert.deepEqual(
    { label: openAhead.label, action: openAhead.action },
    { label: "Push", action: "push" },
  );
  const openClean = resolveQuickAction(
    makeStatus({ hasUpstream: true, aheadCount: 0, aheadOfDefaultCount: 2, openCr }),
    false,
  );
  assert.deepEqual(
    { label: openClean.label, action: openClean.action },
    { label: "Update PR", action: "update_pr" },
  );
  const openCleanGl = resolveQuickAction(
    makeStatus({ provider: "gitlab", hasUpstream: true, aheadCount: 0, aheadOfDefaultCount: 2, openCr }),
    false,
  );
  assert.deepEqual(
    { label: openCleanGl.label, action: openCleanGl.action },
    { label: "Update MR", action: "update_pr" },
  );
});

test("buildActionMenuItems exposes commit, commit & push, and commit, push & create PR/MR with accurate disabled reasons", () => {
  const dirtyItems = buildActionMenuItems(makeStatus({ hasWorkingTreeChanges: true }), false);
  assert.deepEqual(
    dirtyItems.map((i) => [i.action, i.label, i.disabled]),
    [
      ["commit", "Commit", false],
      ["commit_push", "Commit & push", false],
      ["commit_push_pr", "Commit, push & create PR", false],
    ],
  );

  const cleanPushedItems = buildActionMenuItems(
    makeStatus({ provider: "gitlab", hasUpstream: true, aheadCount: 0, aheadOfDefaultCount: 2 }),
    false,
  );
  assert.deepEqual(
    cleanPushedItems.map((i) => [i.action, i.label, i.disabled]),
    [
      ["commit", "Commit", true],
      ["push", "Push", true],
      ["create_pr", "Create MR", false],
    ],
  );

  const defaultCleanItems = buildActionMenuItems(
    makeStatus({ isDefaultBranch: true, branch: "main", aheadCount: 1 }),
    false,
  );
  assert.equal(defaultCleanItems[1].disabled, false);
  assert.equal(defaultCleanItems[2].disabled, true);
  assert.match(defaultCleanItems[2].disabledReason, /feature branch/);

  // With an open PR/MR, create stays available in the menu but grayed out and update is offered.
  const openCr = {
    number: 12,
    title: "Demo",
    url: "https://x",
    isDraft: false,
    baseBranch: "main",
    headBranch: "feat/demo",
  };
  const openDirtyItems = buildActionMenuItems(
    makeStatus({ hasWorkingTreeChanges: true, openCr }),
    false,
  );
  assert.deepEqual(
    openDirtyItems.map((i) => [i.id, i.action, i.disabled]),
    [
      ["commit", "commit", false],
      ["commit_push", "commit_push", false],
      ["pr", "commit_push_pr", true],
      ["update", "update_pr", false],
    ],
  );
  assert.match(openDirtyItems[2].disabledReason, /already exists/);
  assert.match(openDirtyItems[3].label, /Update PR/);

  const openCleanItems = buildActionMenuItems(
    makeStatus({ hasUpstream: true, aheadCount: 0, aheadOfDefaultCount: 2, openCr }),
    false,
  );
  assert.deepEqual(
    openCleanItems.map((i) => [i.id, i.action, i.disabled]),
    [
      ["commit", "commit", true],
      ["push", "push", true],
      ["pr", "create_pr", true],
      ["update", "update_pr", false],
    ],
  );
  assert.match(openCleanItems[2].disabledReason, /already exists/);
});

test("default branch confirmation, feature-branch unavailability, and elapsed formatting", () => {
  assert.equal(requiresDefaultBranchConfirmation("commit", true), false);
  assert.equal(requiresDefaultBranchConfirmation("commit_push", true), true);
  assert.equal(requiresDefaultBranchConfirmation("commit_push_pr", true), true);
  assert.equal(requiresDefaultBranchConfirmation("commit_push_pr", false), false);

  const pushCopy = resolveDefaultBranchDialogCopy({
    action: "commit_push",
    branchName: "main",
    includesCommit: true,
    provider: "github",
  });
  assert.equal(pushCopy.allowDirectContinue, true);
  assert.equal(pushCopy.continueLabel, "Commit & push to main");

  const prCopy = resolveDefaultBranchDialogCopy({
    action: "commit_push_pr",
    branchName: "main",
    includesCommit: true,
    provider: "gitlab",
  });
  assert.equal(prCopy.allowDirectContinue, false);
  assert.match(prCopy.title, /create MR from default branch/);

  assert.equal(
    resolveFeatureBranchUnavailableReason({
      action: "commit_push_pr",
      branchName: "main",
      hasWorkingTreeChanges: true,
    }),
    null,
  );
  assert.match(
    resolveFeatureBranchUnavailableReason({
      action: "commit_push_pr",
      branchName: "main",
      hasWorkingTreeChanges: false,
    }),
    /no changes to commit/,
  );

  assert.equal(formatElapsed(null, 10_000), null);
  assert.equal(formatElapsed(1_000, 13_500), "12s");
  assert.equal(formatElapsed(1_000, 66_000), "1m 5s");
});
