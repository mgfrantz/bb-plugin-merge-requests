// The host-side contract for running the source-control CLIs on a machine.
//
// The server process (where `bb mr` and agent tools execute) may be a
// different machine from the checkout and the CLI credentials, so every
// subprocess goes through this contract to the daemon of the right host.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  projectionAnnotationSchema,
  projectionHostWorkspaceSchema,
} from "./src/projection-shared.js";

export const EXEC_TOOLS = ["gh", "glab", "git", "pre-commit", "uv", "projections"] as const;
export type ExecTool = (typeof EXEC_TOOLS)[number];

/** Cap on child-process output; larger output fails the call instead of clipping. */
export const EXEC_MAX_BYTES = 16 * 1024 * 1024;

export const hostContract = defineRpcContract({
  /** Find the binary for a tool on this host: path, or null when absent. Read-only. */
  probe: {
    experimental_retryable: true,
    input: z.object({ tool: z.enum(EXEC_TOOLS) }).strict(),
    output: z
      .object({
        path: z.string().nullable(),
        version: z.string().nullable(),
      })
      .strict(),
  },
  /**
   * Pick how to launch pre-commit for the checkout at `cwd`: through `uv run`
   * when the checkout is a uv project that declares pre-commit, else through
   * the host's pre-commit binary.
   */
  resolvePreCommit: {
    experimental_retryable: true,
    input: z.object({ cwd: z.string().min(1) }).strict(),
    output: z.object({ runner: z.enum(["host", "uv"]) }).strict(),
  },
  /** Discover configured pre-commit hooks for the checkout at `cwd`. */
  discoverHooks: {
    experimental_retryable: true,
    input: z.object({ cwd: z.string().min(1) }).strict(),
    output: z
      .object({
        hooks: z.array(
          z
            .object({
              id: z.string().min(1),
              name: z.string().min(1),
              source: z.enum(["pre-commit", "git-hook"]),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  /**
   * Read the checkout's Projections definitions and saved annotations. Reads
   * `.projections` and `.github/projections`, preferring `.projections` for
   * plugin-owned annotations when both exist.
   */
  projectionsWorkspace: {
    experimental_retryable: true,
    input: z.object({ cwd: z.string().min(1) }).strict(),
    output: projectionHostWorkspaceSchema,
  },
  /**
   * Create the starter `.projections/<id>/projection.json` definition. Never
   * overwrites an existing file.
   */
  projectionsSetup: {
    input: z
      .object({
        cwd: z.string().min(1),
        id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
        title: z.string().min(1).max(200),
      })
      .strict(),
    output: projectionHostWorkspaceSchema,
  },
  /** Persist the plugin's projection annotations in the active definition directory. */
  projectionsSaveAnnotations: {
    input: z
      .object({
        cwd: z.string().min(1),
        annotations: z.array(projectionAnnotationSchema).max(500),
      })
      .strict(),
    output: z
      .object({
        annotations: z.array(projectionAnnotationSchema),
        annotationsFile: z.string(),
      })
      .strict(),
  },
  /**
   * Run one tool invocation on this host. Exit codes are preserved; a child
   * that never ran (missing binary, killed, resource failure) throws instead,
   * because its result says nothing about the tool's answer.
   */
  exec: {
    input: z
      .object({
        tool: z.enum(EXEC_TOOLS),
        /** Explicit binary path override (plugin settings); probes when absent. */
        pathOverride: z.string().nullable(),
        args: z.array(z.string()).max(200),
        cwd: z.string().nullable(),
        /** Piped to the child's stdin; absent means an empty stdin. */
        stdin: z.string().max(1024 * 1024).nullable(),
        /** Extra environment for the child (e.g. GH_HOST), merged over the daemon's. */
        env: z.record(z.string(), z.string()).nullable(),
        /** Kill the child after this long; the call also carries its own timeout. */
        timeoutMs: z.number().int().min(1).max(600_000),
      })
      .strict(),
    output: z
      .object({
        exitCode: z.number().int(),
        stdout: z.string(),
        stderr: z.string(),
      })
      .strict(),
  },
});

export type HostContract = typeof hostContract;
