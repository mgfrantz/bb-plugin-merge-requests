import assert from "node:assert/strict";
import test from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, {
  buildFallbackCommitMessage,
  buildPrContentFromCommits,
  formatCommitMessage,
  parseCustomCommitMessage,
  parseNumstatZ,
  parsePorcelainV2Status,
  resolveUniqueBranchName,
  sanitizeFeatureBranchName,
  summarizeGitActionResult,
} from "../dist/server.js";

function samplePrJson({
  number = 42,
  title = "Add feature",
  state = "OPEN",
  headBranch = "feat/cool",
  baseBranch = "main",
  repository = "acme/widget",
} = {}) {
  return {
    number,
    title,
    url: `https://github.com/${repository}/pull/${number}`,
    state,
    isDraft: false,
    headRefName: headBranch,
    baseRefName: baseBranch,
    author: { login: "doc" },
    labels: [],
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T01:00:00Z",
    mergedAt: null,
    closedAt: null,
    additions: 12,
    deletions: 3,
    changedFiles: 2,
    mergeable: "MERGEABLE",
    reviewDecision: "NONE",
    autoMergeRequest: null,
  };
}

function sampleMrJson({
  iid = 7,
  title = "Fix pipeline",
  state = "opened",
  headBranch = "fix/pipeline",
  baseBranch = "main",
  repository = "group/proj",
} = {}) {
  return {
    iid,
    title,
    web_url: `https://gitlab.com/${repository}/-/merge_requests/${iid}`,
    state,
    draft: false,
    source_branch: headBranch,
    target_branch: baseBranch,
    sha: "abc1234567890",
    author: { username: "doc" },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T01:00:00Z",
    merged_at: null,
    closed_at: null,
    labels: [],
    approvals_required: 0,
    approved_by: [],
    has_conflicts: false,
    detailed_merge_status: "mergeable",
    head_pipeline: null,
  };
}

test("parsePorcelainV2Status parses headers, modified, renamed (consumes origPath), untracked, unmerged, and spaces", () => {
  const stdout = [
    "# branch.oid 0123456789abcdef",
    "# branch.head feat/my-branch",
    "# branch.upstream origin/feat/my-branch",
    "# branch.ab +2 -1",
    "1 .M N... 100644 100644 100644 a1 b1 src/hello world.ts",
    "1 A. N... 000000 100644 100644 000000 b2 src/new.ts",
    "2 R. N... 100644 100644 100644 a3 b3 R100 src/renamed to.ts",
    "src/old name.ts",
    "u UU N... 100644 100644 100644 100644 a4 b4 c4 src/conflict.ts",
    "? src/untracked file.ts",
    "! ignored.log",
    "",
  ].join("\0");

  const parsed = parsePorcelainV2Status(stdout);
  assert.equal(parsed.branch, "feat/my-branch");
  assert.equal(parsed.isUnborn, false);
  assert.equal(parsed.hasUpstream, true);
  assert.equal(parsed.upstreamRef, "origin/feat/my-branch");
  assert.equal(parsed.aheadCount, 2);
  assert.equal(parsed.behindCount, 1);
  assert.deepEqual(
    parsed.files.map((f) => [f.status, f.path]),
    [
      ["M", "src/hello world.ts"],
      ["A", "src/new.ts"],
      ["R", "src/renamed to.ts"],
      ["U", "src/conflict.ts"],
      ["??", "src/untracked file.ts"],
    ],
  );
});

test("parsePorcelainV2Status detects detached HEAD and unborn repo", () => {
  const detached = parsePorcelainV2Status("# branch.oid abc\0# branch.head (detached)\0");
  assert.equal(detached.branch, null);
  assert.equal(detached.isUnborn, false);

  const unborn = parsePorcelainV2Status("# branch.oid (initial)\0# branch.head main\0? README.md\0");
  assert.equal(unborn.branch, "main");
  assert.equal(unborn.isUnborn, true);
  assert.equal(unborn.files.length, 1);
});

