import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import hostEntry from "../dist/host.js";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, {
  combineHookOutput,
  parsePreCommitConfig,
  pyprojectDeclaresPreCommit,
  stripAnsi,
  summarizeHookOutput,
  tailOutput,
} from "../dist/server.js";

test("parsePreCommitConfig extracts hook ids and display names with comments and quoting", () => {
  const config = `
repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    rev: v0.6.0
    hooks:
      - id: ruff-format
        name: "Format Python"
        entry: ruff format
      - id: ruff
        # leading comment
        name: Ruff lint # inline comment
  - repo: local
    hooks:
      - id: 'type-check'
        name: Type check
        pass_filenames: false
      - id: ruff
        name: Duplicate ignored
  - repo: meta
    hooks:
      - id: check-hooks-apply
`;
  assert.deepEqual(parsePreCommitConfig(config), [
    { id: "ruff-format", name: "Format Python", source: "pre-commit" },
    { id: "ruff", name: "Ruff lint", source: "pre-commit" },
    { id: "type-check", name: "Type check", source: "pre-commit" },
    { id: "check-hooks-apply", name: "check-hooks-apply", source: "pre-commit" },
  ]);
  assert.deepEqual(parsePreCommitConfig("repos: []\n"), []);
});

test("pyprojectDeclaresPreCommit detects dependency declarations and ignores comments and similar names", () => {
  assert.equal(
    pyprojectDeclaresPreCommit(`
[project]
dependencies = ["requests>=2"]
[dependency-groups]
dev = [
  "pre-commit>=4.0.0",
]
`),
    true,
  );
  assert.equal(pyprojectDeclaresPreCommit('dependencies = ["pre-commit"]\n'), true);
  assert.equal(pyprojectDeclaresPreCommit('dev = ["pre-commit-hooks>=4"]\n'), false);
  assert.equal(pyprojectDeclaresPreCommit('# "pre-commit>=4"\ndependencies = []\n'), false);
  assert.equal(pyprojectDeclaresPreCommit('dependencies = ["pre-commit>=4"] # comment\n'), true);
});

