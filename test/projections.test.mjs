import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import hostEntry from "../dist/host.js";
import plugin, {
  formatProjectionFeedbackPrompt,
  normalizeComparisonDocument,
  normalizeExtractionDocument,
  projectionTargetDigest,
  starterProjectionDefinition,
} from "../dist/server.js";

const signal = new AbortController().signal;

function sampleComparison() {
  return {
    format: "projections.comparison",
    version: 0,
    before: {
      projection: { id: "services", title: "Services", renderer: "graph" },
      extraction: {
        schema: "graph/v0",
        entities: [
          {
            id: "svc:api",
            kind: "service",
            label: "API",
            data: { port: 80, owner: "core" },
            evidence: [{ kind: "file", source: "services/api.yaml", location: { line: 3 } }],
          },
          {
            id: "svc:db",
            kind: "database",
            label: "Orders DB",
            data: { engine: "postgres" },
            evidence: [{ kind: "file", source: "infra/db.yaml", location: { line: 1 } }],
          },
        ],
        relationships: [
          {
            id: "rel:api-db",
            kind: "dependsOn",
            from: "svc:api",
            to: "svc:db",
            data: { protocol: "tcp" },
            evidence: [{ kind: "file", source: "services/api.yaml", location: { line: 12 } }],
          },
        ],
      },
    },
    after: {
      projection: { id: "services", title: "Services", renderer: "graph" },
      extraction: {
        schema: "graph/v0",
        entities: [
          {
            id: "svc:api",
            kind: "service",
            label: "API",
            data: { port: 443, owner: "core" },
            evidence: [{ kind: "file", source: "services/api.yaml", location: { line: 3 } }],
          },
          {
            id: "svc:db",
            kind: "database",
            label: "Orders DB",
            data: { engine: "postgres" },
            evidence: [{ kind: "file", source: "infra/db.yaml", location: { line: 1 } }],
          },
          {
            id: "svc:cache",
            kind: "cache",
            label: "Redis",
            data: { ttlSeconds: 300 },
            evidence: [{ kind: "file", source: "services/cache.yaml", location: { line: 2 } }],
          },
        ],
        relationships: [
          {
            id: "rel:api-cache",
            kind: "dependsOn",
            from: "svc:api",
            to: "svc:cache",
            data: { protocol: "redis" },
            evidence: [{ kind: "file", source: "services/api.yaml", location: { line: 15 } }],
          },
        ],
      },
    },
    comparison: {
      changes: [
        {
          id: "svc:api",
          collection: "entities",
          before: ["svc:api"],
          after: ["svc:api"],
          status: "modified",
          correspondence: "exact",
          summary: "API now listens on HTTPS",
        },
        {
          id: "svc:db",
          collection: "entities",
          before: ["svc:db"],
          after: ["svc:db"],
          status: "unchanged",
          correspondence: "exact",
          varied: [{ path: "/data/ignored", within: true }],
        },
        {
          id: "svc:cache",
          collection: "entities",
          before: [],
          after: ["svc:cache"],
          status: "added",
          correspondence: "none",
        },
        {
          id: "rel:api-cache",
          collection: "relationships",
          before: [],
          after: ["rel:api-cache"],
          status: "added",
          correspondence: "none",
        },
        {
          id: "rel:api-db",
          collection: "relationships",
          before: ["rel:api-db"],
          after: [],
          status: "removed",
          correspondence: "none",
        },
      ],
      steps: [
        { changes: ["rel:api-db"], kind: "remove", summary: "Drop the old database link" },
        { changes: ["svc:api"], kind: "restructure", summary: "Move the API to HTTPS" },
        { changes: ["svc:cache", "rel:api-cache"], kind: "add", summary: "Add cache" },
      ],
    },
    comparator: { id: "default", digest: "sha256:" + "0".repeat(64) },
    notices: ["Definitions differ between revisions."],
  };
}

