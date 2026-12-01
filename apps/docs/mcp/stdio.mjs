import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createDocsServer } from "./server.mjs";

await createDocsServer().connect(new StdioServerTransport());
