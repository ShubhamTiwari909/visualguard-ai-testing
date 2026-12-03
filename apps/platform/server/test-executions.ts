import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Actor, UploadToken } from "./auth.js";
import { sha256 } from "./artifacts.js";
import { PlatformError } from "./errors.js";
import type { ProjectTestConfig, ProjectTestExecution } from "../shared/project-tests.js";
import { ProjectTests } from "./project-tests.js";
import { CLOUD_RUN_REPORTS, cloudRunReportKey, type StateRecord } from "./storage-contracts.js";

export const executionRequest = z
  .object({
    id: z.string().uuid(),
    configVersion: z.number().int().positive(),
  })
  .strict();
export const executionLease = z
  .object({ id: z.string().uuid(), lease: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
const executionProgress = z
  .object({
    stage: z.enum(["starting", "capturing", "comparing", "uploading", "finalizing"]),
    completedJobs: z.number().int().min(0).max(800),
    totalJobs: z.number().int().min(0).max(800),
    route: z.string().max(1000).optional(),
    viewport: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,40}$/)
      .optional(),
  })
  .strict()
  .refine((value) => value.completedJobs <= value.totalJobs, "Completed comparisons exceed total");
export const executionHeartbeat = executionLease
  .extend({ progress: executionProgress.optional() })
  .strict();
export const executionCompletion = executionLease
  .extend({
    runId: z.string().uuid().optional(),
    failed: z.boolean().optional(),
    reason: z.literal("browser-unavailable").optional(),
  })
  .strict();
interface Execution extends ProjectTestExecution {
  config: ProjectTestConfig;
  runnerId?: string;
  requestedBy?: string;
  leaseHash?: string;
  leaseExpiresAt?: string;
  acknowledged?: boolean;
  cloudAttempts?: number;
}
const publicExecution = (job: Execution): ProjectTestExecution => ({
  id: job.id,
  configVersion: job.configVersion,
  status: job.status,
  requestedAt: job.requestedAt,
  startedAt: job.startedAt,
  finishedAt: job.finishedAt,
  runId: job.runId,
  error: job.error,
  progress: job.progress,
});
const expired = (job: Execution) =>
  job.status === "queued"
    ? Date.now() - Date.parse(job.requestedAt) > 5 * 60_000
    : job.status === "running" && Date.parse(job.leaseExpiresAt ?? "") <= Date.now();

/** Optional in-process capture used when no private runner is connected. */
export interface BuiltInExecutor {
  readonly enabled: boolean;
  readonly hasCapacity: boolean;
  reserve(): (() => void) | undefined;
  start(project: string, release: () => void): void;
}
const BUILT_IN_ID = "built-in";
export const CLOUD_RUN_JOB_ID = "cloud-run-job";
const CLOUD_RUN_MAX_ATTEMPTS = 3;

