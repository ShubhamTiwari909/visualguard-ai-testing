import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthService } from "../server/auth.js";
import { sha256 } from "../server/artifacts.js";
import { runNextCloudTest } from "../server/cloud-run-worker.js";
import { openPlatform } from "../server/config.js";
import { ProjectTests } from "../server/project-tests.js";
import { CLOUD_RUN_JOB_ID, TestExecutions } from "../server/test-executions.js";
import type { ProjectTestConfig } from "../shared/project-tests.js";
import { isolatedStorage } from "./fixtures/isolated-storage.js";
import { owner } from "./fixtures/policy-platform.js";
import { reviewRun } from "./fixtures/review-run.js";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../server/test-runner.js", () => ({ executeClaimedTest: execute }));

const config: ProjectTestConfig = {
  baseURL: { production: "https://reference.test", staging: "https://candidate.test" },
  routes: ["/checkout"],
  viewports: { desktop: { width: 1280, height: 800 } },
  ai: { provider: "none" },
};
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=", "base64");

for (const backend of ["sqlite", "postgres"] as const) {
  const postgresUrl = process.env.VISUALGUARD_TEST_DATABASE_URL;
  describe.skipIf(backend === "postgres" && !postgresUrl)(`${backend} Cloud Run Job recovery`, () => {
    let root: string;
    let storage: Awaited<ReturnType<typeof openPlatform>>;
    let executions: TestExecutions;
    const openLocal = () => openPlatform({ VISUALGUARD_PLATFORM_DATA_DIR: root });
    const makeExecutions = () =>
      new TestExecutions(
        new ProjectTests(
          storage.repository,
          storage.state,
          new AuthService(storage.state, { VISUALGUARD_AUTH_MODE: "local" }),
        ),
        true,
      );
    const request = (id = randomUUID()) =>
      executions.request(owner, "storefront", { id, configVersion: 1 });
    async function expireLease() {
      const row = (await storage.state.get<{ leaseExpiresAt: string }>(
        "project-test-executions", "storefront",
      ))!;
      await storage.state.replace("project-test-executions", {
        ...row,
        value: { ...row.value, leaseExpiresAt: "2000-01-01T00:00:00.000Z" },
      });
    }
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "vg-cloud-run-job-test-"));
      storage = backend === "sqlite" ? await openLocal() : await isolatedStorage("postgres", postgresUrl!);
      executions = makeExecutions();
      await storage.repository.createProject("storefront", "Storefront");
      await executions.tests.save(owner, "storefront", { expectedVersion: 0, config });
    });
    afterEach(async () => {
      execute.mockReset();
      await storage.close();
      await rm(root, { recursive: true, force: true });
    });

    it("recovers a saved report after the worker stops before acknowledging completion", async () => {
      const requested = await request();
      let savedId: string | undefined;
      execute.mockImplementationOnce(async (job, io) => {
        const fixture = reviewRun();
        await writeFile(join(io.root, "manifest.json"), JSON.stringify(fixture.manifest));
        await Promise.all(["candidate.png", "reference.png"].map((name) => writeFile(join(io.root, name), png)));
        const report = await io.transport.upload({
          runDir: io.root,
          metadata: { environment: "dashboard", deployment: job.id },
          signal: new AbortController().signal,
        });
        savedId = report.id;
        throw new Error("Worker stopped after saving the report");
      });
      await expect(runNextCloudTest(executions, storage.store)).rejects.toThrow("after saving");
      expect((await executions.status(owner, "storefront")).execution).toMatchObject({ status: "running" });
      expect(await storage.repository.getRun(savedId!)).toMatchObject({
        metadata: { deployment: requested.id },
      });
      if (backend === "sqlite") {
        await storage.close();
        storage = await openLocal();
      }
      executions = makeExecutions();
      await expireLease();
      expect(await runNextCloudTest(executions, storage.store)).toBe(true);
      expect(await runNextCloudTest(executions, storage.store)).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
      expect((await executions.status(owner, "storefront")).execution).toMatchObject({
        id: requested.id,
        status: "completed",
        runId: savedId,
      });
      expect((await storage.repository.runs({ project: "storefront", limit: 10, offset: 0 })).total).toBe(1);
      const events = await storage.state.list<{ action: string; actorId: string }>("audit");
      expect(events.map(({ value }) => value)).toContainEqual(expect.objectContaining({
        action: "project-test.finished",
        actorId: owner.id,
      }));
      await request();
      await expect(request(requested.id)).rejects.toMatchObject({ status: 409 });
    });

    it("reclaims an interrupted capture under the same ID and rejects a superseded worker", async () => {
      const { id } = await request();
      expect(await executions.claim("storefront", "private-worker")).toBeNull();
      const workers = await Promise.all([
        executions.claimCloudRunJob(),
        makeExecutions().claimCloudRunJob(),
      ]);
      expect(workers.filter(Boolean)).toHaveLength(1);
      const first = workers.find(Boolean)!;
      await expireLease();
      const retry = (await makeExecutions().claimCloudRunJob())!;
      expect(retry.job).toMatchObject({ id, config, configVersion: 1 });
      expect(retry.job.lease).not.toBe(first.job.lease);
      const report = { ...reviewRun(), metadata: { environment: "dashboard", deployment: id } };
      await expect(storage.repository.insertRun(report, undefined, {
        id,
        leaseHash: sha256(first.job.lease),
      })).rejects.toMatchObject({ status: 409 });
      const saved = await storage.repository.insertRun(report, undefined, {
        id,
        leaseHash: sha256(retry.job.lease),
      });
      const duplicate = await storage.repository.insertRun({
        ...report,
        engineRunId: randomUUID(),
      }, undefined, { id, leaseHash: sha256(retry.job.lease) });
      expect(duplicate).toMatchObject({ duplicate: true, run: { id: saved.run.id } });
      await executions.complete("storefront", CLOUD_RUN_JOB_ID, {
        id, lease: retry.job.lease, runId: saved.run.id,
      });
      expect((await storage.repository.runs({ project: "storefront", limit: 10, offset: 0 })).total).toBe(1);
    });

    it("marks an execution failed after three abandoned capture attempts", async () => {
      const { id } = await request();
      for (let attempt = 0; attempt < 3; attempt++) {
        expect((await executions.claimCloudRunJob())?.job.id).toBe(id);
        await expireLease();
      }
      expect(await executions.claimCloudRunJob()).toBeNull();
      expect((await executions.status(owner, "storefront")).execution).toMatchObject({ id, status: "failed" });
    });
  });
}
