import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createDocsServer } from "../mcp/server.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.writeHead(405).end();
    return;
  }
  if (req.headers.origin && req.headers.origin !== `https://${req.headers.host}`) {
    res.writeHead(403).end();
    return;
  }
  const server = createDocsServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.once("close", () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
