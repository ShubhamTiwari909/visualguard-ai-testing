# VisualGuard documentation workspace

Use a supported even-numbered Node release **22.23.4+** (Node 24 LTS is suitable) and pnpm **9.0.0**. This website has a higher development requirement than the published CLI's Node 22.12 minimum. Check `node --version` before installing; select your Node version in your normal version manager.

From the repository root:

```sh
corepack enable
corepack prepare pnpm@9.0.0 --activate
pnpm install --frozen-lockfile
pnpm docs:dev
```

If Corepack is unavailable, install pnpm 9 through its supported installation instructions before continuing. Open the URL printed by Astro. Stop with Ctrl+C. The docs server needs no database, Playwright browser or AI credentials.

To build and inspect production output:

```sh
pnpm docs:build
pnpm docs:preview
```

Search is generated during the build. Output is `apps/docs/dist`, and Astro's cache is `apps/docs/.astro`; both are ignored. Do not add a nested lockfile or Git repository. Edit Markdown/MDX under `src/content/docs`. Navigation and reading order come from `src/data/navigation.mjs`, shared by Starlight and the public-page coverage check. Add each new guide to that manifest. Use root-relative article links; the Markdown plugin applies the deployment base.

`DOCS_BASE_PATH` controls a project deployment path (default `/`). `DOCS_SITE_URL` controls canonical metadata when a deployment origin is supplied. Builds are noindex by default; only production deployment sets `DOCS_PRODUCTION=true`. These are public build settings, never credentials.

Formatting, lint and semantic type checks are deferred under the repository's current instructions. A documentation production build does not constitute a passed type check.

## Cloud Run staging deployment

The **Deploy docs to Cloud Run staging** GitHub Actions workflow runs on `main` when the container inputs change. You can also run it manually from `main`. It builds and smoke-tests the Linux x86-64 image, pushes it to Artifact Registry, and deploys the digest to the existing `visualguard-docs` service in `staging-peoplearegreat` (`us-central1`).

Set the GitHub Actions variable `GCP_WFI_PROVIDER` to the full Google Cloud Workload Identity Federation provider resource name. The provider must trust this repository's `main` branch and allow it to impersonate the deploy service account. The default account is `github-actions-wif@staging-peoplearegreat.iam.gserviceaccount.com`. Set `VISUALGUARD_DOCS_DEPLOY_SA` to use a different account. The account needs Artifact Registry Writer on `branding-peoplearegreat`, Cloud Run Developer on `visualguard-docs`, and Service Account User on the service's runtime account.

Every deployment uses `--no-traffic` and verifies that the serving revision percentages stay the same. To release a revision, use **Manage traffic** on the Cloud Run service and select the explicit revision name from the workflow summary. Assigning traffic to **Latest revision** enables automatic routing again.

### Publish an image manually

From the repository root, build the Linux x86-64 image and publish it to Artifact Registry:

```sh
gcloud auth configure-docker us-central1-docker.pkg.dev
IMAGE="us-central1-docker.pkg.dev/staging-peoplearegreat/branding-peoplearegreat/visualguard-docs:$(git rev-parse --short HEAD)"
docker buildx build --platform linux/amd64 --file apps/docs/Dockerfile --tag "$IMAGE" --push .
```

The container serves the docs at `/` on Cloud Run's injected `PORT` (default `8080`) and uses staging crawler settings. Pass `--build-arg DOCS_SITE_URL=https://<staging-origin>` to include canonical URLs and a sitemap. When deploying a manual revision, select **Serve this revision immediately** only if you intend to move traffic.

## Focused documentation checks

From the repository root, after installing the workspace dependencies:

```sh
pnpm docs:test
pnpm docs:build
pnpm docs:check-links
```

`docs:test` checks article metadata, missing/duplicate/unlisted navigation routes, heading-level migration coverage, the quickstart config, Action inputs, generated CLI/schema reference drift and link-checker behavior. It transpiles trusted source contracts with jiti without running semantic type checks. `docs:check-links` inspects generated output, so build first. It checks internal pages, assets and anchor targets; it does not certify external URLs or cloud deployments.

After changing CLI registration or config fields, run `node scripts/docs/generate-reference.mjs`, review the generated tables and commit them with the feature. Do not hand-edit content below `generated-reference` markers. No CLI/platform build is needed for ordinary article edits or reference extraction.

`pnpm docs:smoke` is an optional, slower live guide check. It resolves the current npm release and Playwright into a disposable project, prints their package/CLI versions and installs matching Chromium, starts its own demo on ports 4100/4101, compares changed/matching pages, runs the exact public API and custom reporter examples, and verifies SQLite dashboard persistence. Keep those ports free. It deletes its temporary project and stops owned processes afterward; it does not exercise cloud providers or use your private settings.

`pnpm docs:smoke:host` checks the source dashboard host with real Chromium: a saved project profile, Run test without a private runner credential, progress, stored evidence and history after restart. Install the workspace Chromium browser first. It uses disposable SQLite storage and local fixture servers, without external databases or AI services.

Migration tracking lives in `src/data/coverage.json`; assign each source heading a destination or an explicit historical/superseded reason. The release record is `src/data/releases.json`. Its stable install targets use `@latest`, so routine package releases do not require per-page version edits. Keep dated validation evidence accurate, and update guides when behavior changes. Do not replace legacy guides until the public site is reachable.
