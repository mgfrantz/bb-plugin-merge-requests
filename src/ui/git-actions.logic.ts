// Pure UI state & copy helpers for the T3-style git action split button,
// dropdown menu, default-branch confirmation, and progress indicator.
// (Local smoke-test modification.)
import type { UiCheckoutStatus, UiGitStackedAction, UiSummary } from "../../ui-contract.js";
import type { ProviderKind } from "./shared.js";

export type GitActionIconKind = "commit" | "push" | "pr" | "info";

export interface GitQuickAction {
  readonly label: string;
  readonly disabled: boolean;
  readonly action: UiGitStackedAction;
  readonly icon: GitActionIconKind;
  readonly hint?: string;
}

export interface GitActionMenuItem {
  readonly id: "commit" | "commit_push" | "push" | "pr" | "update";
  readonly action: UiGitStackedAction;
  readonly label: string;
  readonly icon: "commit" | "push" | "pr";
  readonly disabled: boolean;
  readonly disabledReason: string | null;
}

export interface DefaultBranchDialogCopy {
  readonly title: string;
  readonly description: string;
  readonly continueLabel: string;
  readonly allowDirectContinue: boolean;
}

export function crTerms(provider: ProviderKind): {
  readonly short: "PR" | "MR";
  readonly singular: "pull request" | "merge request";
  readonly withArticle: "a PR" | "an MR";
  readonly prefix: "#" | "!";
} {
  return provider === "gitlab"
    ? { short: "MR", singular: "merge request", withArticle: "an MR", prefix: "!" }
    : { short: "PR", singular: "pull request", withArticle: "a PR", prefix: "#" };
}

/**
 * Show the git action bar when the current checkout is a git repo with
 * uncommitted changes or commits ahead of default/upstream, or when an open
 * PR/MR exists for the checked-out branch (so it can be updated even if the
 * branch is clean and up to date).
 */
export function shouldShowCreateBar(
  status: UiCheckoutStatus | null,
  openRows: readonly UiSummary[] | null,
): boolean {
  if (status == null || !status.isRepo) {
    return false;
  }
  if (status.openCr != null) return true;
  if (
    status.branch != null &&
    !status.isDefaultBranch &&
    openRows != null &&
    openRows.some((row) => row.state === "open" && row.headBranch === status.branch)
  ) {
    return true;
  }
  return (
    status.hasWorkingTreeChanges || status.aheadCount > 0 || status.aheadOfDefaultCount > 0
  );
}

