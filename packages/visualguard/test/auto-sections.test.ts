import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createRun } from "../src/core/run.js";
import { planJobs } from "../src/core/jobs.js";
import { testConfig } from "./helpers/config.js";

const server = createServer((req, res) => {
  const [, env, path] = req.url!.split("/");
  const staging = env === "staging";
  const extra = staging ? "new" : "old";
  if (path && path !== extra && path !== "broken") {
    res.writeHead(404).end();
    return;
  }
  if (path === "broken") {
    res.writeHead(503).end();
    return;
  }
  const section = (id: string) => `<section data-testid="${id}"><h2>${id}</h2></section>`;
  const shared = '<section><h2>Shared</h2></section>';
  const sections = staging
    ? shared + section(extra) + section("pricing")
    : section(extra) + shared + section("pricing");
  res.writeHead(200, { "content-type": "text/html" }).end(
    `<style>body,h2{margin:0}</style><a href="/${env}/${extra}">Link</a><main>${
      path ? section(extra) : sections
    }<section hidden>Hidden</section></main>`,
  );
});
let origin: string;
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

function settings() {
  return testConfig({
    baseURL: { production: origin + "/production", staging: origin + "/staging" },
    autoSections: true,
    stabilize: { retries: 0, networkQuietMs: 0, scrollToLoad: false },
    ai: { provider: "none" },
  });
}

it("discovers both sites and retains one-sided section evidence in the manifest", async () => {
  const { manifest } = await createRun(settings()).start();
  expect(manifest.jobs).toHaveLength(6);
  const changes = manifest.jobs.filter((job) => job.sectionChange);
  expect(changes).toHaveLength(4);
  for (const job of changes) {
    const added = job.sectionChange === "added";
    expect(job.status).toBe("review");
    expect(Object.keys(job.captures)).toEqual([added ? "staging" : "production"]);
    expect(job.findings?.[0]?.message).toContain(`Section ${job.sectionChange}`);
  }
  expect(changes.map((job) => job.route).sort()).toEqual(["/", "/", "/new", "/old"]);
  expect(manifest.jobs.filter((job) => !job.sectionChange).map((job) => job.status)).toEqual([
    "pass",
    "pass",
  ]);
});

it("surfaces a server failure during inspection", async () => {
  const config = settings();
  config.routes = ["/broken"];
  await expect(planJobs(config)).rejects.toThrow(/production.*503/);
});

it("counts at each viewport, respects a custom selector and warns about empty pages", async () => {
  const config = settings();
  config.routes = ["/"];
  config.autoSections = { selector: "main > section:not([data-testid])" };
  config.viewports = {
    wide: { ...config.viewports.desktop!, width: 1200 },
    narrow: { ...config.viewports.desktop!, width: 390 },
  };
  config.hooks.beforeCapture = async ({ page, viewport }) => {
    if (viewport === "narrow") await page.addStyleTag({ content: "main { display:none }" });
  };
  const plan = await planJobs(config);
  expect(plan.jobs.map((job) => job.name)).toEqual(["/ · Section 1 · Shared", "/"]);
  expect(plan.warnings.join(" ")).toContain("narrow");
});