test("parseNumstatZ handles standard, binary, and NUL-delimited renames", () => {
  const stdout = [
    "10\t2\tsrc/app.ts",
    "-\t-\tassets/logo.png",
    "4\t1\t",
    "src/old.ts",
    "src/new.ts",
    "",
  ].join("\0");
  const map = parseNumstatZ(stdout);
  assert.deepEqual(map.get("src/app.ts"), { insertions: 10, deletions: 2 });
  assert.deepEqual(map.get("assets/logo.png"), { insertions: 0, deletions: 0 });
  assert.deepEqual(map.get("src/new.ts"), { insertions: 4, deletions: 1 });
});

test("branch slugging, unique resolution, commit fallback, PR content, and toast summary", () => {
  assert.equal(sanitizeFeatureBranchName("Add PR Creation / T3 Style!"), "add-pr-creation-t3-style");
  assert.equal(sanitizeFeatureBranchName("   ---   "), "feature-changes");
  assert.equal(
    resolveUniqueBranchName(["main", "feat-x", "feat-x-2"], "Feat X"),
    "feat-x-3",
  );

  assert.deepEqual(parseCustomCommitMessage("  feat: demo \r\n\r\n body line  "), {
    subject: "feat: demo",
    body: "body line",
  });
  assert.equal(parseCustomCommitMessage("   \n  "), null);
  assert.equal(formatCommitMessage("feat: demo", "body line"), "feat: demo\n\nbody line");

  assert.equal(buildFallbackCommitMessage("New thread", [{ path: "src/panel.tsx" }]), "Update panel.tsx");
  assert.equal(buildFallbackCommitMessage("Fix flaky auth test", [{ path: "a.ts" }]), "Fix flaky auth test");

  const one = buildPrContentFromCommits(
    [{ subject: "Fix bug", body: "Detailed explanation" }],
    { threadTitle: "Ignored", diffStat: "1 file changed" },
  );
  assert.deepEqual(one, { title: "Fix bug", body: "Detailed explanation" });

  const multi = buildPrContentFromCommits(
    [
      { subject: "Second commit", body: "" },
      { subject: "First commit", body: "" },
    ],
    { threadTitle: "Implement widget", diffStat: "2 files changed" },
  );
  assert.equal(multi.title, "Implement widget");
  assert.match(multi.body, /- Second commit/);
  assert.match(multi.body, /- First commit/);
  assert.match(multi.body, /2 files changed/);

  assert.deepEqual(
    summarizeGitActionResult(
      {
        commit: { status: "created", commitSha: "1234567890", subject: "Commit" },
        push: { status: "pushed", branch: "feat", upstreamBranch: "origin/feat" },
        pr: {
          status: "created",
          summary: {
            provider: "gitlab",
            repository: "group/proj",
            number: 9,
            title: "My MR",
            url: "https://gitlab.com/group/proj/-/merge_requests/9",
            state: "open",
            isDraft: false,
            headBranch: "feat",
            baseBranch: "main",
            headSha: "1234567890",
            author: "doc",
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
            mergedAt: null,
            closedAt: null,
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            labels: [],
            reviewDecision: "none",
            approvedBy: [],
            checksState: "none",
            mergeability: "mergeable",
            autoMerge: null,
            pipelineUrl: null,
          },
        },
      },
      "gitlab",
    ),
    { title: "Created MR !9", description: "My MR" },
  );
});