export function resolveQuickAction(status: UiCheckoutStatus, isBusy: boolean): GitQuickAction {
  const terms = crTerms(status.provider);
  if (isBusy) {
    return {
      label: "Working…",
      disabled: true,
      action: "commit",
      icon: "info",
      hint: "Git action in progress.",
    };
  }

  if (status.branch == null) {
    return {
      label: "Commit",
      disabled: true,
      action: "commit",
      icon: "info",
      hint: `Detached HEAD: check out a branch before pushing or creating ${terms.withArticle}.`,
    };
  }

  if (status.hasWorkingTreeChanges) {
    if (status.behindCount > 0 || !status.hasPrimaryRemote) {
      return {
        label: "Commit",
        disabled: false,
        action: "commit",
        icon: "commit",
      };
    }
    if (status.openCr != null) {
      return {
        label: "Commit & push",
        disabled: false,
        action: "commit_push",
        icon: "push",
      };
    }
    return {
      label: `Commit, push & create ${terms.short}`,
      disabled: false,
      action: "commit_push_pr",
      icon: "pr",
    };
  }

  const isAhead = status.aheadCount > 0;
  const isBehind = status.behindCount > 0;

  if (isBehind && isAhead) {
    return {
      label: "Sync branch",
      disabled: true,
      action: "push",
      icon: "info",
      hint: "Branch has diverged from upstream. Rebase or merge first.",
    };
  }

  if (isBehind) {
    return {
      label: "Pull required",
      disabled: true,
      action: "push",
      icon: "info",
      hint: "Branch is behind upstream. Pull or rebase first.",
    };
  }

  if (isAhead || (!status.hasUpstream && status.aheadOfDefaultCount > 0)) {
    if (!status.hasPrimaryRemote) {
      return {
        label: "Push",
        disabled: true,
        action: "push",
        icon: "push",
        hint: 'Add an "origin" remote before pushing.',
      };
    }
    if (status.isDefaultBranch) {
      return {
        label: "Push",
        disabled: false,
        action: "push",
        icon: "push",
      };
    }
    if (status.openCr != null) {
      return {
        label: "Push",
        disabled: false,
        action: "push",
        icon: "push",
      };
    }
    return {
      label: `Push & create ${terms.short}`,
      disabled: false,
      action: "create_pr",
      icon: "pr",
    };
  }

  if (status.aheadOfDefaultCount > 0 && !status.isDefaultBranch) {
    if (!status.hasPrimaryRemote) {
      return {
        label: `Create ${terms.short}`,
        disabled: true,
        action: "create_pr",
        icon: "pr",
        hint: `Add an "origin" remote before creating ${terms.withArticle}.`,
      };
    }
    if (status.openCr != null) {
      return {
        label: `Update ${terms.short}`,
        disabled: false,
        action: "update_pr",
        icon: "pr",
        hint: `Update the ${terms.singular} title or description.`,
      };
    }
    return {
      label: `Create ${terms.short}`,
      disabled: false,
      action: "create_pr",
      icon: "pr",
    };
  }

  if (status.openCr != null) {
    return {
      label: `Update ${terms.short}`,
      disabled: false,
      action: "update_pr",
      icon: "pr",
      hint: `Update the ${terms.singular} title or description.`,
    };
  }

  return {
    label: "Commit",
    disabled: true,
    action: "commit",
    icon: "commit",
    hint: "Branch is up to date. No action needed.",
  };
}

export function buildActionMenuItems(
  status: UiCheckoutStatus,
  isBusy: boolean,
): GitActionMenuItem[] {
  const terms = crTerms(status.provider);
  const hasBranch = status.branch != null;
  const isBehind = status.behindCount > 0;
  const hasRemote = status.hasPrimaryRemote;
  const hasOpenCr = status.openCr != null;
  const openCrReason = hasOpenCr
    ? `An open ${terms.singular} already exists for this branch. Update it instead.`
    : null;

  const pushBlockedReason = isBusy
    ? "Git action in progress."
    : !hasBranch
      ? "Detached HEAD: check out a branch before pushing."
      : !hasRemote
        ? 'Add an "origin" remote before pushing.'
        : isBehind
          ? "Branch is behind upstream. Pull or rebase first."
          : null;

  const updateMenuItem = hasOpenCr
    ? [
        {
          id: "update" as const,
          action: "update_pr" as const,
          label: `Update ${terms.short} title & description…`,
          icon: "pr" as const,
          disabled: isBusy,
          disabledReason: isBusy ? "Git action in progress." : null,
        },
      ]
    : [];

  if (status.hasWorkingTreeChanges) {
    const createBlockedReason = pushBlockedReason ?? openCrReason;
    return [
      {
        id: "commit",
        action: "commit",
        label: "Commit",
        icon: "commit",
        disabled: isBusy,
        disabledReason: isBusy ? "Git action in progress." : null,
      },
      {
        id: "commit_push",
        action: "commit_push",
        label: "Commit & push",
        icon: "push",
        disabled: pushBlockedReason !== null,
        disabledReason: pushBlockedReason,
      },
      {
        id: "pr",
        action: "commit_push_pr",
        label: `Commit, push & create ${terms.short}`,
        icon: "pr",
        disabled: createBlockedReason !== null,
        disabledReason: createBlockedReason,
      },
      ...updateMenuItem,
    ];
  }

  const pushCleanBlockedReason =
    pushBlockedReason ??
    (status.aheadCount <= 0 ? "No local commits to push." : null);

  const needsPushForPr = !status.hasUpstream || status.aheadCount > 0;
  const prCleanBlockedReason = isBusy
    ? "Git action in progress."
    : !hasBranch
      ? `Detached HEAD: check out a branch before creating ${terms.withArticle}.`
      : !hasRemote
        ? `Add an "origin" remote before creating ${terms.withArticle}.`
        : isBehind
          ? `Branch is behind upstream. Pull or rebase before creating ${terms.withArticle}.`
          : status.isDefaultBranch
            ? `Switch to a feature branch before creating ${terms.withArticle}.`
            : hasOpenCr
              ? openCrReason
              : status.aheadOfDefaultCount <= 0 && status.aheadCount <= 0
                ? `No local commits to include in ${terms.withArticle}.`
                : null;

  return [
    {
      id: "commit",
      action: "commit",
      label: "Commit",
      icon: "commit",
      disabled: true,
      disabledReason: isBusy
        ? "Git action in progress."
        : "Working tree is clean. Make changes before committing.",
    },
    {
      id: "push",
      action: "push",
      label: "Push",
      icon: "push",
      disabled: pushCleanBlockedReason !== null,
      disabledReason: pushCleanBlockedReason,
    },
    {
      id: "pr",
      action: "create_pr",
      label: needsPushForPr ? `Push & create ${terms.short}` : `Create ${terms.short}`,
      icon: "pr",
      disabled: prCleanBlockedReason !== null,
      disabledReason: prCleanBlockedReason,
    },
    ...updateMenuItem,
  ];
}

