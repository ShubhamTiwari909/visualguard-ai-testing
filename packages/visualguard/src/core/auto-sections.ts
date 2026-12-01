import type { Browser } from "playwright";
import { createContext, launchBrowser } from "../capture/browser.js";
import { NetworkTracker, scrollThrough } from "../capture/stabilize.js";
import type { ResolvedConfig } from "../config/resolve.js";
import { shortHash } from "../config/urls.js";
import { ConfigError } from "./errors.js";
import type { Env, JobSpec } from "./types.js";

interface Section {
  key: string | null;
  selector: string;
  heading: string;
  number: number;
}

async function inspect(
  browser: Browser,
  config: ResolvedConfig,
  job: JobSpec,
  env: Env,
  selector: string,
): Promise<Section[] | null> {
  const context = await createContext(browser, config, env, config.viewports[job.viewport]!);
  try {
    const page = await context.newPage();
    const url = job.urls[env];
    const hook = { page, url, env, route: job.route, viewport: job.viewport };
    const network = new NetworkTracker(page);
    await config.hooks.beforeNavigate?.(hook);
    const response = await page.goto(url, { waitUntil: "load" });
    if (response?.status() === 404 || response?.status() === 410) return null;
    if (!response?.ok()) throw new Error(`HTTP ${response?.status() ?? "unavailable"}`);
    if (job.waitFor) await page.waitForSelector(job.waitFor);
    if (config.stabilize.scrollToLoad) await scrollThrough(page, config.screenshot.maxHeight);
    await network.waitForQuiet(
      config.stabilize.networkQuietMs,
      config.stabilize.networkQuietTimeoutMs,
    );
    await config.hooks.beforeCapture?.(hook);
    return await page.evaluate((query) => {
      const sections = [];
      for (const element of document.querySelectorAll(query)) {
        const box = element.getBoundingClientRect();
        const visible = element.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        });
        if (!box.width || !box.height || !visible) continue;
        const testId = element.getAttribute("data-testid");
        const candidates = [];
        if (testId) candidates.push(`[data-testid=${CSS.escape(testId)}]`);
        if (element.id) candidates.push(`#${CSS.escape(element.id)}`);
        const unique = candidates.find((key) => document.querySelectorAll(key).length === 1);
        const path: string[] = [];
        if (!unique) {
          for (let node: Element | null = element; node; node = node.parentElement) {
            const children = node.parentElement?.children;
            const position = children ? Array.from(children).indexOf(node) + 1 : 1;
            path.unshift(`${node.localName}:nth-child(${position})`);
          }
        }
        sections.push({
          key: unique ?? null,
          selector: unique ?? path.join(" > "),
          heading: element.querySelector("h1,h2,h3,h4,h5,h6")?.textContent?.trim() ?? "",
          number: sections.length + 1,
        });
      }
      return sections;
    }, selector);
  } catch (cause) {
    throw new Error(
      `Cannot inspect sections on ${env} at ${job.urls[env]} (${job.viewport}): ${cause}`,
      { cause },
    );
  } finally {
    await context.close();
  }
}

function sectionJobs(job: JobSpec, production: Section[], staging: Section[]): JobSpec[] {
  const pairs = new Map<Section, Section>();
  const available = new Set(staging);
  // Preserve named sections across insertions and moves. For anonymous sections, a shared
  // unique heading is stronger evidence than position; pair the remaining ones in order.
  function indexHeadings(sections: Section[]) {
    const headings = new Map<string, Section | null>();
    for (const section of sections) {
      if (section.key || !section.heading) continue;
      headings.set(section.heading, headings.has(section.heading) ? null : section);
    }
    return headings;
  }
  const productionHeadings = indexHeadings(production);
  const stagingHeadings = indexHeadings(staging);
  const keys = new Map(staging.map((section) => [section.key, section]));
  for (const reference of production) {
    let match = reference.key ? keys.get(reference.key) : undefined;
    if (!reference.key && productionHeadings.get(reference.heading) === reference) {
      match = stagingHeadings.get(reference.heading) ?? undefined;
    }
    if (match) {
      pairs.set(reference, match);
      available.delete(match);
    }
  }
  const anonymous = [...available].filter((item) => !item.key).values();
  for (const reference of production) {
    if (reference.key || pairs.has(reference)) continue;
    const candidate = anonymous.next().value;
    if (candidate) {
      pairs.set(reference, candidate);
      available.delete(candidate);
    }
  }

  function build(reference?: Section, candidate?: Section): JobSpec {
    const section = (candidate ?? reference)!;
    const change = !reference ? "added" : !candidate ? "removed" : undefined;
    const identity = JSON.stringify([reference?.selector, candidate?.selector]);
    const title = section.heading ? ` · ${section.heading}` : "";
    return {
      ...job,
      id: `${job.id}--section-${shortHash(identity, 12)}`,
      name: `${job.name} · Section ${section.number}${title}`,
      screenshotSelector: section.selector,
      referenceSelector: reference?.selector,
      sectionChange: change,
    };
  }
  return [
    ...production.map((reference) => build(reference, pairs.get(reference))),
    ...[...available].map((candidate) => build(undefined, candidate)),
  ];
}

export async function planAutoSections(
  config: ResolvedConfig,
  jobs: JobSpec[],
  warnings: string[],
) {
  const mode = config.autoSections;
  if (!mode || !jobs.length) return jobs;
  if (config.mode !== "compare") {
    throw new ConfigError("autoSections requires two live environments");
  }
  const selector = mode === true ? "main > section" : mode.selector;
  const browser = await launchBrowser(config);
  const planned: JobSpec[] = [];
  try {
    for (const job of jobs) {
      if (job.screenshotSelector !== undefined || config.screenshot.selector) {
        planned.push(job);
        continue;
      }
      const production = await inspect(browser, config, job, "production", selector);
      const staging = await inspect(browser, config, job, "staging", selector);
      const sections = sectionJobs(job, production ?? [], staging ?? []);
      if (sections.length) planned.push(...sections);
      else {
        warnings.push(
          `${job.route} (${job.viewport}): no visible sections matching ${selector}; comparing the page.`,
        );
        planned.push(job);
      }
    }
    return planned;
  } finally {
    await browser.close();
  }
}
