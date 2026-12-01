# VisualGuard hosted web product plan

**Decision for the dummy Cloud Run project.** Start with one trusted team, two approved sites, and one browser. Reuse the dashboard’s comparison form and progress UI, the shared capture engine, and its HTML report. Add a small web API for this mode, a Cloud Run Job with Chromium, and a private Google Cloud Storage (GCS) bucket. The browser can start and review comparisons without installing VisualGuard. This is a proposed implementation for a pilot.

## What the current code supports

- The [dashboard workflow](../apps/docs/src/content/docs/dashboard/run-tests.md) already covers configure, run, progress, and results. The [runner](../apps/platform/server/test-runner.ts) calls the same core as the CLI. Reuse the configuration validation and engine. Adapt the screens that currently expect a database-backed project and execution API.
- The [platform startup](../apps/platform/server/config.ts) opens a repository even when [object storage](../apps/platform/server/object-storage.ts) uses GCS. Existing login, permissions, projects, run history, reviews, and baseline approvals depend on durable metadata. Pointing the artifact setting at a bucket alone will not start a durable copy of that dashboard.
- The [existing CI plan](DAILY-CI-CLOUD-RUN-GCS-PLAN.md) documents the complete report layout. Its execution starts in GitHub Actions. Here, clicking **Run comparison** starts the job. Both paths can use the same report format.
- Use Cloud Run’s writable filesystem as scratch space. Its contents consume instance memory and disappear when the instance stops. A local SQLite file, including one kept warm on a single instance, cannot be the durable record. [Cloud Run container contract](https://docs.cloud.google.com/run/docs/container-contract)

## Phase 0 — Prove one comparison in the dummy project

Identify the intended project ID, region, billing owner, tester group, two permitted origins, and two or three routes with predictable content. Build a pinned worker image containing VisualGuard, its matching Playwright browser, fonts, and OS dependencies. Run it as a single-task job against identical pages and then a known visual change. Start with AI disabled. Upload both reports and record capture duration, peak memory, compressed artifact size, and total bytes per run. Use these measurements to set job timeouts, route limits, retention, and a pilot budget. [Cloud Run Jobs](https://docs.cloud.google.com/run/docs/execute/jobs)

**Exit when** both reports open with all images from private storage after the worker has exited, and the known change is visible in the diff.

## Phase 1 — Ship the database-free web comparison

1. Serve the dashboard’s comparison screens from a Cloud Run service behind group-restricted browser sign-in, for example IAP. Use one workspace with the same report access for every admitted tester. Give the service identity permission to dispatch the designated job and read reports. Use a separate worker identity for evidence writes. Limit navigation, redirects, and page subrequests to approved destinations and restrict worker egress and access to credentials before accepting user-supplied targets.
2. On submission validate production and staging URLs, routes, viewports, and run-size limits. Create a request object with a random run ID and the exact configuration, then dispatch the job with that ID. Bind client retries to the original request. Return a status link promptly. The browser polls the service while the job runs independently.
3. Generate screenshots and diffs **inside the job** using the existing engine. Write the normal output to temporary storage and upload the entire report tree under an immutable attempt prefix. Keep paths and filenames intact. The HTML references images by relative path. A single signed link for the HTML alone cannot authorize its sibling images.
4. Expose a stable authenticated report path. Resolve it to the committed attempt and serve only files listed in its validated artifact inventory. Use a separate report origin or a sandboxed viewer to isolate generated HTML from dashboard credentials. Provide the manifest as JSON and optionally the complete bundle as a download.
5. List recent runs using paginated request-object prefixes in creation order, and read the selected run's status by ID. Keep pilot history bounded. Store whether execution finished separately from the comparison verdict, so a regression still produces a viewable report.

| Private bucket object | Role |
| --- | --- |
| requests/YYYY-MM-DD/RUN_ID.json | Immutable input, creation time, requester, profile version and target labels |
| runs/RUN_ID/status.json | Queued, running, finished or failed, attempt identity, progress and error summary |
| runs/RUN_ID/attempts/ATTEMPT/report/ | index.html, manifest.json, reference and candidate screenshots, diff PNGs, crops and enabled exports |
| runs/RUN_ID/result.json | Final attempt pointer, verdict and validated artifact inventory, written after successful upload |

Use create-only writes for immutable records and a generation precondition for each status transition. On duplicate dispatch only one worker can claim the attempt. Reconcile stale requests and claims with Cloud Run execution status before retrying, and fence an old attempt from updating a newer result. Surface partial upload as an execution failure with a retry option. Apply coordinated expiry to requests, reports and pointers, accounting for soft deletion in storage costs. Keep future approved baselines under a separate retention policy. [Object preconditions](https://docs.cloud.google.com/storage/docs/request-preconditions) · [Lifecycle management](https://docs.cloud.google.com/storage/docs/lifecycle)

**Exit when** a tester can submit, refresh, return later, and inspect both a passing and a regressing run. Check duplicate submission, worker termination, missing assets, access denial, and retention. Redeploy the web service and verify the original report links still work.

## Phase 2 — Expand comparison and reporting coverage

Expose the existing engine settings in versioned web profiles, starting with route discovery and mapping, section screenshots, masks and stabilization, viewport presets, and optional accessibility and performance checks. Add Firefox and WebKit as their own pinned worker images or image variants after verifying dependencies. Add provider selection, budgets, a secret reference, and reanalysis of saved evidence. Include JSON, JUnit, and trace downloads when enabled. Compare CLI and web output for the same fixture, engine version, browser, fonts, routes and settings. Compare job coverage, findings and verdicts in addition to pixels.

**Exit when** a documented configuration matrix produces equivalent CLI and hosted results, with unsupported options identified in the UI before submission.

## Phase 3 — Add durable team state at the product boundary

When a second independent customer, per-project permissions, searchable cross-project history, assigned reviews, or baseline approvals become requirements, provision a supported metadata database. PostgreSQL on Cloud SQL is the direct Google Cloud path for the existing repository and migrations. Keep large evidence in GCS. Use the existing dashboard ingest path to index completed pilot bundles, retain stable pilot report links, and reconcile imported run counts and artifact checksums before switching traffic. Exercise project isolation, review and approval permissions, backup and restore, and retention. [Existing Cloud Run deployment guide](../apps/docs/src/content/docs/deployment/cloud-run.md)

If a database remains unavailable, continue the single-team comparison product. Full collaboration on bucket storage would require a new repository implementation for identity, permissions, indexing, concurrent updates, and recovery. Estimate that separately before promising dashboard parity.

## Phase 4 — Reach CLI workflow parity

Treat parity as equivalent inputs, outcomes, evidence and permissions. The execution location depends on what each workflow needs. Track scope against the [CLI command inventory](COMMAND-REFERENCE.md) as it changes.

| CLI capability | Hosted delivery and dependency |
| --- | --- |
| init, doctor, test --list | Profile wizard, worker diagnostics, preview of resolved URL pairs |
| test, report, analyze, zero-config two-URL compare | Phases 1–2 plus report reopening, AI reanalysis and explicit run policies |
| One-URL scan, baseline mode, accept, baseline pull | Persist reference versions and acceptance rules, support explicit promotion and export, and protect referenced artifacts from expiry |
| monitor and watch | Scheduled jobs with rolling references for monitor. Connect a repo or local runner to receive file-change events for watch |
| auth, protected targets, interactive Playwright and custom hooks | Private runner inside the customer network, scoped secret references and trusted repository checkout for executable configuration. Add an authenticated session bootstrap and expiry handling |
| Shard, merge, comment, CI policies | Dispatch a run group, merge all expected shard manifests, and publish checks or PR comments through a scoped repository integration |
| fix | Use a customer-authorized checkout, show proposed changes, require approval to write, and rerun against the changed candidate |
| Dashboard CLI and SDK interoperability | Preserve project IDs, import/publish, exports, restore, asset access, private runners, approved baselines and policy reconciliation. Exercise the CLI and SDK against the same hosted runs |

**Exit when** each supported workflow has a paired CLI/web fixture or an integration scenario, including failure and retry. Verify that a CLI user can still run offline and that a hosted user can download and inspect evidence independently.

## Rollout decision

The smallest useful milestone is Phase 1. The main new work is reliable job dispatch, durable status, and private report delivery. If a supported database becomes available *before* pilot implementation, revisit the choice: the stock dashboard plus GCS can save building the pilot metadata API. Before opening a public service, measure simultaneous submissions, queue delay, browser memory, storage growth and cost per completed run, and validate customer isolation. The dummy project's permissions, quotas, network reachability, and cost have yet to be verified.
