import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import handler from "../api/mcp.mjs";

for (const mode of ["stdio", "http"]) {
  test(`documentation questions over ${mode}`, async (t) => {
    let transport;
    if (mode === "stdio") {
      transport = new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../mcp/stdio.mjs", import.meta.url))],
      });
    } else {
      const http = createServer(handler);
      await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
      t.after(() => new Promise((resolve) => http.close(resolve)));
      transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${http.address().port}/api/mcp`),
      );
    }
    const client = new Client({ name: "docs-test", version: "1" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name).sort();
      assert.deepEqual(names, ["read_doc", "search_docs"]);
      const search = await client.callTool({
        name: "search_docs",
        arguments: { query: "section capture" },
      });
      const results = JSON.parse(search.content[0].text);
      const hit = results.find((page) => page.id === "guides/section-capture");
      assert.ok(hit);
      const read = await client.callTool({ name: "read_doc", arguments: { id: hit.id } });
      const page = JSON.parse(read.content[0].text);
      assert.match(page.text, /data-testid/);
      assert.equal(page.url, hit.url);
      const missing = await client.callTool({
        name: "read_doc",
        arguments: { id: "../package.json" },
      });
      assert.equal(missing.isError, true);
    } finally {
      await client.close();
    }
  });
}
