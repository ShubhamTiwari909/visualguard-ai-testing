import { readdirSync, readFileSync } from "node:fs";
import matter from "gray-matter";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const root = new URL("../src/content/docs/", import.meta.url);
const origin = process.env.DOCS_PUBLIC_URL || "https://visualguard-ai-testing.vercel.app/";
const pages = new Map();
for (const file of readdirSync(root, { recursive: true })) {
  if (!file.endsWith(".md") || file === "404.md") continue;
  const { data, content } = matter(readFileSync(new URL(file, root), "utf8"));
  const id = file.slice(0, -3);
  const path = id.replace(/\/index$/, "") + "/";
  pages.set(id, {
    id,
    title: data.title,
    description: data.description,
    url: new URL(path, origin).href,
    content: content.trim(),
  });
}

const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

export function createDocsServer() {
  const server = new McpServer({ name: "visualguard-docs", version: "1.0.0" });
  server.registerTool(
    "search_docs",
    {
      description: "Find VisualGuard guides by keyword. Read a matching page for evidence.",
      inputSchema: { query: z.string().trim().min(1).max(300) },
    },
    ({ query }) => {
      const terms = new Set(query.toLowerCase().match(/[a-z0-9_-]+/g));
      const matches = [];
      for (const { content, ...page } of pages.values()) {
        let score = 0;
        for (const term of terms) {
          if (page.title.toLowerCase().includes(term)) score += 8;
          if (page.id.includes(term)) score += 5;
          if (page.description?.toLowerCase().includes(term)) score += 3;
          if (content.toLowerCase().includes(term)) score++;
        }
        if (score) matches.push({ page, score });
      }
      matches.sort((a, b) => b.score - a.score || a.page.id.localeCompare(b.page.id));
      return result(matches.slice(0, 8).map(({ page }) => page));
    },
  );
  server.registerTool(
    "read_doc",
    {
      description: "Read a guide by ID. Cite its URL and use nextOffset to continue.",
      inputSchema: { id: z.string().max(200), offset: z.number().int().nonnegative().optional() },
    },
    ({ id, offset = 0 }) => {
      const page = pages.get(id);
      if (!page) return { ...result("Unknown documentation ID. Use search_docs."), isError: true };
      const { content, ...metadata } = page;
      const end = offset + 12000;
      return result({
        ...metadata,
        text: content.slice(offset, end),
        nextOffset: end < content.length ? end : null,
      });
    },
  );
  return server;
}
