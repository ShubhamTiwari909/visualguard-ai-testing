/**
 * @file Implements configured comparisons/baselines, capture flags, planned-job listing and
 * failure exits.
 *
 * This module runs on Node.js unless a function explicitly enters the browser with
 * page.evaluate/addInitScript. async functions return Promises; await waits for a result
 * without blocking the event loop. Relative .js imports refer to the JavaScript files produced
 * from these TypeScript sources.
 *
 * Beginner reference: docs/READING-THE-CODE.md in the repository root.
 */

import { resolve } from "node:path";
import { Option, type Command } from "commander";
import { ConfigError, EnvironmentError, ExitCode, errorMessage } from "../../core/errors.js";
import pc from "picocolors";
import type { ResolvedConfig } from "../../config/resolve.js";
import { planJobs } from "../../core/jobs.js";
import { createRun, parseShard, type Reporter, type Shard } from "../../core/run.js";
import { exitCodeFor, FAIL_ON_VALUES } from "../../core/status.js";
import type { FailOn } from "../../core/types.js";
import { pluralize } from "../../core/util.js";
import {
  addAIOptions,
  addCheckOptions,
  collect,
  loadResolvedConfig,
  parsePositiveInt,
  requireCompareURLs,
  standardReporters,
  type ConfigFlags,
} from "../shared.js";

export interface TestFlags extends ConfigFlags {
  project?: string;
  dashboard?: string;
  runName?: string;
  environment?: string;
  branch?: string;
  commit?: string;
  pr?: number;
  deployment?: string;
  failOn: FailOn;
  /**
   * false with --no-ai
   */
  ai?: boolean;
  ci?: boolean;
  json?: boolean;
  junit?: string;
  debug?: boolean;
  list?: boolean;
  /**
   * Baseline mode: save this run's screenshots as the new baselines.
   */
  updateBaselines?: boolean;
  shard?: Shard;
  runGroup?: string;
}

/**
 * Add shared configuration, URL, route, viewport and browser flags to a command. Return the
 * command so Commander configuration can continue through chained method calls.
 */
export function addConfigOptions(command: Command): Command {
  command
    .option("-c, --config <path>", "config file path")
    .addOption(
      new Option("--browser <name>", "browser engine").choices(["chromium", "firefox", "webkit"]),
    )
    .option("--output-dir <path>", "run artifact directory")
    .option("--production <url>", "override the production base URL")
    .option("--staging <url>", "override the staging base URL, e.g. http://localhost:3000")
    .option(
      "--route <path>",
      "test only this path; repeatable, replaces configured routes",
      collect,
    )
    .option("--only <glob>", 'filter routes, e.g. --only "/blog/**"; repeatable', collect)
    .option("--viewport <name>", "run only this viewport; repeatable", collect)
    .option("--concurrency <n>", "pages captured in parallel", parsePositiveInt);
  return addCheckOptions(command);
}

/**
 * Register the test command, its arguments and flags on the shared Commander program.
 * Registration describes what the CLI accepts; its action callback runs only when the user
 * invokes the command.
 */
export function registerTestCommand(program: Command): void {
  const command = program
    .command("test")
    .argument(
      "[project]",
      "dashboard project ID or exact unique name; publish the saved run automatically",
    )
    .description("capture production and staging, diff every route, and report the differences");
  addAIOptions(addConfigOptions(command))
    .addOption(
      new Option("--fail-on <level>", "what makes the exit code non-zero")
        .choices(FAIL_ON_VALUES as string[])
        .default("regression"),
    )
    .option("--ci", "no prompts, colours or spinners")
    .option("--json", "print the manifest JSON to stdout")
    .option("--junit <path>", "write a JUnit XML report")
    .option("--debug", "save Playwright traces")
    .option("--list", "print the resolved URL pairs and exit without capturing")
    .option("--run-group <id>", "shared identity for all shards of one execution")
    .option(
      "--dashboard <url>",
      "dashboard origin (or VISUALGUARD_DASHBOARD_URL); otherwise use local dashboard storage",
    )
    .option("--environment <name>", "dashboard environment label", "staging")
    .option("--run-name <name>", "custom dashboard run name (requires a project)")
    .option("--branch <name>", "dashboard branch label")
    .option("--commit <sha>", "dashboard source revision")
    .option("--pr <number>", "dashboard pull request number", parsePositiveInt)
    .option("--deployment <id>", "dashboard deployment label")
    .option("--update-baselines", "baseline mode: save this run's screenshots as the baselines")
    .option(
      "--shard <i/n>",
      "run one part of the jobs, e.g. 1/4; combine the parts with `visualguard merge`",
      parseShard,
    )
    .action(async (project: string | undefined, flags: TestFlags) => {
      process.exitCode = await runTestCommand({ ...flags, project });
    });
}

/**
 * Resolve flags, plan/list jobs when requested, or start the configured capture run. Select
 * compare/baseline behavior and return an exit code derived from the final manifest.
 */
