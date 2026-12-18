import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import * as hostMcp from "../../host/mcp/server.js";
import { PLATFORM_CONTROL_TOOLS, PLATFORM_WORKER_TOOLS } from "../../platform/mcp/index.js";
import { CONTROL_BOOTSTRAP_TOOLS, DIRECT_TOOLS } from "../../video/mcp/policy.js";
import * as videoMcp from "../../video/mcp/server.js";

const toolsets = [
  { toolset: "full", count: 68, names: [...DIRECT_TOOLS, ...PLATFORM_CONTROL_TOOLS] },
  { toolset: "direct", count: 62, names: DIRECT_TOOLS },
  { toolset: "control", count: 9, names: [...PLATFORM_CONTROL_TOOLS, ...CONTROL_BOOTSTRAP_TOOLS] },
  { toolset: "worker", count: 4, names: PLATFORM_WORKER_TOOLS },
] as const;

function lineCount(relativePath: string): number {
  const source = fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");
  return source.trimEnd().split(/\r?\n/).length;
}

describe("Phase 4 host MCP architecture", () => {
  it("re-exports the same public server API from the video entry point", () => {
    expect(videoMcp.createVideoMcpServer).toBe(hostMcp.createVideoMcpServer);
    expect(videoMcp.VIDEO_CREATOR_MCP_INSTRUCTIONS).toBe(hostMcp.VIDEO_CREATOR_MCP_INSTRUCTIONS);
    expect(videoMcp.summarizePluginRegistry).toBe(hostMcp.summarizePluginRegistry);
  });

  it.each(toolsets)("registers $count unique tools for the $toolset toolset", async (fixture) => {
    const { toolset, count, names } = fixture;
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-host-mcp-"));
    try {
      const { server, registeredTools } = hostMcp.createVideoMcpServer({
        role: "external_brain",
        toolset,
        dataRoot,
        repoRoot: process.cwd(),
        ...(toolset === "worker" && {
          taskScope: {
            projectId: "project-test",
            planId: "plan-test",
            taskId: "task-test",
            attemptId: "attempt-test",
            capabilities: [],
            allowedInputArtifactIds: [],
            stagingDir: path.join(dataRoot, "staging"),
          },
        }),
      });
      const client = new Client({ name: "host-mcp-architecture-test", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        expect(registeredTools).toHaveLength(count);
        expect(new Set(registeredTools).size).toBe(count);
        expect([...registeredTools].sort()).toEqual([...names].sort());

        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const { tools } = await client.listTools();
        expect(tools.map(({ name }) => name)).toEqual(registeredTools);
        if (toolset === "control") {
          const schema = tools.find(({ name }) => name === "preflight_check")?.inputSchema;
          expect(schema?.properties?.probeMode).toMatchObject({
            type: "string",
            enum: ["fast", "live"],
            description:
              "Probe mode: 'fast' (default ~1-2s) or 'live' (lightweight CLI inference handshake to catch upstream 403/429 blocks before dispatch).",
          });
          expect(schema?.required ?? []).not.toContain("probeMode");

          const preflight = await client.callTool({
            name: "preflight_check",
            arguments: { targets: ["deterministic-local"], probeMode: "live" },
          });
          expect(preflight.isError).not.toBe(true);
          expect(preflight.content).toEqual([
            { type: "text", text: expect.stringContaining('"probeMode": "live"') },
          ]);

          const info = await client.callTool({ name: "get_server_info" });
          expect(info.isError).not.toBe(true);
          expect(info.content).toEqual([
            { type: "text", text: expect.stringContaining('"startupSourceFingerprint": "host:') },
          ]);
        }
      } finally {
        try {
          await client.close();
        } finally {
          await server.close();
        }
      }
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("keeps the legacy shim and the composition root small", () => {
    expect(lineCount("../../video/mcp/server.ts")).toBeLessThan(30);
    expect(lineCount("../../host/mcp/server.ts")).toBeLessThan(250);
  });
});