test("resolvePreCommit selects uv only for a uv project that declares pre-commit", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mr-pre-commit-"));
  const context = { signal: new AbortController().signal };
  try {
    await writeFile(path.join(dir, "pyproject.toml"), '[project]\ndependencies = ["pre-commit>=4"]\n');
    assert.deepEqual(await hostEntry.handlers.resolvePreCommit({ cwd: dir }, context), {
      runner: "host",
    });

    await writeFile(path.join(dir, "uv.lock"), "version = 1\n");
    assert.deepEqual(await hostEntry.handlers.resolvePreCommit({ cwd: dir }, context), {
      runner: "uv",
    });

    await rm(path.join(dir, "uv.lock"));
    await writeFile(path.join(dir, "pyproject.toml"), '[tool.uv]\ndependency-groups = ["pre-commit"]\n');
    assert.deepEqual(await hostEntry.handlers.resolvePreCommit({ cwd: dir }, context), {
      runner: "uv",
    });

    await writeFile(path.join(dir, "pyproject.toml"), '[tool.uv]\ndev-dependencies = ["ruff"]\n');
    assert.deepEqual(await hostEntry.handlers.resolvePreCommit({ cwd: dir }, context), {
      runner: "host",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hook output helpers strip ANSI, tail, combine, and summarize statuses", () => {
  assert.equal(stripAnsi("\u001b[31merror\u001b[0m plain"), "error plain");
  assert.equal(combineHookOutput("out", "err"), "out\nerr");
  assert.equal(combineHookOutput("same", "same"), "same");
  assert.equal(tailOutput("abcdef", 4), "…\nef");
  assert.equal(
    summarizeHookOutput("pass", "ruff check...........................................................Passed"),
    "passed",
  );
  assert.equal(
    summarizeHookOutput("pass", "ruff format..................................(no files to check)Skipped"),
    "skipped",
  );
  assert.equal(summarizeHookOutput("fixed", "anything"), "files modified");
  assert.equal(
    summarizeHookOutput(
      "fail",
      "lint.................................................................Failed\n- hook id: lint\n- exit code: 1\nsrc/app.ts:3: missing semicolon",
    ),
    "src/app.ts:3: missing semicolon",
  );
});

function makeHookHost({ hooks, onPreCommit, rawHookResult = null, preCommitRunner = "host" }) {
  const execCalls = [];
  const state = { committed: false };
  const sentMessages = [];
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
            title: "Hook test",
          }),
        send: async (message) => {
          sentMessages.push(message);
          return { ok: true, delivery: "sent", messageSequence: 1 };
        },
      },
      environments: {
        get: async () => ({ id: "env_gh", hostId: "host_1", path: "/repos/widget" }),
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
    experimental_callHostRpc: async ({ method, input }) => {
      if (method === "discoverHooks") return { hooks };
      if (method === "resolvePreCommit") return { runner: preCommitRunner };
      execCalls.push(input);
      if (input.tool === "pre-commit" || input.tool === "uv") return onPreCommit(input, state);
      if (input.tool === "git" && input.args[0] === "remote" && input.args[1] === "get-url") {
        return { exitCode: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
      }
      if (input.tool === "git" && input.args.includes("--porcelain=v2")) {
        return {
          exitCode: 0,
          stdout: [
            "# branch.oid abc",
            "# branch.head feat/hooks",
            "1 .M N... 100644 100644 100644 a b a.ts",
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
      if (input.tool === "git" && input.args[0] === "rev-list") {
        return { exitCode: 0, stdout: "0\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "rev-parse" && input.args[1] === "--verify") {
        const ref = input.args[input.args.length - 1];
        return ref === "HEAD"
          ? { exitCode: 0, stdout: "abc\n", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "rev-parse" && input.args[1] === "HEAD") {
        return { exitCode: 0, stdout: "bbb444555666\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "diff" && input.args.includes("--diff-filter=U")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "diff" && input.args.includes("--cached")) {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "diff" && input.args[1] === "--numstat") {
        return { exitCode: 0, stdout: "1\t0\ta.ts\0", stderr: "" };
      }
      if (
        input.tool === "git" &&
        (input.args[0] === "reset" || input.args[0] === "add")
      ) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "commit") {
        state.committed = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "log") {
        return { exitCode: 0, stdout: "Hook-gated commit\n", stderr: "" };
      }
      if (input.tool === "git" && input.args[0] === "hook" && input.args[1] === "run") {
        return rawHookResult ?? { exitCode: 0, stdout: "raw hook ok\n", stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });
  return { bb, harness, execCalls, state, sentMessages };
}

test("checkoutStatus exposes discovered hooks and runGitHook runs one hook on changed files", async () => {
  const hookList = [
    { id: "lint", name: "Lint", source: "pre-commit" },
    { id: "test", name: "Tests", source: "pre-commit" },
  ];
  const preCommitCalls = [];
  const { bb, harness } = makeHookHost({
    hooks: hookList,
    onPreCommit: (input) => {
      preCommitCalls.push(input);
      return { exitCode: 1, stdout: "lint................................................................Failed\n- hook id: lint\n- exit code: 1\nsrc/a.ts:1: bad\n", stderr: "" };
    },
  });
  await plugin(bb);

  const statusRes = await harness.behavior.callRpc("checkoutStatus", {
    threadId: "thr_1",
    github: "acme/widget",
  });
  assert.deepEqual(statusRes.status?.hooks, hookList);

  const hookRes = await harness.behavior.callRpc("runGitHook", {
    threadId: "thr_1",
    github: "acme/widget",
    hookId: "lint",
  });
  assert.equal(hookRes.result.hookId, "lint");
  assert.equal(hookRes.result.status, "fail");
  assert.match(hookRes.result.summary, /bad/);
  assert.match(hookRes.result.outputTail, /src\/a\.ts:1: bad/);
  assert.deepEqual(preCommitCalls[0].args, ["run", "lint", "--files", "a.ts"]);

  await assert.rejects(
    () =>
      harness.behavior.callRpc("runGitHook", {
        threadId: "thr_1",
        github: "acme/widget",
        hookId: "missing",
      }),
    /No pre-commit hook named "missing"/,
  );

  await harness.lifecycle.dispose();
});

test("mr_hook_results exposes recorded hook successes and failures", async () => {
  const hookList = [
    { id: "lint", name: "Lint", source: "pre-commit" },
    { id: "test", name: "Tests", source: "pre-commit" },
  ];
  const { bb, harness } = makeHookHost({
    hooks: hookList,
    onPreCommit: (input) =>
      input.args[1] === "lint"
        ? {
            exitCode: 1,
            stdout: "lint........................Failed\n- hook id: lint\n- exit code: 1\nsrc/a.ts:1: bad\n",
            stderr: "",
          }
        : { exitCode: 0, stdout: "test........................Passed\n", stderr: "" },
  });
  await plugin(bb);

  await harness.behavior.callRpc("runGitHook", {
    threadId: "thr_1",
    github: "acme/widget",
    hookId: "lint",
  });
  await harness.behavior.callRpc("runGitHook", {
    threadId: "thr_1",
    github: "acme/widget",
    hookId: "test",
  });

  const raw = await harness.behavior.callAgentTool("mr_hook_results", {}, { threadId: "thr_1" });
  const results = JSON.parse(raw);
  assert.deepEqual(results.counts, { pass: 1, fixed: 0, fail: 1, total: 2 });
  assert.deepEqual(
    results.runs.map((run) => [run.hookId, run.hookName, run.status, run.source]),
    [
      ["test", "Tests", "pass", "run"],
      ["lint", "Lint", "fail", "run"],
    ],
  );
  assert.match(results.runs[1].outputTail, /src\/a\.ts:1: bad/);
  assert.equal(results.runs[1].repository, "acme/widget");

  const failuresOnly = JSON.parse(
    await harness.behavior.callAgentTool("mr_hook_results", { status: "fail" }, { threadId: "thr_1" }),
  );
  assert.deepEqual(failuresOnly.runs.map((run) => run.hookId), ["lint"]);

  await harness.behavior.callRpc("sendHookToAgent", {
    threadId: "thr_1",
    github: "acme/widget",
    hookId: "lint",
    hookName: "Lint",
    status: "fail",
    durationMs: results.runs[1].durationMs,
    summary: results.runs[1].summary,
    outputTail: results.runs[1].outputTail,
  });
  const afterSend = JSON.parse(
    await harness.behavior.callAgentTool("mr_hook_results", {}, { threadId: "thr_1" }),
  );
  assert.deepEqual(afterSend.counts, { pass: 1, fixed: 0, fail: 1, total: 2 });

  const empty = await harness.behavior.callAgentTool(
    "mr_hook_results",
    {},
    { threadId: "thr_other" },
  );
  assert.match(empty, /No pre-commit hook runs recorded/);

  await harness.lifecycle.dispose();
});

test("sendHookToAgent posts the failure output to the thread and records it", async () => {
  const { bb, harness, sentMessages } = makeHookHost({
    hooks: [{ id: "lint", name: "Lint", source: "pre-commit" }],
    onPreCommit: () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });
  await plugin(bb);

  const response = await harness.behavior.callRpc("sendHookToAgent", {
    threadId: "thr_1",
    github: "acme/widget",
    hookId: "lint",
    hookName: "Lint",
    status: "fail",
    durationMs: 1200,
    summary: "src/a.ts:1: bad",
    outputTail: "lint failed\nsrc/a.ts:1: bad",
  });
  assert.deepEqual(response, { sent: true });
  assert.equal(sentMessages.length, 1);
  const sent = sentMessages[0];
  assert.equal(sent.threadId, "thr_1");
  assert.equal(sent.mode, "auto");
  assert.equal(sent.input.length, 1);
  const text = sent.input[0].text;
  assert.match(text, /Pre-commit hook "Lint"/);
  assert.match(text, /failed in acme\/widget/);
  assert.match(text, /src\/a\.ts:1: bad/);
  assert.match(text, /Please inspect the failure/);

  const results = JSON.parse(
    await harness.behavior.callAgentTool("mr_hook_results", {}, { threadId: "thr_1" }),
  );
  assert.deepEqual(results.counts, { pass: 0, fixed: 0, fail: 1, total: 1 });
  assert.equal(results.runs[0].hookId, "lint");

  await harness.lifecycle.dispose();
});

test("runGitHook launches pre-commit through uv for uv-managed checkouts", async () => {
  const calls = [];
  const { bb, harness } = makeHookHost({
    hooks: [{ id: "lint", name: "Lint", source: "pre-commit" }],
    preCommitRunner: "uv",
    onPreCommit: (input) => {
      calls.push(input);
      return { exitCode: 0, stdout: "lint..........................................................Passed\n", stderr: "" };
    },
  });
  await plugin(bb);

  const res = await harness.behavior.callRpc("runGitHook", {
    threadId: "thr_1",
    github: "acme/widget",
    hookId: "lint",
  });
  assert.equal(res.result.status, "pass");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, "uv");
  assert.deepEqual(calls[0].args, [
    "run",
    "--offline",
    "--no-sync",
    "pre-commit",
    "run",
    "lint",
    "--files",
    "a.ts",
  ]);
  await harness.lifecycle.dispose();
});

test("commit runs uv-managed pre-commit hooks through uv", async () => {
  const calls = [];
  const { bb, harness } = makeHookHost({
    hooks: [{ id: "lint", name: "Lint", source: "pre-commit" }],
    preCommitRunner: "uv",
    onPreCommit: (input) => {
      calls.push(input);
      return { exitCode: 0, stdout: "lint..........................................................Passed\n", stderr: "" };
    },
  });
  await plugin(bb);

  const res = await harness.behavior.callRpc("runGitAction", {
    threadId: "thr_1",
    actionId: "act-uv",
    github: "acme/widget",
    action: "commit",
    commitMessage: "Use uv pre-commit",
  });
  assert.equal(res.commit.status, "created");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, "uv");
  assert.deepEqual(calls[0].args, ["run", "--offline", "--no-sync", "pre-commit", "run", "lint"]);
  await harness.lifecycle.dispose();
});

test("runGitHook runs a raw git pre-commit hook through git hook run", async () => {
  const { bb, harness, execCalls } = makeHookHost({
    hooks: [{ id: "pre-commit", name: "pre-commit", source: "git-hook" }],
    onPreCommit: () => {
      throw new Error("should not call pre-commit");
    },
    rawHookResult: { exitCode: 1, stdout: "", stderr: "raw hook rejected\n" },
  });
  await plugin(bb);
  const res = await harness.behavior.callRpc("runGitHook", {
    threadId: "thr_1",
    github: "acme/widget",
    hookId: "pre-commit",
  });
  assert.equal(res.result.status, "fail");
  assert.equal(res.result.outputTail, "raw hook rejected");
  const call = execCalls.find((input) => input.tool === "git" && input.args[0] === "hook");
  assert.deepEqual(call.args, ["hook", "run", "pre-commit"]);
  await harness.lifecycle.dispose();
});

test("commit runs hooks sequentially, restages formatter fixes, and skips git's duplicate hook run", async () => {
  const hooks = [
    { id: "format", name: "Format", source: "pre-commit" },
    { id: "test", name: "Tests", source: "pre-commit" },
  ];
  const preCommitCalls = [];
  const { bb, harness, execCalls } = makeHookHost({
    hooks,
    onPreCommit: (input) => {
      preCommitCalls.push(input);
      if (input.args[1] === "format") {
        return {
          exitCode: 1,
          stdout: "format....................................................Failed\n- hook id: format\n- files were modified by this hook\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "test..........................................................Passed\n", stderr: "" };
    },
  });
  await plugin(bb);

  const res = await harness.behavior.callRpc("runGitAction", {
    threadId: "thr_1",
    actionId: "act-hooks",
    github: "acme/widget",
    action: "commit",
    commitMessage: "Gate commits on hooks",
  });

  assert.equal(res.commit.status, "created");
  assert.deepEqual(
    res.commit.hooks?.map((hook) => [hook.hookId, hook.status]),
    [
      ["format", "fixed"],
      ["test", "pass"],
    ],
  );
  assert.deepEqual(preCommitCalls.map((call) => call.args), [
    ["run", "format"],
    ["run", "test"],
  ]);
  const addCalls = execCalls.filter((call) => call.tool === "git" && call.args[0] === "add");
  assert.equal(addCalls.length, 2, "initial stage plus restage after formatter fix");
  const commitCall = execCalls.find((call) => call.tool === "git" && call.args[0] === "commit");
  assert.ok(commitCall.args.includes("--no-verify"));
  assert.equal(commitCall.stdin, "Gate commits on hooks");

  const hookSignals = harness.realtimeSignals
    .filter((signal) => signal.channel === "merge-requests-git-progress")
    .map((signal) => signal.payload)
    .filter((payload) => payload.hook != null)
    .map((payload) => [payload.hook.hookId, payload.hook.status]);
  assert.deepEqual(hookSignals, [
    ["format", "running"],
    ["format", "fixed"],
    ["test", "running"],
    ["test", "pass"],
  ]);

  await harness.lifecycle.dispose();
});

test("a failing hook blocks the commit before git commit runs", async () => {
  const { bb, harness, execCalls, state } = makeHookHost({
    hooks: [{ id: "lint", name: "Lint", source: "pre-commit" }],
    onPreCommit: () => ({
      exitCode: 1,
      stdout: "lint..........................................................Failed\n- hook id: lint\n- exit code: 1\nsrc/a.ts:1: bad lint\n",
      stderr: "",
    }),
  });
  await plugin(bb);

  await assert.rejects(
    () =>
      harness.behavior.callRpc("runGitAction", {
        threadId: "thr_1",
        actionId: "act-fail",
        github: "acme/widget",
        action: "commit",
        commitMessage: "Should not land",
      }),
    /Pre-commit hook failed: lint/,
  );
  assert.equal(state.committed, false);
  assert.equal(
    execCalls.some((call) => call.tool === "git" && call.args[0] === "commit"),
    false,
  );
  const results = JSON.parse(
    await harness.behavior.callAgentTool("mr_hook_results", {}, { threadId: "thr_1" }),
  );
  assert.deepEqual(results.counts, { pass: 0, fixed: 0, fail: 1, total: 1 });
  assert.equal(results.runs[0].source, "commit");
  assert.match(results.runs[0].outputTail, /src\/a\.ts:1: bad lint/);

  await harness.lifecycle.dispose();
});