export class TestExecutions {
  builtIn?: BuiltInExecutor;
  constructor(readonly tests: ProjectTests, private cloudRunJob = false) {}
  private async current(project: string) {
    const row = await this.tests.state.get<Execution>("project-test-executions", project);
    if (row && row.value.cloudAttempts === undefined && expired(row.value)) {
      const next: Execution = {
        ...row.value,
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: "Runner disconnected or timed out. Start the runner and request a new test.",
      };
      if (await this.tests.state.replace("project-test-executions", { ...row, value: next }))
        return { ...row, version: row.version + 1, value: next };
      return this.tests.state.get<Execution>("project-test-executions", project);
    }
    return row;
  }
  async status(actor: Actor, project: string) {
    await this.tests.access(actor, project);
    const row = await this.current(project);
    const heartbeat = await this.tests.state.get<{ credentialId: string; seenAt: string }>(
      "project-runner-heartbeats",
      project,
    );
    const token =
      heartbeat &&
      (await this.tests.state.get<UploadToken>("tokens", heartbeat.value.credentialId));
    const online = Boolean(
      token?.value.runner &&
      token.value.projectId === project &&
      heartbeat &&
      Date.now() - Date.parse(heartbeat.value.seenAt) < 30_000,
    );
    return {
      execution: row ? publicExecution(row.value) : null,
      runnerOnline: online,
      builtInRunner: Boolean(this.builtIn?.enabled),
      ...(this.cloudRunJob ? { cloudRunJob: true } : {}),
    };
  }
  async request(actor: Actor, project: string, raw: unknown) {
    const input = executionRequest.parse(raw);
    await this.tests.access(actor, project, true);
    const settings = await this.tests.read(actor, project);
    if (!settings || settings.version !== input.configVersion)
      throw new PlatformError(409, "Save or refresh this project's configuration before running");
    const current = await this.current(project);
    if (current?.value.id === input.id) return publicExecution(current.value);
    if (current && ["queued", "running"].includes(current.value.status))
      throw new PlatformError(409, "This project already has an active test");
    const privateRunner = (await this.status(actor, project)).runnerOnline;
    const cloudJob = !privateRunner && this.cloudRunJob;
    const builtIn = !privateRunner && !cloudJob && this.builtIn?.enabled ? this.builtIn : undefined;
    if (!privateRunner && !builtIn && !cloudJob)
      throw new PlatformError(409, "Connect a runner for this project before running a test");
    if (await this.publishedCloudRun(project, input.id))
      throw new PlatformError(409, "This test execution already published a report");
    const release = builtIn?.reserve();
    if (builtIn && !release)
      throw new PlatformError(409, "The dashboard is running another test; try again shortly");
    const job: Execution = {
      requestedBy: actor.id,
      id: input.id,
      configVersion: settings.version,
      config: structuredClone(settings.config),
      status: "queued",
      requestedAt: new Date().toISOString(),
      ...(cloudJob ? { cloudAttempts: 0 } : {}),
    };
    try {
      const saved = current
        ? await this.tests.state.replace("project-test-executions", { ...current, value: job })
        : await this.tests.state.create("project-test-executions", project, job);
      if (!saved) throw new PlatformError(409, "Another test was requested; refresh the project");
      await this.tests.auth.audit(actor, "project-test.requested", {
        projectId: project,
        requestId: job.id,
        configVersion: job.configVersion,
      });
      if (builtIn && release) builtIn.start(project, release);
      return publicExecution(job);
    } catch (error) {
      release?.();
      throw error;
    }
  }
  async runner(actor: Actor, project: string, secret: string) {
    const id = sha256(secret);
    const token = await this.tests.state.get<UploadToken>("tokens", id);
    if (
      !secret ||
      secret.length > 200 ||
      !token?.value.runner ||
      token.value.projectId !== project ||
      actor.credentialId !== id ||
      actor.uploadProject !== project
    )
      throw new PlatformError(403, "An active runner credential for this project is required");
    if (
      !(await this.tests.repository.projects([project])).length ||
      (await this.tests.repository.isDeletedProject(project))
    )
      throw new PlatformError(404, "Project not found");
    return id;
  }
  private async seen(project: string, runnerId: string) {
    if (runnerId === BUILT_IN_ID || runnerId === CLOUD_RUN_JOB_ID) return;
    const heartbeat = await this.tests.state.get("project-runner-heartbeats", project);
    const value = { credentialId: runnerId, seenAt: new Date().toISOString() };
    if (heartbeat)
      await this.tests.state.replace("project-runner-heartbeats", { ...heartbeat, value });
    else await this.tests.state.create("project-runner-heartbeats", project, value);
  }
  async claim(project: string, runnerId: string) {
    await this.seen(project, runnerId);
    const row = await this.current(project);
    if (!row || row.value.status !== "queued" || row.value.cloudAttempts !== undefined) return null;
    return this.takeLease(project, runnerId, row);
  }
  private async publishedCloudRun(project: string, id: string) {
    const report = await this.tests.state.get<{ runId: string }>(
      CLOUD_RUN_REPORTS,
      cloudRunReportKey(project, id),
    );
    return report?.value.runId;
  }
  async claimCloudRunJob() {
    const namespace = "project-test-executions";
    let after: string | undefined;
    for (;;) {
      const rows = await this.tests.state.list<Execution>(namespace, "", 100, after);
      for (const row of rows) {
        const { cloudAttempts, status, id } = row.value;
        if (
          cloudAttempts === undefined ||
          !(status === "queued" || (status === "running" && expired(row.value)))
        )
          continue;
        const runId = await this.publishedCloudRun(row.id, id);
        if (!runId && cloudAttempts >= CLOUD_RUN_MAX_ATTEMPTS) {
          await this.tests.state.replace(namespace, {
            ...row,
            value: {
              ...row.value,
              status: "failed",
              finishedAt: new Date().toISOString(),
              error: "Cloud Run Job ran out of retry attempts. Check the job logs and request a new test.",
            },
          });
          continue;
        }
        const job = await this.takeLease(row.id, CLOUD_RUN_JOB_ID, row, {
          cloudAttempts: cloudAttempts + (runId ? 0 : 1),
          progress: undefined,
        });
        if (job) return { job, runId };
      }
      if (rows.length < 100) return null;
      after = rows.at(-1)!.id;
    }
  }
  private async takeLease(
    project: string,
    runnerId: string,
    row: StateRecord<Execution>,
    changes?: Pick<Execution, "cloudAttempts" | "progress">,
  ) {
    const lease = randomBytes(32).toString("hex");
    const job: Execution = {
      ...row.value,
      ...changes,
      status: "running",
      runnerId,
      leaseHash: sha256(lease),
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      startedAt: row.value.startedAt ?? new Date().toISOString(),
    };
    if (!(await this.tests.state.replace("project-test-executions", { ...row, value: job })))
      return null;
    return { ...publicExecution(job), projectId: project, config: job.config, lease };
  }
  private async leased(project: string, runnerId: string, input: { id: string; lease: string }) {
    const row = await this.current(project);
    if (
      !row ||
      row.value.id !== input.id ||
      row.value.status !== "running" ||
      expired(row.value) ||
      row.value.runnerId !== runnerId ||
      row.value.leaseHash !== sha256(input.lease)
    )
      throw new PlatformError(409, "Test lease expired or belongs to another runner");
    return row;
  }
  async heartbeat(project: string, runnerId: string, raw: unknown) {
    const input = executionHeartbeat.parse(raw);
    // Publication advances the execution version even while the same worker owns its lease.
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await this.leased(project, runnerId, input);
      const previous = row.value.progress;
      if (
        input.progress &&
        previous &&
        (input.progress.completedJobs < previous.completedJobs ||
          (previous.totalJobs > 0 && input.progress.totalJobs !== previous.totalJobs) ||
          (previous.stage === "finalizing" && input.progress.stage !== "finalizing") ||
          (previous.stage === "uploading" &&
            !["uploading", "finalizing"].includes(input.progress.stage)))
      )
        throw new PlatformError(409, "Test progress is older than the current execution");
      const value = {
        ...row.value,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        ...(input.progress
          ? { progress: { ...input.progress, updatedAt: new Date().toISOString() } }
          : {}),
      };
      if (await this.tests.state.replace("project-test-executions", { ...row, value })) {
        await this.seen(project, runnerId);
        return { ok: true };
      }
      if (runnerId !== CLOUD_RUN_JOB_ID) break;
    }
    throw new PlatformError(409, "Test lease changed");
  }
  async complete(project: string, runnerId: string, raw: unknown) {
    const input = executionCompletion.parse(raw);
    if (Boolean(input.runId) === Boolean(input.failed))
      throw new PlatformError(400, "Provide a result run or an execution failure");
    const previous = await this.tests.state.get<Execution>("project-test-executions", project);
    if (
      previous?.value.acknowledged &&
      previous.value.id === input.id &&
      previous.value.runnerId === runnerId &&
      previous.value.leaseHash === sha256(input.lease) &&
      (input.failed ? previous.value.status === "failed" : previous.value.runId === input.runId)
    )
      return publicExecution(previous.value);
    const row = await this.leased(project, runnerId, input);
    if (input.runId && runnerId === CLOUD_RUN_JOB_ID) {
      if (input.runId !== await this.publishedCloudRun(project, input.id))
        throw new PlatformError(409, "Run does not belong to this project execution");
    } else if (input.runId) {
      const run = await this.tests.repository.getRun(input.runId);
      if (run.projectId !== project || run.metadata.deployment !== input.id)
        throw new PlatformError(409, "Run does not belong to this project execution");
    }
    const value: Execution = {
      ...row.value,
      acknowledged: true,
      status: input.failed ? "failed" : "completed",
      finishedAt: new Date().toISOString(),
      ...(input.failed
        ? {
            error:
              input.reason === "browser-unavailable" && runnerId === BUILT_IN_ID
                ? "Chromium is not installed on the dashboard host. Run `npx playwright install chromium` there, or connect a private runner."
                : runnerId === BUILT_IN_ID
                  ? "Capture or upload failed on the dashboard host. Check the dashboard server logs."
                  : "Capture or upload failed. Check runner output; any captured evidence remains on the runner.",
          }
        : { runId: input.runId }),
    };
    if (!(await this.tests.state.replace("project-test-executions", { ...row, value })))
      throw new PlatformError(409, "Execution changed before completion");
    const owner =
      runnerId === BUILT_IN_ID || runnerId === CLOUD_RUN_JOB_ID
        ? undefined
        : await this.tests.state.get<UploadToken>("tokens", runnerId);
    await this.tests.auth
      .audit(
        { id: owner?.value.ownerId ?? row.value.requestedBy ?? "runner" },
        "project-test.finished",
        {
          projectId: project,
          requestId: input.id,
          runId: input.runId ?? null,
          status: value.status,
        },
      )
      .catch((error) => console.error("Test finished; unable to record audit event", error));
    return publicExecution(value);
  }
}