export async function runTestCommand(
  flags: TestFlags,
  reporters: Reporter[] = [],
): Promise<number> {
  const config = await loadResolvedConfig(flags);
  if (flags.dashboard !== undefined && flags.project === undefined)
    throw new ConfigError("Provide a project: visualguard test <PROJECT_ID> --dashboard <url>");
  if (flags.runName !== undefined && flags.project === undefined)
    throw new ConfigError("Provide a project: visualguard test <PROJECT_ID> --run-name <name>");
  const baseline = config.mode === "baseline";
  if (baseline) {
    if (!config.baseURL.staging) {
      throw new ConfigError(
        "Baseline mode needs the site's URL in baseURL.staging (or --staging).",
      );
    }
    // Only the site is captured; production paths come from the same URL.
    config.baseURL.production ??= config.baseURL.staging;
  } else {
    if (flags.updateBaselines)
      throw new ConfigError('--update-baselines only applies when mode is "baseline".');
    requireCompareURLs(config);
  }

  if (flags.list) {
    await printJobList(config);
    return 0;
  }

  let binding:
    | Awaited<
        ReturnType<
          typeof import("../../../../../apps/platform/server/test-binding.js").prepareTestBinding
        >
      >
    | undefined;
  if (flags.project !== undefined) {
    try {
      const { prepareTestBinding } =
        await import("../../../../../apps/platform/server/test-binding.js");
      binding = await prepareTestBinding({
        project: flags.project,
        server: flags.dashboard ?? (process.env.VISUALGUARD_DASHBOARD_URL || undefined),
        metadata: {
          runName: flags.runName,
          environment: flags.environment ?? "staging",
          branch: flags.branch,
          commit: flags.commit,
          pullRequest: flags.pr,
          deployment: flags.deployment,
        },
      });
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "status" in error &&
        [400, 409].includes(Number(error.status))
      )
        throw new ConfigError(errorMessage(error));
      throw new EnvironmentError(`Cannot bind dashboard project: ${errorMessage(error)}`, {
        cause: error,
      });
    }
    process.stderr.write(
      `Dashboard project: ${binding.name} (${binding.publicId ?? binding.id}) · ${binding.destination}\n`,
    );
  }

  const allReporters: Reporter[] = [...standardReporters(config, flags), ...reporters];

  const { manifest, runDir } = await createRun(config, {
    ...(baseline
      ? {
          mode: "baseline" as const,
          baselineDir: resolve(config.cwd, config.baseline.dir),
          updateBaselines: flags.updateBaselines,
        }
      : {}),
    failOn: flags.failOn,
    debug: flags.debug,
    ai: flags.ai === false ? false : undefined,
    reporters: allReporters,
    shard: flags.shard,
    runGroup: flags.runGroup,
  }).start();
  const testExitCode = exitCodeFor(manifest, flags.failOn);
  if (binding) {
    try {
      const published = await binding.publish(runDir);
      process.stderr.write(`Dashboard run: ${published.url} [${published.status}]\n`);
    } catch (error) {
      process.stderr.write(
        `Dashboard publishing failed: ${errorMessage(error)}\nSaved evidence is kept at: ${runDir}\nRetry this saved run with visualguard dashboard ${flags.dashboard || process.env.VISUALGUARD_DASHBOARD_URL ? "publish" : "import"} and project ID ${binding.id}; keep the same metadata labels.\n`,
      );
      return testExitCode === ExitCode.Ok ? ExitCode.Environment : testExitCode;
    }
  }
  return testExitCode;
}

/**
 * `--list`: show what would run, without opening a browser (PLAN.md §6.5).
 *
 * Plan the route-by-viewport matrix and print it without launching a browser. This helps
 * developers inspect what their configuration will test before spending capture time.
 */
export async function printJobList(
  config: ResolvedConfig,
  stream: NodeJS.WritableStream = process.stdout,
) {
  const plan = await planJobs(config);
  /**
   * Write a line to the listing's supplied stream. Supplying a stream makes the same listing
   * usable in the CLI and output assertions.
   */
  const write = (line = "") => stream.write(`${line}\n`);
  const width = Math.max(12, ...plan.routes.map((route) => route.paths.production.length));

  write();
  write(`  ${pc.dim("production")}   ${config.baseURL.production}`);
  write(`  ${pc.dim("staging   ")}   ${config.baseURL.staging}`);
  write(`  ${pc.dim("viewports ")}   ${Object.keys(config.viewports).join(", ")}`);
  write();
  if (config.autoSections) {
    for (const job of plan.jobs) {
      write(`  ${job.name} (${job.viewport})${job.sectionChange ? ` · ${job.sectionChange}` : ""}`);
    }
  } else {
    for (const route of plan.routes) {
      write(`  ${route.paths.production.padEnd(width)}  →  ${route.paths.staging}`);
    }
  }
  if (plan.warnings.length > 0) write();
  for (const warning of plan.warnings) write(pc.yellow(`  ⚠ ${warning}`));
  write();
  const viewportCount = Object.keys(config.viewports).length;
  if (config.autoSections) write(`  ${pluralize(plan.jobs.length, "job")}`);
  else {
    write(
      `  ${pluralize(plan.jobs.length, "job")} (${pluralize(plan.routes.length, "route")} × ${pluralize(viewportCount, "viewport")})`,
    );
  }
  write();
}