test("checkoutStatus supports GitHub, GitLab, personal child repos, and mismatch guard", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: threadId === "thr_personal" ? "proj_p" : "proj_gh",
            environmentId: threadId === "thr_personal" ? "env_personal" : threadId === "thr_gl" ? "env_gl" : "env_gh",
            title: "Build create PR flow",
          }),
      },
      environments: {
        get: async ({ environmentId }) => ({
          id: environmentId,
          hostId: "host_1",
          path:
            environmentId === "env_personal"
              ? "/ws/personal"
              : environmentId === "env_gl"
                ? "/repos/proj"
                : "/repos/widget",
        }),
      },
      hosts: {
        directory: async () => ({
          directory: "/ws/personal",
          parent: "/ws",
          roots: ["/ws"],
          entries: [{ kind: "directory", name: "widget", path: "/ws/personal/widget" }],
        }),
      },
    },
    experimental_callHostRpc: async ({ input }) => {
      if (input.tool === "git" && input.args[0] === "remote" && input.args[1] === "get-url") {
        if (input.cwd === "/ws/personal") return { exitCode: 128, stdout: "", stderr: "not git" };
        if (input.cwd === "/repos/proj") {
          return { exitCode: 0, stdout: "git@gitlab.com:group/proj.git\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
      }
      if (input.tool === "git" && input.args.includes("--porcelain=v2")) {
        if (input.cwd === "/repos/proj") {
          return {
            exitCode: 0,
            stdout: "# branch.oid abc\0# branch.head fix/pipeline\0# branch.upstream origin/fix/pipeline\0# branch.ab +0 -0\0",
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: [
            "# branch.oid abc",
            "# branch.head feat/cool",
            "1 .M N... 100644 100644 100644 a b src/index.ts",
            "",
          ].join("\0"),
          stderr: "",
        };
      }
      if (input.tool === "git" && input.args[0] === "remote") {
        return { exitCode: 0, stdout: "origin\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "symbolic-ref") {
        return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "diff" && input.args[1] === "--numstat") {
        return { exitCode: 0, stdout: "15\t4\tsrc/index.ts\0", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "rev-parse") {
        return { exitCode: 0, stdout: "deadbeef\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "rev-list") {
        return { exitCode: 0, stdout: "1\n", stderr: "" };
      }
      if (input.tool === "gh" && input.args.includes("list")) {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      if (input.tool === "glab" && input.args[0] === "api") {
        return { exitCode: 0, stdout: JSON.stringify([sampleMrJson()]), stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);

  const ghRes = await harness.behavior.callRpc("checkoutStatus", {
    threadId: "thr_gh",
    github: "acme/widget",
  });
  assert.equal(ghRes.status?.provider, "github");
  assert.equal(ghRes.status?.branch, "feat/cool");
  assert.equal(ghRes.status?.hasWorkingTreeChanges, true);
  assert.equal(ghRes.status?.workingTree.insertions, 15);
  assert.equal(ghRes.status?.workingTree.deletions, 4);
  assert.equal(ghRes.status?.openCr, null);

  // Personal workspace child repo works too
  const personalRes = await harness.behavior.callRpc("checkoutStatus", {
    threadId: "thr_personal",
    github: "acme/widget",
  });
  assert.equal(personalRes.status?.repository, "acme/widget");

  // GitLab finds existing open MR
  const glRes = await harness.behavior.callRpc("checkoutStatus", {
    threadId: "thr_gl",
    gitlab: "group/proj",
  });
  assert.equal(glRes.status?.provider, "gitlab");
  assert.equal(glRes.status?.openCr?.number, 7);

  // Selecting a different repo in the panel returns null status
  const mismatch = await harness.behavior.callRpc("checkoutStatus", {
    threadId: "thr_gh",
    github: "other/repo",
  });
  assert.equal(mismatch.status, null);

  await harness.lifecycle.dispose();
});

test("runGitAction commit uses native environments.commit for full commit and direct git for custom/partial", async () => {
  const execCalls = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_gh",
            environmentId: "env_gh",
            title: "Thread commit title",
          }),
      },
      environments: {
        get: async () => ({ id: "env_gh", hostId: "host_1", path: "/repos/widget" }),
        commit: async () => ({
          ok: true,
          commitSha: "aaa111222333",
          commitSubject: "AI generated commit",
          message: "Committed",
        }),
      },
      plugins: {
        callRpc: async () => ({ ok: true }),
      },
    },
    experimental_callHostRpc: async ({ input }) => {
      execCalls.push(input);
      if (input.tool === "git" && input.args[0] === "remote" && input.args[1] === "get-url") {
        return { exitCode: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
      }
      if (input.tool === "git" && input.args.includes("--porcelain=v2")) {
        return {
          exitCode: 0,
          stdout: [
            "# branch.oid abc",
            "# branch.head feat/a",
            "1 .M N... 100644 100644 100644 a b a.ts",
            "1 .M N... 100644 100644 100644 a b b.ts",
            "",
          ].join("\0"),
          stderr: "",
        };
      }
      if (input.tool === "git" && input.args[0] === "remote") return { exitCode: 0, stdout: "origin\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "symbolic-ref") return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: "0\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-parse" && input.args[1] === "--verify") {
        const ref = input.args[input.args.length - 1];
        return ref === "MERGE_HEAD" || ref === "CHERRY_PICK_HEAD" || ref === "REBASE_HEAD"
          ? { exitCode: 1, stdout: "", stderr: "" }
          : { exitCode: 0, stdout: "abc\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: "1\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "diff" && input.args.includes("--diff-filter=U")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "diff" && input.args.includes("--cached")) {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && (input.args[0] === "reset" || input.args[0] === "add" || input.args[0] === "commit")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "rev-parse" && input.args[1] === "HEAD") {
        return { exitCode: 0, stdout: "bbb444555666\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "log") {
        return { exitCode: 0, stdout: "Custom partial commit\n", stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);

  // 1. Blank commit message + all files -> calls bb.sdk.environments.commit
  const nativeRes = await harness.behavior.callRpc("runGitAction", {
    threadId: "thr_1",
    github: "acme/widget",
    action: "commit",
  });
  assert.equal(nativeRes.commit.status, "created");
  assert.equal(nativeRes.commit.commitSha, "aaa111222333");
  assert.equal(nativeRes.commit.subject, "AI generated commit");
  assert.equal(harness.inspection.sdk.callsTo("environments.commit").length, 1);
  assert.equal(harness.inspection.sdk.callsTo("plugins.callRpc").length, 1);

  // 2. Custom message + partial filePaths -> runs direct host git reset/add/commit
  const customRes = await harness.behavior.callRpc("runGitAction", {
    threadId: "thr_1",
    github: "acme/widget",
    action: "commit",
    commitMessage: "Custom partial commit\n\nOnly a.ts",
    filePaths: ["a.ts"],
  });
  assert.equal(customRes.commit.status, "created");
  assert.equal(customRes.commit.commitSha, "bbb444555666");
  assert.equal(harness.inspection.sdk.callsTo("environments.commit").length, 1);
  const addCall = execCalls.find((c) => c.tool === "git" && c.args[0] === "add");
  assert.deepEqual(addCall.args, ["add", "-A", "--", "a.ts"]);
  const commitCall = execCalls.find((c) => c.tool === "git" && c.args[0] === "commit");
  assert.equal(commitCall.stdin, "Custom partial commit\n\nOnly a.ts");
  assert.deepEqual(commitCall.env, { GIT_TERMINAL_PROMPT: "0" });

  await harness.lifecycle.dispose();
});

test("runGitAction commit_push_pr with featureBranch creates branch, commits, pushes, creates PR, and emits progress", async () => {
  let onFeatureBranch = false;
  let hasCommitted = false;
  let hasUpstream = false;
  let createdPr = false;
  const execCalls = [];

  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_gh",
            environmentId: "env_gh",
            title: "Add create PR flow",
          }),
      },
      environments: {
        get: async () => ({ id: "env_gh", hostId: "host_1", path: "/repos/widget" }),
        commit: async () => {
          hasCommitted = true;
          return {
            ok: true,
            commitSha: "ccc777888999",
            commitSubject: "Add create PR button",
            message: "Committed",
          };
        },
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
    experimental_callHostRpc: async ({ input }) => {
      execCalls.push(input);
      if (input.tool === "git" && input.args[0] === "remote" && input.args[1] === "get-url") {
        return { exitCode: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
      }
      if (input.tool === "git" && input.args.includes("--porcelain=v2")) {
        const branchName = onFeatureBranch ? "add-create-pr-flow" : "main";
        const dirty = hasCommitted ? "" : "1 .M N... 100644 100644 100644 a b src/panel.tsx\0";
        const upstream = hasUpstream ? `# branch.upstream origin/${branchName}\0# branch.ab +0 -0\0` : "";
        return {
          exitCode: 0,
          stdout: `# branch.oid abc\0# branch.head ${branchName}\0${upstream}${dirty}`,
          stderr: "",
        };
      }
      if (input.tool === "git" && input.args[0] === "remote") return { exitCode: 0, stdout: "origin\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "symbolic-ref") return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: "0\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-parse") return { exitCode: 0, stdout: "abc\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: hasCommitted ? "1\n" : "0\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "for-each-ref") {
        return { exitCode: 0, stdout: "main\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "checkout" && input.args[1] === "-b") {
        onFeatureBranch = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "push") {
        hasUpstream = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "log") {
        return { exitCode: 0, stdout: "\x1eAdd create PR button\x1fImplemented split button\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "diff") {
        return { exitCode: 0, stdout: " 1 file changed, 50 insertions(+)\n", stderr: "" };
      }
      if (input.tool === "gh" && input.args.includes("list")) {
        return {
          exitCode: 0,
          stdout: createdPr ? JSON.stringify([samplePrJson({ headBranch: "add-create-pr-flow" })]) : "[]",
          stderr: "",
        };
      }
      if (input.tool === "gh" && input.args.includes("create")) {
        createdPr = true;
        return { exitCode: 0, stdout: "https://github.com/acme/widget/pull/42\n", stderr: "" };
      }
      if (input.tool === "gh" && input.args.includes("view")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify(samplePrJson({ number: 42, title: "Add create PR button", headBranch: "add-create-pr-flow" })),
          stderr: "",
        };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);

  const res = await harness.behavior.callRpc("runGitAction", {
    threadId: "thr_1",
    actionId: "act-123",
    github: "acme/widget",
    action: "commit_push_pr",
    featureBranch: true,
  });

  assert.equal(res.branch.status, "created");
  assert.equal(res.branch.name, "add-create-pr-flow");
  assert.equal(res.commit.status, "created");
  assert.equal(res.push.status, "pushed");
  assert.equal(res.push.upstreamBranch, "origin/add-create-pr-flow");
  assert.equal(res.pr.status, "created");
  assert.equal(res.pr.summary?.number, 42);
  assert.deepEqual(res.toast, { title: "Created PR #42", description: "Add create PR button" });

  const ghCreate = execCalls.find((c) => c.tool === "gh" && c.args.includes("create"));
  assert.ok(ghCreate);
  assert.ok(ghCreate.args.includes("--body-file"));
  assert.equal(ghCreate.stdin, "Implemented split button");

  const progressSignals = harness.realtimeSignals.filter((s) => s.channel === "merge-requests-git-progress");
  assert.deepEqual(
    progressSignals.map((s) => s.payload.phase),
    ["branch", "commit", "push", "pr", "pr", "pr"],
  );

  await harness.lifecycle.dispose();
});

test("runGitAction GitLab commit_push_pr and idempotent opened_existing", async () => {
  let prExists = false;
  const execCalls = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_gl",
            environmentId: "env_gl",
            title: "Fix GitLab pipeline",
          }),
      },
      environments: {
        get: async () => ({ id: "env_gl", hostId: "host_1", path: "/repos/proj" }),
        commit: async () => ({
          ok: true,
          commitSha: "ddd111",
          commitSubject: "Fix pipeline script",
          message: "Committed",
        }),
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
    experimental_callHostRpc: async ({ input }) => {
      execCalls.push(input);
      if (input.tool === "git" && input.args[0] === "remote" && input.args[1] === "get-url") {
        return { exitCode: 0, stdout: "git@gitlab.com:group/proj.git\n", stderr: "" };
      }
      if (input.tool === "git" && input.args.includes("--porcelain=v2")) {
        return {
          exitCode: 0,
          stdout: [
            "# branch.oid abc",
            "# branch.head fix/pipeline",
            "1 .M N... 100644 100644 100644 a b .gitlab-ci.yml",
            "",
          ].join("\0"),
          stderr: "",
        };
      }
      if (input.tool === "git" && input.args[0] === "remote") return { exitCode: 0, stdout: "origin\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "symbolic-ref") return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: "0\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-parse") return { exitCode: 0, stdout: "abc\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: "1\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "push") return { exitCode: 0, stdout: "", stderr: "" };
      if (input.tool === "git" && input.args[0] === "log") {
        return { exitCode: 0, stdout: "\x1eFix pipeline script\x1f\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "diff") {
        return { exitCode: 0, stdout: " .gitlab-ci.yml | 2 +-\n", stderr: "" };
      }
      if (input.tool === "glab" && input.args[0] === "api") {
        if (input.args.includes("POST")) {
          prExists = true;
          return { exitCode: 0, stdout: JSON.stringify(sampleMrJson()), stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify(prExists ? [sampleMrJson()] : []),
          stderr: "",
        };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);

  const created = await harness.behavior.callRpc("runGitAction", {
    threadId: "thr_gl",
    gitlab: "group/proj",
    action: "commit_push_pr",
  });
  assert.equal(created.pr.status, "created");
  assert.equal(created.pr.summary?.provider, "gitlab");
  assert.equal(created.pr.summary?.number, 7);
  assert.equal(created.toast.title, "Created MR !7");

  const glabCreate = execCalls.find((c) => c.tool === "glab" && c.args.includes("POST"));
  assert.ok(glabCreate, "expected glab POST call for MR creation");
  const headerIdx = glabCreate.args.indexOf("-H");
  assert.ok(headerIdx !== -1 && glabCreate.args[headerIdx + 1] === "Content-Type: application/json");

  // Running again finds the open MR instead of failing on duplicate creation
  const existing = await harness.behavior.callRpc("runGitAction", {
    threadId: "thr_gl",
    gitlab: "group/proj",
    action: "create_pr",
  });
  assert.equal(existing.pr.status, "opened_existing");
  assert.equal(existing.pr.summary?.number, 7);
  assert.equal(existing.toast.title, "Opened MR !7");

  await harness.lifecycle.dispose();
});

test("runGitAction refuses default-branch PR, refuses partial commit during MERGE_HEAD, and rolls back failed feature branch", async () => {
  let mergeInProgress = false;
  let commitShouldFail = false;
  const execCalls = [];

  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({ id: threadId, projectId: "proj_gh", environmentId: "env_gh" }),
      },
      environments: {
        get: async () => ({ id: "env_gh", hostId: "host_1", path: "/repos/widget" }),
        commit: async () => {
          if (commitShouldFail) throw new Error("pre-commit hook failed");
          return { ok: true, commitSha: "abc", commitSubject: "sub", message: "ok" };
        },
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
    experimental_callHostRpc: async ({ input }) => {
      execCalls.push(input);
      if (input.tool === "git" && input.args[0] === "remote" && input.args[1] === "get-url") {
        return { exitCode: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
      }
      if (input.tool === "git" && input.args.includes("--porcelain=v2")) {
        return {
          exitCode: 0,
          stdout: [
            "# branch.oid 111111",
            "# branch.head main",
            "1 .M N... 100644 100644 100644 a b a.ts",
            "",
          ].join("\0"),
          stderr: "",
        };
      }
      if (input.tool === "git" && input.args[0] === "remote") return { exitCode: 0, stdout: "origin\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "symbolic-ref") return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: "0\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-parse") {
        const ref = input.args[input.args.length - 1];
        if (ref === "MERGE_HEAD") return { exitCode: mergeInProgress ? 0 : 1, stdout: "", stderr: "" };
        if (ref === "CHERRY_PICK_HEAD" || ref === "REBASE_HEAD") return { exitCode: 1, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "111111\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "for-each-ref") return { exitCode: 0, stdout: "main\n", stderr: "" };
      if (input.tool === "git" && (input.args[0] === "checkout" || input.args[0] === "branch")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);

  // 1. Default branch PR refusal without featureBranch: true
  await assert.rejects(
    () =>
      harness.behavior.callRpc("runGitAction", {
        threadId: "thr_1",
        github: "acme/widget",
        action: "commit_push_pr",
      }),
    /main is the base branch/,
  );

  // 2. Partial filePaths during MERGE_HEAD refusal
  mergeInProgress = true;
  await assert.rejects(
    () =>
      harness.behavior.callRpc("runGitAction", {
        threadId: "thr_1",
        github: "acme/widget",
        action: "commit",
        filePaths: ["a.ts"],
      }),
    /Cannot commit selected files during an in-progress git merge/,
  );
  mergeInProgress = false;

  // 3. Rollback feature branch when commit fails
  commitShouldFail = true;
  await assert.rejects(
    () =>
      harness.behavior.callRpc("runGitAction", {
        threadId: "thr_1",
        github: "acme/widget",
        action: "commit_push_pr",
        featureBranch: true,
        branchName: "feat/rollback-me",
      }),
    /pre-commit hook failed/,
  );
  const rollbackCheckout = execCalls.find((c) => c.tool === "git" && c.args[0] === "checkout" && c.args[1] === "main");
  const rollbackDelete = execCalls.find((c) => c.tool === "git" && c.args[0] === "branch" && c.args[1] === "-D" && c.args[2] === "feat/rollback-me");
  assert.ok(rollbackCheckout);
  assert.ok(rollbackDelete);

  await harness.lifecycle.dispose();
});

test("runGitAction update_pr updates the open PR/MR title and description on GitHub and GitLab", async () => {
  // GitHub
  const ghCalls = [];
  const ghEnv = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({ id: threadId, projectId: "proj_gh", environmentId: "env_gh" }),
      },
      environments: {
        get: async () => ({ id: "env_gh", hostId: "host_1", path: "/repos/widget" }),
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
    experimental_callHostRpc: async ({ input }) => {
      ghCalls.push(input);
      if (input.tool === "git" && input.args[0] === "remote" && input.args[1] === "get-url") {
        return { exitCode: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
      }
      if (input.tool === "git" && input.args.includes("--porcelain=v2")) {
        return {
          exitCode: 0,
          stdout: [
            "# branch.oid abc",
            "# branch.head feat/cool",
            "# branch.upstream origin/feat/cool",
            "# branch.ab +0 -0",
            "",
          ].join("\0"),
          stderr: "",
        };
      }
      if (input.tool === "git" && input.args[0] === "remote") return { exitCode: 0, stdout: "origin\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "symbolic-ref") {
        return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: "1\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-parse") return { exitCode: 1, stdout: "", stderr: "" };
      if (input.tool === "gh" && input.args.includes("list")) {
        return { exitCode: 0, stdout: JSON.stringify([samplePrJson({ headBranch: "feat/cool" })]), stderr: "" };
      }
      if (input.tool === "gh" && input.args.includes("edit")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "gh" && input.args.includes("view")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify(
            samplePrJson({
              title: "Updated PR title",
              headBranch: "feat/cool",
            }),
          ),
          stderr: "",
        };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(ghEnv.bb);
  const ghRes = await ghEnv.harness.behavior.callRpc("runGitAction", {
    threadId: "thr_gh",
    github: "acme/widget",
    action: "update_pr",
    prTitle: " Updated PR title ",
    prBody: "New description",
  });
  assert.equal(ghRes.action, "update_pr");
  assert.equal(ghRes.pr.status, "updated");
  assert.equal(ghRes.pr.summary?.number, 42);
  assert.deepEqual(ghRes.toast, { title: "Updated PR #42", description: "Updated PR title" });
  const ghEdit = ghCalls.find((c) => c.tool === "gh" && c.args.includes("edit"));
  assert.ok(ghEdit);
  const ghEditPrIndex = ghEdit.args.indexOf("pr");
  assert.deepEqual(ghEdit.args.slice(ghEditPrIndex), ["pr", "edit", "42", "--title", "Updated PR title", "--body-file", "-"]);
  assert.equal(ghEdit.stdin, "New description");
  await ghEnv.harness.lifecycle.dispose();

  // GitLab
  const glCalls = [];
  const glEnv = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({ id: threadId, projectId: "proj_gl", environmentId: "env_gl" }),
      },
      environments: {
        get: async () => ({ id: "env_gl", hostId: "host_1", path: "/repos/proj" }),
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
    experimental_callHostRpc: async ({ input }) => {
      glCalls.push(input);
      if (input.tool === "git" && input.args[0] === "remote" && input.args[1] === "get-url") {
        return { exitCode: 0, stdout: "git@gitlab.com:group/proj.git\n", stderr: "" };
      }
      if (input.tool === "git" && input.args.includes("--porcelain=v2")) {
        return {
          exitCode: 0,
          stdout: [
            "# branch.oid abc",
            "# branch.head fix/pipeline",
            "# branch.upstream origin/fix/pipeline",
            "# branch.ab +0 -0",
            "",
          ].join("\0"),
          stderr: "",
        };
      }
      if (input.tool === "git" && input.args[0] === "remote") return { exitCode: 0, stdout: "origin\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "symbolic-ref") {
        return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "rev-list") return { exitCode: 0, stdout: "1\n", stderr: "" };
      if (input.tool === "git" && input.args[0] === "rev-parse") return { exitCode: 1, stdout: "", stderr: "" };
      if (input.tool === "glab" && input.args[0] === "api") {
        if (input.args.includes("PUT")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify(sampleMrJson({ title: "Updated MR title" })),
            stderr: "",
          };
        }
        const endpoint = input.args.find((arg) => typeof arg === "string" && arg.startsWith("projects/")) ?? "";
        if (endpoint.includes("/merge_requests/7")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify(sampleMrJson({ title: "Updated MR title" })),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: JSON.stringify([sampleMrJson()]), stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(glEnv.bb);
  const glRes = await glEnv.harness.behavior.callRpc("runGitAction", {
    threadId: "thr_gl",
    gitlab: "group/proj",
    action: "update_pr",
    prTitle: "Updated MR title",
    prBody: "New MR description",
  });
  assert.equal(glRes.pr.status, "updated");
  assert.equal(glRes.pr.summary?.number, 7);
  assert.deepEqual(glRes.toast, { title: "Updated MR !7", description: "Updated MR title" });
  const glUpdate = glCalls.find((c) => c.tool === "glab" && c.args.includes("PUT"));
  assert.ok(glUpdate, "expected glab PUT call for MR update");
  assert.deepEqual(JSON.parse(glUpdate.stdin), {
    title: "Updated MR title",
    description: "New MR description",
  });
  const headerIdx = glUpdate.args.indexOf("-H");
  assert.ok(headerIdx !== -1 && glUpdate.args[headerIdx + 1] === "Content-Type: application/json");
  await glEnv.harness.lifecycle.dispose();
});
