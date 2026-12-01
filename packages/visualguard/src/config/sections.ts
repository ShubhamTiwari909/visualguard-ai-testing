import type { RouteObject } from "./schema.js";

/** Plan one comparison per matching child of a unique container, in sibling order. */
export function numberedSections(
  path: string,
  { parent, selector, count }: { parent: string; selector: string; count: number },
): RouteObject[] {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error("Expected a positive section count");
  }
  if (!parent.trim() || !selector.trim()) throw new Error("Expected a parent and section selector");
  return Array.from({ length: count }, (_, index) => ({
    path,
    name: `${path} · Section ${index + 1}`,
    screenshot: { selector: `:is(${parent}) > :nth-child(${index + 1} of ${selector})` },
  }));
}
