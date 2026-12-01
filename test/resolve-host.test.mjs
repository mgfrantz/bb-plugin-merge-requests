import assert from "node:assert/strict";
import test from "node:test";
import { resolveHostId } from "../dist/server.js";

function makeBb({ config, hosts, thread }) {
  const warnings = [];
  const infos = [];
  return {
    bb: {
      log: {
        warn: (message) => warnings.push(message),
        info: (message) => infos.push(message),
      },
      sdk: {
        system: { config: async () => config },
        hosts: { list: async () => hosts },
        threads: {
          get: async ({ threadId }) =>
            thread ?? (threadId != null ? { environmentId: "env_thread" } : null),
        },
        environments: {
          get: async () => ({ id: "env_thread", hostId: "host_env" }),
        },
      },
    },
    warnings,
    infos,
  };
}

const HOST_PRIMARY = { primaryHostId: "host_primary" };
const HOST_NULL = { primaryHostId: null };

test("resolveHostId prefers the thread's environment host", async () => {
  const { bb } = makeBb({ config: HOST_PRIMARY, hosts: [] });
  assert.equal(await resolveHostId(bb, "thr_1"), "host_env");
});

test("resolveHostId falls back to the primary host without a thread", async () => {
  const { bb } = makeBb({ config: HOST_PRIMARY, hosts: [] });
  assert.equal(await resolveHostId(bb, null), "host_primary");
});

test("resolveHostId falls back to a connected persistent host when the primary is not initialized", async () => {
  const { bb, infos } = makeBb({
    config: HOST_NULL,
    hosts: [
      {
        id: "host_ephemeral",
        name: "short-lived",
        status: "connected",
        type: "ephemeral",
        lifecycle: { phase: "active" },
      },
      {
        id: "host_persistent",
        name: "workstation",
        status: "connected",
        type: "persistent",
        lifecycle: { phase: "active" },
      },
      {
        id: "host_off",
        name: "sleeping",
        status: "disconnected",
        type: "persistent",
        lifecycle: { phase: "active" },
      },
    ],
  });
  assert.equal(await resolveHostId(bb, null), "host_persistent");
  assert.equal(infos.length, 1);
  assert.match(infos[0], /host_persistent/);
});

test("resolveHostId throws with guidance when nothing is connected", async () => {
  const { bb } = makeBb({
    config: HOST_NULL,
    hosts: [
      {
        id: "host_off",
        name: "sleeping",
        status: "disconnected",
        type: "persistent",
        lifecycle: { phase: "active" },
      },
    ],
  });
  await assert.rejects(
    () => resolveHostId(bb, null),
    /No connected BB host is available/,
  );
});
