import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService } from "./auth.js";
import { sha256, type ArtifactStore } from "./artifacts.js";
import { openPlatform, requireCloudRunPostgres } from "./config.js";
import { importRun } from "./ingest.js";
import { ProjectTests } from "./project-tests.js";
import { CLOUD_RUN_JOB_ID, TestExecutions } from "./test-executions.js";
import { executeClaimedTest } from "./test-runner.js";

/** Run one durable request per scheduled Cloud Run Job execution. */
export async function runNextCloudTest(
  executions: TestExecutions,
  store: ArtifactStore,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const claim = await executions.claimCloudRunJob();
  if (!claim) return false;
  const { job, runId } = claim;
  const project = job.projectId;
  const lease = { id: job.id, lease: job.lease };
  if (runId) {
    await executions.complete(project, CLOUD_RUN_JOB_ID, { ...lease, runId });
    return true;
  }

  const root = await mkdtemp(join(tmpdir(), "visualguard-cloud-run-"));
  try {
    await executeClaimedTest(job, {
      root,
      signal,
      once: true,
      link: (path) => path,
      transport: {
        heartbeat: (body) => executions.heartbeat(project, CLOUD_RUN_JOB_ID, body),
        // The next scheduled invocation can recover an unacknowledged report or reclaim
        // an expired attempt. Keep a failed attempt leased until its worker has stopped.
        complete: (body) =>
          body.failed ? Promise.resolve() : executions.complete(project, CLOUD_RUN_JOB_ID, body),
        upload: async ({ runDir, metadata, signal }) => {
          signal.throwIfAborted();
          const { run } = await importRun(executions.tests.repository, store, {
            projectId: project,
            runDir,
            metadata,
            execution: { id: job.id, leaseHash: sha256(job.lease) },
          });
          return { id: run.id, url: `/runs/${run.id}`, status: run.status };
        },
      },
    });
    return true;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function runCloudJob(env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  requireCloudRunPostgres(env);
  const platform = await openPlatform(env);
  try {
    // The job opens storage directly. It starts no HTTP listener or login bootstrap.
    const audit = new AuthService(platform.state, { VISUALGUARD_AUTH_MODE: "local" });
    const executions = new TestExecutions(new ProjectTests(platform.repository, platform.state, audit));
    await runNextCloudTest(executions, platform.store, signal);
  } finally {
    await platform.close();
  }
}