export function requiresDefaultBranchConfirmation(
  action: UiGitStackedAction,
  isDefaultBranch: boolean,
): boolean {
  if (!isDefaultBranch) return false;
  return (
    action === "push" ||
    action === "create_pr" ||
    action === "commit_push" ||
    action === "commit_push_pr"
  );
}

export function resolveDefaultBranchDialogCopy(input: {
  readonly action: Exclude<UiGitStackedAction, "commit">;
  readonly branchName: string;
  readonly includesCommit: boolean;
  readonly provider: ProviderKind;
}): DefaultBranchDialogCopy {
  const terms = crTerms(input.provider);
  const { branchName, includesCommit } = input;

  if (input.action === "push" || input.action === "commit_push") {
    if (includesCommit) {
      return {
        title: "Commit & push to default branch?",
        description: `This action will commit and push changes on "${branchName}". You can continue on this branch or create a feature branch and run the same action there.`,
        continueLabel: `Commit & push to ${branchName}`,
        allowDirectContinue: true,
      };
    }
    return {
      title: "Push to default branch?",
      description: `This action will push local commits on "${branchName}". You can continue on this branch or create a feature branch and run the same action there.`,
      continueLabel: `Push to ${branchName}`,
      allowDirectContinue: true,
    };
  }

  if (includesCommit) {
    return {
      title: `Commit, push & create ${terms.short} from default branch?`,
      description: `You're currently on "${branchName}". Create a feature branch to commit, push, and open ${terms.withArticle}.`,
      continueLabel: `Commit, push & create ${terms.short}`,
      allowDirectContinue: false,
    };
  }
  return {
    title: `Push & create ${terms.short} from default branch?`,
    description: `You're currently on "${branchName}". Switch to a feature branch before creating ${terms.withArticle}.`,
    continueLabel: `Push & create ${terms.short}`,
    allowDirectContinue: false,
  };
}

export function resolveFeatureBranchUnavailableReason(input: {
  readonly action: UiGitStackedAction;
  readonly branchName: string;
  readonly hasWorkingTreeChanges: boolean;
}): string | null {
  if (!input.hasWorkingTreeChanges) {
    return `There are no changes to commit, so a feature branch can't be named automatically. Create a branch yourself first.`;
  }
  if (input.action === "push" || input.action === "create_pr") {
    return `This action doesn't commit changes, so a feature branch can't be created automatically. Switch to a branch yourself or continue on ${input.branchName}.`;
  }
  return null;
}

export function formatElapsed(startedAtMs: number | null, nowMs: number): string | null {
  if (startedAtMs == null) return null;
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (elapsedSeconds < 60) return `${elapsedSeconds}s`;
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  return `${minutes}m ${seconds}s`;
}
