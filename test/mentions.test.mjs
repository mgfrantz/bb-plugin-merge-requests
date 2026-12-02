import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../dist/server.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SAMPLE_PRS = [
  {
    number: 2,
    title: "Merge Requests side panel: thread tab action + repo detection",
    url: "https://github.com/mgfrantz/bb-plugin-merge-requests/pull/2",
    state: "MERGED",
    isDraft: false,
    headRefName: "side-panel-tab",
    baseRefName: "pre-side-panel",
    author: { login: "mgfrantz" },
    updatedAt: "2026-11-30T23:39:08Z",
  },
  {
    number: 3,
    title: "Add hash mention autocomplete for PRs",
    url: "https://github.com/mgfrantz/bb-plugin-merge-requests/pull/3",
    state: "OPEN",
    isDraft: false,
    headRefName: "hash-mentions",
    baseRefName: "main",
    author: { login: "mgfrantz" },
    updatedAt: "2026-11-30T23:45:00Z",
  },
  {
    number: 1,
    title: "Smoke: verify the merge-requests plugin lifecycle",
    url: "https://github.com/mgfrantz/bb-plugin-merge-requests/pull/1",
    state: "MERGED",
    isDraft: false,
    headRefName: "plugin-smoke-test",
    baseRefName: "main",
    author: { login: "mgfrantz" },
    updatedAt: "2026-11-30T21:47:21Z",
  },
];

function makeDetailRaw(number) {
  const base = SAMPLE_PRS.find((pr) => pr.number === number) ?? {
    number,
    title: `Historical PR #${number}`,
    url: `https://github.com/mgfrantz/bb-plugin-merge-requests/pull/${number}`,
    state: "CLOSED",
    isDraft: false,
    headRefName: `old-${number}`,
    baseRefName: "main",
    author: { login: "mgfrantz" },
    updatedAt: "2026-10-01T00:00:00Z",
  };
  return {
    ...base,
    createdAt: base.updatedAt,
    mergedAt: base.state === "MERGED" ? base.updatedAt : null,
    closedAt: base.state !== "OPEN" ? base.updatedAt : null,
    additions: 120,
    deletions: 40,
    changedFiles: 4,
    labels: [{ name: "enhancement", color: "a2eeef" }],
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    autoMergeRequest: null,
    body: "Detailed PR description.",
    reviews: [],
    assignees: [],
    reviewRequests: [],
    statusCheckRollup: [],
    headRefOid: "abcdef1234567890",
    commits: [],
  };
}

