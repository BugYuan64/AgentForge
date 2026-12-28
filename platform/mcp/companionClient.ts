import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { ResourceDisabledError } from "../config/runtimeContext.js";
import { sanitizeWorkerEnv } from "../executors/processUtils.js";

export const CompanionMcpEndpointSchema = z.object({
  id: z.string().min(1).max(80),
  pool: z.string().min(1).max(64).default("companions"),
  enabled: z.boolean().default(false),
  transport: z.enum(["stdio", "http"]),
  command: z.string().min(1).max(400).optional(),
  args: z.array(z.string().max(300)).max(32).default([]),
  cwd: z.string().max(400).optional(),
  url: z.string().url().optional(),
  env: z.record(z.string(), z.string()).optional(),
  passEnv: z.array(z.string().min(1).max(80)).max(32).optional(),
  timeoutSec: z.number().positive().max(3600).default(180),
});
export type CompanionMcpEndpoint = z.infer<typeof CompanionMcpEndpointSchema>;

export interface CompanionMcpCallResult {
  isError: boolean;
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  text: string;
}

function buildTransport(endpoint: CompanionMcpEndpoint): {
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  stderrChunks: string[];
} {
  const stderrChunks: string[] = [];
  if (endpoint.transport === "stdio") {
    if (!endpoint.command?.trim()) {
      throw new Error(`Missing command for stdio companion MCP '${endpoint.id}'`);
    }
    const transport = new StdioClientTransport({
      command: endpoint.command,
      args: endpoint.args,
      cwd: endpoint.cwd,
      env: sanitizeWorkerEnv(endpoint.env, { passEnv: endpoint.passEnv }) as Record<string, string>,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrChunks.length < 64) {
        stderrChunks.push(String(chunk).slice(0, 2000));
      }
    });
    return { transport, stderrChunks };
  }
  if (!endpoint.url) {
    throw new Error(`Missing URL for HTTP companion MCP '${endpoint.id}'`);
  }
  const parsed = new URL(endpoint.url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Expected http(s) URL for companion MCP '${endpoint.id}'`);
  }
  return { transport: new StreamableHTTPClientTransport(parsed), stderrChunks };
}

export async function withCompanionMcpClient<T>(
  rawEndpoint: CompanionMcpEndpoint,
  run: (client: Client, stderrChunks: string[]) => Promise<T>,
  options: { clientName?: string; bypassEnableCheck?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const endpoint = CompanionMcpEndpointSchema.parse(rawEndpoint);
  if (!options.bypassEnableCheck && endpoint.enabled !== true) {
    throw new ResourceDisabledError(endpoint.pool, endpoint.id);
  }
  options.signal?.throwIfAborted();
  const { transport, stderrChunks } = buildTransport(endpoint);
  const client = new Client({
    name: options.clientName ?? "agentforge-companion-client",
    version: "0.1.0",
  });
  const timeoutMs = Math.round(endpoint.timeoutSec * 1000);
  try {
    await client.connect(transport, { timeout: timeoutMs, signal: options.signal });
    return await run(client, stderrChunks);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function listCompanionMcpTools(
  endpoint: CompanionMcpEndpoint,
  options: { clientName?: string; bypassEnableCheck?: boolean; signal?: AbortSignal } = {},
) {
  return withCompanionMcpClient(
    endpoint,
    async (client) => {
      const response = await client.listTools(undefined, {
        timeout: Math.round(endpoint.timeoutSec * 1000),
        signal: options.signal,
      });
      return response.tools;
    },
    options,
  );
}

export async function callCompanionMcpTool(
  endpoint: CompanionMcpEndpoint,
  toolName: string,
  args: Record<string, unknown>,
  options: { clientName?: string; bypassEnableCheck?: boolean; signal?: AbortSignal } = {},
): Promise<CompanionMcpCallResult> {
  if (!toolName.trim()) {
    throw new Error(`Missing toolName for companion MCP '${endpoint.id}'`);
  }
  return withCompanionMcpClient(
    endpoint,
    async (client) => {
      const result = await client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: Math.round(endpoint.timeoutSec * 1000),
        signal: options.signal,
      });
      const content = Array.isArray(result.content)
        ? (result.content as Array<Record<string, unknown>>)
        : [];
      const text = content
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text as string)
        .join("\n")
        .trim();
      return {
        isError: result.isError === true,
        content,
        structuredContent: result.structuredContent,
        text,
      };
    },
    options,
  );
}