test("normalizeComparisonDocument maps items, steps, fields, evidence, and annotations", () => {
  const meta = {
    baseRef: "refs/remotes/origin/main",
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    headLabel: "working tree",
    dirty: true,
  };
  const review = normalizeComparisonDocument(sampleComparison(), meta);
  assert.equal(review.projection.title, "Services");
  assert.equal(review.projection.schema, "graph/v0");
  assert.equal(review.status, "changed");
  assert.deepEqual(review.counts, {
    added: 2,
    removed: 1,
    modified: 1,
    renamed: 0,
    varied: 1,
    present: 0,
    total: 5,
  });
  assert.deepEqual(
    review.changes.map((change) => change.id),
    ["rel:api-db", "svc:api", "svc:cache", "rel:api-cache", "svc:db"],
  );
  const api = review.changes.find((change) => change.id === "svc:api");
  assert.equal(api.label, "API");
  assert.equal(api.kind, "entity");
  assert.deepEqual(api.fields, [{ path: "/data/port", before: "80", after: "443" }]);
  assert.deepEqual(api.evidence, [{ path: "services/api.yaml", line: 3 }]);
  assert.deepEqual(api.target, { kind: "entity", id: "svc:api", side: "after" });
  assert.equal(api.targetDigest, projectionTargetDigest(sampleComparison().after.extraction.entities[0]));
  assert.equal(api.step, 1);

  const addedRelationship = review.changes.find((change) => change.id === "rel:api-cache");
  assert.equal(addedRelationship.label, "API → Redis");
  assert.equal(addedRelationship.kind, "relationship");
  assert.equal(addedRelationship.target.kind, "relationship");

  const removedRelationship = review.changes.find((change) => change.id === "rel:api-db");
  assert.equal(removedRelationship.target.side, "before");
  assert.equal(removedRelationship.label, "API → Orders DB");

  const varied = review.changes.find((change) => change.id === "svc:db");
  assert.equal(varied.varied, true);
  assert.equal(varied.step, null);

  assert.deepEqual(review.notices, ["Definitions differ between revisions."]);
  assert.equal(review.range.baseRef, "refs/remotes/origin/main");
});

test("normalizeComparisonDocument truncates changes and updates notices", () => {
  const meta = {
    baseRef: "main",
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    headLabel: "working tree",
    dirty: false,
  };
  const review = normalizeComparisonDocument(sampleComparison(), meta, 2);
  assert.equal(review.changes.length, 2);
  assert.equal(review.truncated, true);
  assert.equal(review.totalChanges, 5);
  assert.equal(review.counts.modified, 1);
  assert.ok(review.notices.some((notice) => notice.includes("Showing the first 2 of 5 changes")));
});

test("normalizeExtractionDocument turns a working-tree extraction into present items", () => {
  const doc = {
    format: "projections.extraction",
    version: 0,
    projection: { id: "services", title: "Services", renderer: { bundle: ".projections/services/renderer/dist" } },
    extraction: {
      schema: "graph/v0",
      entities: [
        {
          id: "svc:api",
          kind: "service",
          label: "API",
          data: { port: 443 },
          evidence: [{ source: "services/api.yaml", location: { line: 3 } }],
        },
      ],
      relationships: [],
    },
  };
  const review = normalizeExtractionDocument(doc, {
    baseRef: null,
    baseCommit: null,
    headCommit: "b".repeat(40),
    headLabel: "working tree",
    dirty: true,
  });
  assert.equal(review.mode, "current");
  assert.equal(review.status, "current");
  assert.equal(review.projection.renderer, "custom");
  assert.equal(review.counts.present, 1);
  assert.equal(review.changes[0].status, "present");
  assert.equal(review.changes[0].label, "API");
  assert.deepEqual(review.changes[0].evidence, [{ path: "services/api.yaml", line: 3 }]);
});

test("formatProjectionFeedbackPrompt keeps target, evidence, and note together", () => {
  const prompt = formatProjectionFeedbackPrompt({
    projectionId: "services",
    projectionTitle: "Services",
    rangeLabel: "origin/main (abc12345) → working tree (dirty)",
    items: [
      {
        label: "API",
        kind: "entity",
        status: "Changed",
        summary: "API now listens on HTTPS",
        note: "Keep the old port reachable during the migration.",
        target: { kind: "entity", id: "svc:api", side: "after" },
        evidence: ["services/api.yaml:3"],
      },
    ],
  });
  assert.match(prompt, /Services \(services\)/);
  assert.match(prompt, /origin\/main \(abc12345\) → working tree \(dirty\)/);
  assert.match(prompt, /\[Changed\] entity: API/);
  assert.match(prompt, /Evidence: services\/api\.yaml:3/);
  assert.match(prompt, /Keep the old port reachable/);
});

test("starterProjectionDefinition is a valid built-in repository-map definition", () => {
  const definition = JSON.parse(starterProjectionDefinition("repository-map", "Repository map"));
  assert.equal(definition.id, "repository-map");
  assert.equal(definition.title, "Repository map");
  assert.equal(definition.extractor, "repository-map");
  assert.equal(definition.renderer, "file-packing");
});

