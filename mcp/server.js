#!/usr/bin/env node
// pzzacode-mcp server. Exposes everything PzzaCode's device agent manages -
// terminals, ports, forwarding, accounts/usage/spend, files, MCP wiring and
// remote install - as tools any MCP-speaking agent (Claude, Codex, Zed, …) can
// call. It drives the same guarded HTTP backend the app uses, so nothing here
// runs shell directly. The HTTP client lives in ./lib/agent.js and the tool
// table in ./lib/tools.js; this file just wires them to the MCP transport.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { calledTool, listTools } from "./lib/catalog.js";
import { toolResult } from "./lib/results.js";
import { redactTerminalOutput } from "../server/lib/terminal-redaction.js";
import { MCP_INSTRUCTIONS } from "../server/lib/mcp-instructions.js";

const server = new Server(
  { name: "pzzacode-mcp", version: "0.2.21" },
  { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: listTools(server.getClientVersion()?.name),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { tool, args } = calledTool(req.params.name, req.params.arguments);
  try {
    const result = await tool.run(args);
    return toolResult(tool.name, result);
  } catch (e) {
    return { content: [{ type: "text", text: JSON.stringify({ error: { code: typeof e.code === "string" && /^[A-Z_]{1,80}$/.test(e.code) ? e.code : "TOOL_FAILED", status: Number.isInteger(e.status) ? e.status : 500, message: redactTerminalOutput(String(e.message || "Tool failed")).text.slice(0, 4096), ...(typeof e.requestId === "string" && /^[a-f0-9-]{36}$/.test(e.requestId) ? { requestId: e.requestId } : {}) } }) }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