test("registers # mention provider, detects personal-workspace child repo, ranks #2 first, caches, and resolves context", async () => {
  const execCalls = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: {
        config: async () => ({ primaryHostId: "host_primary" }),
      },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_personal",
            environmentId: "env_ws",
          }),
      },
      environments: {
        get: async () => ({
          id: "env_ws",
          hostId: "host_linux",
          path: "/workspaces/thr_1",
        }),
      },
      hosts: {
        directory: async ({ path: dirPath }) => ({
          directory: dirPath,
          parent: "/workspaces",
          roots: ["/workspaces"],
          entries: [
            { kind: "directory", name: "bb-plugin-merge-requests", path: "/workspaces/thr_1/bb-plugin-merge-requests" },
          ],
        }),
      },
    },
    experimental_callHostRpc: async ({ method, input }) => {
      assert.equal(method, "exec");
      execCalls.push(input);
      if (input.tool === "git" && input.args[0] === "remote") {
        if (input.cwd === "/workspaces/thr_1") {
          return { exitCode: 128, stdout: "", stderr: "not a git repository" };
        }
        if (input.cwd === "/workspaces/thr_1/bb-plugin-merge-requests") {
          return { exitCode: 0, stdout: "https://github.com/mgfrantz/bb-plugin-merge-requests.git\n", stderr: "" };
        }
      }
      if (input.tool === "gh" && input.args.includes("list")) {
        return { exitCode: 0, stdout: JSON.stringify(SAMPLE_PRS), stderr: "" };
      }
      if (input.tool === "gh" && input.args.includes("view")) {
        const number = Number(input.args[input.args.indexOf("view") + 1]);
        return { exitCode: 0, stdout: JSON.stringify(makeDetailRaw(number)), stderr: "" };
      }
      if (input.tool === "gh" && input.args[0] === "api") {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);

  assert.equal(harness.registrations.mentionProviders.length, 1);
  const provider = harness.registrations.mentionProviders[0];
  assert.equal(provider.id, "mr");
  assert.equal(provider.label, "Merge Requests");
  assert.deepEqual(provider.triggers, ["#"]);

  // Empty query returns open PRs first, then merged/closed.
  const allItems = await provider.search({
    trigger: "#",
    query: "",
    projectId: "proj_personal",
    threadId: "thr_1",
  });
  assert.equal(allItems.length, 3);
  assert.match(allItems[0].title, /^#3 /);
  assert.match(allItems[1].title, /^#2 /);
  assert.equal(allItems[1].icon, "GitMerge");
  assert.match(allItems[1].subtitle ?? "", /merged/);
  assert.ok(!allItems[1].id.includes(":"), "item id must not contain colons");

  // Typing `#2` hits cache (no second `gh pr list` call!) and puts #2 first.
  const callsBeforeQuery = execCalls.length;
  const twoItems = await provider.search({
    trigger: "#",
    query: "2",
    projectId: "proj_personal",
    threadId: "thr_1",
  });
  assert.equal(execCalls.length, callsBeforeQuery, "cached search should not re-run gh/git");
  assert.equal(twoItems.length, 1);
  assert.match(twoItems[0].title, /^#2 Merge Requests side panel/);

  // Explicit older PR number (#99) falls back to single-PR view lookup.
  const ninetyNine = await provider.search({
    trigger: "#",
    query: "99",
    projectId: "proj_personal",
    threadId: "thr_1",
  });
  assert.equal(ninetyNine.length, 1);
  assert.match(ninetyNine[0].title, /^#99 Historical PR #99/);

  // Resolving #2 expands into full agent-only context.
  const resolved = await provider.resolve(twoItems[0].id);
  assert.match(resolved.context, /Referenced GitHub pull request mgfrantz\/bb-plugin-merge-requests#2/);
  assert.match(resolved.context, /Head SHA: abcdef1234567890/);
  assert.match(resolved.context, /Detailed PR description\./);

  // Invalid item ids reject cleanly.
  await assert.rejects(() => provider.resolve("bogus-id"), /Invalid merge-request mention id/);

  await harness.lifecycle.dispose();
});

test("# mention provider works in new-thread composer via project.gitRemoteUrl", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: {
        config: async () => ({ primaryHostId: "host_primary" }),
      },
      projects: {
        get: async () => ({
          id: "proj_repo",
          name: "bb-plugin-merge-requests",
          kind: "standard",
          gitRemoteUrl: "git@github.com:mgfrantz/bb-plugin-merge-requests.git",
          sources: [{ id: "src_1", projectId: "proj_repo", hostId: "host_mac", path: "/repos/mr", isDefault: true, type: "local_path", createdAt: 0, updatedAt: 0 }],
          createdAt: 0,
          defaultExecutionOptions: null,
        }),
      },
    },
    experimental_callHostRpc: async ({ input }) => {
      if (input.tool === "gh" && input.args.includes("list")) {
        return { exitCode: 0, stdout: JSON.stringify(SAMPLE_PRS), stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);
  const provider = harness.registrations.mentionProviders[0];
  const items = await provider.search({
    trigger: "#",
    query: "side-panel",
    projectId: "proj_repo",
    threadId: null,
  });
  assert.equal(items.length, 1);
  assert.match(items[0].title, /^#2 /);

  await harness.lifecycle.dispose();
});

test("# mention provider formats GitLab merge requests and resolves via glab", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: {
        config: async () => ({ primaryHostId: "host_primary" }),
      },
      projects: {
        get: async () => ({
          id: "proj_gl",
          name: "my-gitlab-app",
          kind: "standard",
          gitRemoteUrl: "https://gitlab.com/team/sub/my-gitlab-app.git",
          sources: [],
          createdAt: 0,
          defaultExecutionOptions: null,
        }),
      },
    },
    experimental_callHostRpc: async ({ input }) => {
      if (input.tool === "glab" && input.args[0] === "api") {
        const apiPath = input.args[input.args.length - 1];
        if (apiPath.includes("merge_requests?")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                iid: 14,
                title: "Refactor billing worker",
                web_url: "https://gitlab.com/team/sub/my-gitlab-app/-/merge_requests/14",
                state: "opened",
                draft: true,
                source_branch: "feat/billing",
                target_branch: "main",
                author: { username: "alice" },
                updated_at: "2026-11-30T22:00:00Z",
              },
            ]),
            stderr: "",
          };
        }
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);
  const provider = harness.registrations.mentionProviders[0];
  const items = await provider.search({
    trigger: "#",
    query: "14",
    projectId: "proj_gl",
    threadId: null,
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "!14 Refactor billing worker");
  assert.match(items[0].subtitle ?? "", /draft · feat\/billing → main · @alice/);

  await harness.lifecycle.dispose();
});

test("remembers contributed/recent repos in KV across reloads, merges BB projects, supports forget, and powers cross-repo # mentions", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: {
        config: async () => ({ primaryHostId: "host_primary" }),
      },
      projects: {
        list: async () => [
          {
            id: "proj_api",
            name: "predoc-api",
            kind: "standard",
            gitRemoteUrl: "git@github.com:predoc/predoc-api.git",
            sources: [],
            createdAt: 1000,
            defaultExecutionOptions: null,
          },
          {
            id: "proj_mr",
            name: "bb-plugin-merge-requests",
            kind: "standard",
            gitRemoteUrl: "https://github.com/mgfrantz/bb-plugin-merge-requests.git",
            sources: [],
            createdAt: 900,
            defaultExecutionOptions: null,
          },
        ],
      },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_personal",
            environmentId: null,
          }),
      },
    },
    experimental_callHostRpc: async ({ input }) => {
      if (input.tool === "gh" && input.args.includes("comment")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "gh" && input.args.includes("list")) {
        const repoIdx = input.args.indexOf("-R");
        const repo = repoIdx >= 0 ? input.args[repoIdx + 1] : "";
        if (repo === "predoc/predoc-api") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                number: 42,
                title: "Fix batch ingestion timeout",
                url: "https://github.com/predoc/predoc-api/pull/42",
                state: "OPEN",
                isDraft: false,
                headRefName: "fix/timeout",
                baseRefName: "main",
                author: { login: "mgfrantz" },
                updatedAt: "2026-11-30T23:50:00Z",
              },
            ]),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: JSON.stringify(SAMPLE_PRS), stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);

  // Contribute to mgfrantz/bb-plugin-merge-requests via mr_comment tool.
  await harness.behavior.callAgentTool("mr_comment", {
    github: "mgfrantz/bb-plugin-merge-requests",
    number: 2,
    body: "Looks great!",
  });

  // View/list a second repo outside BB projects via RPC.
  await harness.behavior.callRpc("list", {
    github: "acme/extra-tool",
    state: "open",
    limit: 10,
  });

  // Reload the plugin to verify KV persistence across restarts/reloads.
  const reloaded = await harness.lifecycle.reload(plugin);

  const reposResult = await reloaded.harness.behavior.callRpc("repositories", null);
  assert.equal(reposResult.current, null);
  assert.deepEqual(
    reposResult.repositories.map((r) => ({ repository: r.repository, source: r.source, projectName: r.projectName })),
    [
      { repository: "mgfrantz/bb-plugin-merge-requests", source: "contributed", projectName: "bb-plugin-merge-requests" },
      { repository: "acme/extra-tool", source: "recent", projectName: null },
      { repository: "predoc/predoc-api", source: "project", projectName: "predoc-api" },
    ],
  );

  // In a thread with no git checkout, `#` falls back to remembered repos with repo-prefixed titles.
  const provider = reloaded.harness.registrations.mentionProviders[0];
  const fallbackItems = await provider.search({
    trigger: "#",
    query: "42",
    projectId: null,
    threadId: "thr_empty",
  });
  assert.equal(fallbackItems.length, 1);
  assert.match(fallbackItems[0].title, /^predoc-api#42 Fix batch ingestion timeout/);

  // Forgetting acme/extra-tool removes it from the remembered list.
  const forgot = await reloaded.harness.behavior.callRpc("forgetRepository", {
    provider: "github",
    host: null,
    repository: "acme/extra-tool",
  });
  assert.equal(forgot.removed, true);
  const afterForget = await reloaded.harness.behavior.callRpc("repositories", null);
  assert.ok(!afterForget.repositories.some((r) => r.repository === "acme/extra-tool"));

  await reloaded.harness.lifecycle.dispose();
});

test("package uses only public SDK imports", async () => {
  const scan = await experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
    allow: [/^react$/, /^sonner$/, /^@radix-ui\/react-(?:dialog|dropdown-menu)$/],
  });
  assert.deepEqual(scan.violations, []);
  assert.deepEqual(scan.privateDependencies, []);
});