test("host projections methods scan, scaffold, and persist annotations in .projections", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mr-projections-"));
  try {
    execFileSync("git", ["init", "-q", root]);
    const nested = path.join(root, "packages", "app");
    await mkdir(nested, { recursive: true });
    await mkdir(path.join(root, ".projections", "services"), { recursive: true });
    await writeFile(
      path.join(root, ".projections", "services", "projection.json"),
      JSON.stringify({ id: "services", title: "Services", extractor: "repository-map", renderer: "graph" }),
    );
    await mkdir(path.join(root, ".projections", "custom"), { recursive: true });
    await writeFile(
      path.join(root, ".projections", "custom", "projection.json"),
      JSON.stringify({ id: "custom", extractor: { command: ["node", "x.mjs"] }, renderer: "graph" }),
    );
    await mkdir(path.join(root, ".projections", "broken"), { recursive: true });
    await writeFile(path.join(root, ".projections", "broken", "projection.json"), "{not json");
    await mkdir(path.join(root, ".projections", ".bb"), { recursive: true });
    await writeFile(
      path.join(root, ".projections", "shared.txt"),
      "not a definition",
    );

    const workspace = await hostEntry.handlers.projectionsWorkspace({ cwd: nested }, { signal });
    assert.equal(workspace.root, root);
    assert.equal(workspace.definitionDirectory, ".projections");
    assert.deepEqual(
      workspace.definitions.map((entry) => [entry.id, entry.needsTrust, entry.extractor]),
      [
        ["custom", true, "custom"],
        ["services", false, "repository-map"],
      ],
    );
    assert.equal(workspace.invalidDefinitions.length, 1);
    assert.match(workspace.invalidDefinitions[0].path, /broken\/projection\.json$/);

    const created = await hostEntry.handlers.projectionsSetup(
      { cwd: root, id: "repository-map", title: "Repository map" },
      { signal },
    );
    assert.ok(created.definitions.some((entry) => entry.id === "repository-map"));
    const definitionFile = path.join(root, ".projections", "repository-map", "projection.json");
    assert.equal(JSON.parse(await readFile(definitionFile, "utf8")).renderer, "file-packing");
    await assert.rejects(
      hostEntry.handlers.projectionsSetup(
        { cwd: root, id: "repository-map", title: "Repository map" },
        { signal },
      ),
      /already exists/,
    );

    const annotation = {
      id: "ann-1",
      projectionId: "services",
      target: { kind: "entity", id: "svc:api", side: "after" },
      targetDigest: "sha256:" + "a".repeat(64),
      label: "API",
      note: "Check the port.",
      createdAt: "2026-12-15T00:00:00.000Z",
      range: { mode: "changes", baseRef: "main", baseCommit: "a".repeat(40), headCommit: "b".repeat(40) },
    };
    const saved = await hostEntry.handlers.projectionsSaveAnnotations(
      { cwd: root, annotations: [annotation] },
      { signal },
    );
    assert.equal(saved.annotationsFile, ".projections/.bb/projections-annotations.json");
    const reloaded = await hostEntry.handlers.projectionsWorkspace({ cwd: root }, { signal });
    assert.deepEqual(reloaded.annotations, [annotation]);
    const raw = JSON.parse(
      await readFile(path.join(root, ".projections", ".bb", "projections-annotations.json"), "utf8"),
    );
    assert.equal(raw.format, "bb.projections.annotations");
    assert.equal(raw.annotations[0].note, "Check the port.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("host projections methods read an existing .github/projections repo and keep annotations there", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mr-projections-legacy-"));
  try {
    execFileSync("git", ["init", "-q", root]);
    await mkdir(path.join(root, ".github", "projections", "api"), { recursive: true });
    await writeFile(
      path.join(root, ".github", "projections", "api", "projection.json"),
      JSON.stringify({ id: "api", title: "Public API", extractor: "typescript-public-api", renderer: "api" }),
    );
    const workspace = await hostEntry.handlers.projectionsWorkspace({ cwd: root }, { signal });
    assert.equal(workspace.definitionDirectory, ".github/projections");
    assert.equal(workspace.definitions[0].id, "api");
    assert.equal(workspace.annotationsFile, ".github/projections/.bb/projections-annotations.json");
    const saved = await hostEntry.handlers.projectionsSaveAnnotations(
      { cwd: root, annotations: [] },
      { signal },
    );
    assert.equal(saved.annotationsFile, ".github/projections/.bb/projections-annotations.json");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function makeProjectionHost() {
  const sentMessages = [];
  const comparison = sampleComparison();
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
            title: "Projections test",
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
      if (method === "projectionsWorkspace") {
        return {
          root: "/repos/widget",
          definitionDirectory: ".projections",
          definitions: [
            {
              id: "services",
              title: "Services",
              directory: ".projections/services",
              definitionFile: ".projections/services/projection.json",
              extractor: "repository-map",
              renderer: "graph",
              needsTrust: false,
            },
          ],
          invalidDefinitions: [],
          annotations: [],
          annotationsFile: ".projections/.bb/projections-annotations.json",
        };
      }
      if (method === "projectionsSaveAnnotations") {
        return {
          annotations: input.annotations,
          annotationsFile: ".projections/.bb/projections-annotations.json",
        };
      }
      if (method !== "exec") throw new Error(`unexpected host method ${method}`);
      if (input.tool === "projections") {
        if (input.args[0] === "--version") {
          return { exitCode: 0, stdout: "projections 0.7.0\n", stderr: "" };
        }
        if (input.args[0] === "compare") {
          return { exitCode: 0, stdout: JSON.stringify(comparison), stderr: "projections: note: Working tree is dirty\n" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected projections command" };
      }
      if (input.tool === "git") {
        const args = input.args;
        if (args.includes("--porcelain=v2")) {
          return {
            exitCode: 0,
            stdout: [
              "# branch.oid " + "b".repeat(40),
              "# branch.head feat/projections",
              "1 .M N... 100644 100644 100644 a b src/app.ts",
              "",
            ].join("\0"),
            stderr: "",
          };
        }
        if (args[0] === "remote" && args[1] === "get-url") {
          return { exitCode: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
        }
        if (args[0] === "remote") return { exitCode: 0, stdout: "origin\n", stderr: "" };
        if (args[0] === "symbolic-ref") {
          return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
        }
        if (args[0] === "rev-list") return { exitCode: 0, stdout: "0\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--verify") {
          const ref = args[args.length - 1];
          return ref === "HEAD" || ref.endsWith("/main")
            ? { exitCode: 0, stdout: (ref === "HEAD" ? "b" : "a").repeat(40) + "\n", stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "" };
        }
        if (args[0] === "merge-base") return { exitCode: 0, stdout: "a".repeat(40) + "\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected ${input.tool} ${input.args.join(" ")}` };
    },
  });
  return { bb, harness, sentMessages };
}

test("projections RPCs load a workspace, compare, and send feedback with annotations", async () => {
  const { bb, harness, sentMessages } = makeProjectionHost();
  await plugin(bb);
  try {
    const workspace = await harness.behavior.callRpc("projectionsWorkspace", { threadId: "thr_1" });
    assert.equal(workspace.workspace.definitionDirectory, ".projections");
    assert.equal(workspace.workspace.branch, "feat/projections");
    assert.equal(workspace.workspace.baseLabel, "origin/main");
    assert.deepEqual(workspace.workspace.cli, { installed: true, version: "0.7.0" });
    assert.equal(workspace.workspace.definitions[0].id, "services");

    const reviewed = await harness.behavior.callRpc("projectionsReview", {
      threadId: "thr_1",
      projectionId: "services",
      mode: "changes",
      trust: false,
    });
    assert.equal(reviewed.review.projection.title, "Services");
    assert.equal(reviewed.review.range.baseCommit, "a".repeat(40));
    assert.equal(reviewed.review.counts.added, 2);
    assert.ok(reviewed.review.notices.includes("Working tree is dirty"));

    const annotation = {
      id: "ann-1",
      projectionId: "services",
      target: { kind: "entity", id: "svc:api", side: "after" },
      targetDigest: reviewed.review.changes.find((change) => change.id === "svc:api").targetDigest,
      label: "API",
      note: "Keep the old port reachable during the migration.",
      createdAt: "2026-12-15T00:00:00.000Z",
      range: { mode: "changes", baseRef: "refs/remotes/origin/main", baseCommit: "a".repeat(40), headCommit: "b".repeat(40) },
    };
    const saved = await harness.behavior.callRpc("projectionsSaveAnnotations", {
      threadId: "thr_1",
      annotations: [annotation],
    });
    assert.deepEqual(saved.annotations, [annotation]);

    const sent = await harness.behavior.callRpc("projectionsSendFeedback", {
      threadId: "thr_1",
      projectionId: "services",
      projectionTitle: "Services",
      rangeLabel: "origin/main → working tree",
      items: [
        {
          label: "API",
          kind: "entity",
          status: "Changed",
          summary: "API now listens on HTTPS",
          note: "Keep the old port reachable during the migration.",
          target: { kind: "entity", id: "svc:api", side: "after" },
          evidence: ["services/api.yaml:3"],
        },
      ],
    });
    assert.deepEqual(sent, { sent: true });
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].input[0].text, /Keep the old port reachable/);
    assert.match(sentMessages[0].input[0].text, /services\/api\.yaml:3/);

    const prompted = await harness.behavior.callRpc("projectionsAgentPrompt", {
      threadId: "thr_1",
      kind: "design",
    });
    assert.deepEqual(prompted, { sent: true });
    assert.match(sentMessages[1].input[0].text, /\.projections/);
    assert.match(sentMessages[1].input[0].text, /projections explore/);
  } finally {
    await harness.lifecycle.dispose();
  }
});
