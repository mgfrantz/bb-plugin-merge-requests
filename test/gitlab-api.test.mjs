import assert from "node:assert/strict";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../dist/server.js";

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

function hasJsonContentTypeHeader(args) {
  for (let i = 0; i < args.length - 1; i++) {
    if ((args[i] === "-H" || args[i] === "--header") && args[i + 1] === "Content-Type: application/json") {
      return true;
    }
  }
  return false;
}

test("GitLab REST requests with a body include Content-Type: application/json and GET requests omit it", async () => {
  const execCalls = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "merge-requests",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_1" }) },
    },
    experimental_callHostRpc: async ({ input }) => {
      execCalls.push(input);
      if (input.tool === "glab" && input.args[0] === "api") {
        if (input.args.includes("graphql")) {
          return { exitCode: 0, stdout: JSON.stringify({ data: { mergeRequestRequestChanges: { errors: [] } } }), stderr: "" };
        }
        if (input.args.includes("POST") || input.args.includes("PUT")) {
          return { exitCode: 0, stdout: JSON.stringify(sampleMrJson()), stderr: "" };
        }
        if (input.args.some((arg) => arg.includes("/merge_requests?"))) {
          return { exitCode: 0, stdout: JSON.stringify([sampleMrJson()]), stderr: "" };
        }
        return { exitCode: 0, stdout: JSON.stringify(sampleMrJson()), stderr: "" };
      }
      throw new Error(`Unexpected exec: ${JSON.stringify(input)}`);
    },
  });

  await plugin(bb);

  // 1. GET request (list) has no body and should not pass --input or Content-Type header
  await harness.behavior.callRpc("list", {
    gitlab: "group/proj",
    state: "open",
    limit: 10,
  });
  const getCall = execCalls.find((c) => c.tool === "glab" && c.args.some((a) => a.includes("/merge_requests?")));
  assert.ok(getCall, "expected glab GET call for list");
  assert.equal(getCall.stdin, null);
  assert.equal(getCall.args.includes("--input"), false);
  assert.equal(hasJsonContentTypeHeader(getCall.args), false);

  // 2. POST request with body (comment) includes --input - and -H "Content-Type: application/json"
  await harness.behavior.callRpc("comment", {
    gitlab: "group/proj",
    number: 7,
    body: "Looks good!",
  });
  const commentCall = execCalls.find((c) => c.tool === "glab" && c.args.some((a) => a.endsWith("/merge_requests/7/notes")));
  assert.ok(commentCall, "expected glab POST call for comment");
  assert.ok(commentCall.args.includes("--input"), "expected --input flag");
  assert.ok(hasJsonContentTypeHeader(commentCall.args), `expected Content-Type header in args: ${JSON.stringify(commentCall.args)}`);
  assert.deepEqual(JSON.parse(commentCall.stdin), { body: "Looks good!" });

  // 3. PUT request with body (merge) includes --input - and -H "Content-Type: application/json"
  await harness.behavior.callRpc("merge", {
    gitlab: "group/proj",
    number: 7,
    method: "squash",
    auto: false,
    disableAuto: false,
    deleteBranch: true,
    expectedHeadSha: "abc1234567890",
  });
  const mergeCall = execCalls.find((c) => c.tool === "glab" && c.args.some((a) => a.endsWith("/merge_requests/7/merge")));
  assert.ok(mergeCall, "expected glab PUT call for merge");
  assert.ok(mergeCall.args.includes("--input"), "expected --input flag");
  assert.ok(hasJsonContentTypeHeader(mergeCall.args), `expected Content-Type header in args: ${JSON.stringify(mergeCall.args)}`);
  assert.deepEqual(JSON.parse(mergeCall.stdin), {
    merge_when_pipeline_succeeds: false,
    should_remove_source_branch: true,
    squash: true,
    sha: "abc1234567890",
  });

  // 4. GraphQL mutation (request-changes) still uses glab api graphql without modifying its flags
  await harness.behavior.callRpc("review", {
    gitlab: "group/proj",
    number: 7,
    verdict: "request-changes",
  });
  const gqlCall = execCalls.find((c) => c.tool === "glab" && c.args[1] === "graphql");
  assert.ok(gqlCall, "expected glab graphql call for request-changes");
  assert.equal(hasJsonContentTypeHeader(gqlCall.args), false);

  await harness.lifecycle.dispose();
});
