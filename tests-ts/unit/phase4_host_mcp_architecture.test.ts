import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createControlMcpServer } from "../../adapters/controlMcp.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { createGatewayMcpServer, GatewayDomainSchema } from "../../gateway/src/server.js";
import { PLATFORM_CONTROL_TOOLS, PLATFORM_WORKER_TOOLS } from "../../platform/mcp/index.js";
import { createStandaloneWorkerMcpServer } from "../../platform/mcp/workerCli.js";

function lineCount(relativePath: string): number {
  const source = fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");
  return source.trimEnd().split(/\r?\n/).length;
}

describe("Standalone domain, gateway, control, and worker MCP architecture", () => {
  it("accepts video as the gateway domain and rejects the retired media alias", () => {
    expect(GatewayDomainSchema.safeParse("video").success).toBe(true);
    expect(GatewayDomainSchema.safeParse("media").success).toBe(false);
  });

  it("registers exact unique tool counts across control (8), worker (4), gateway (4), video (15), modeling (10), and game (10)", async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-mcp-arch-"));
    const repoRoot = process.cwd();
    const cases: Array<{
      name: string;
      expectedCount: number;
      expectedNames?: readonly string[];
      create: () => {
        server: { connect: (t: InMemoryTransport) => Promise<void>; close: () => Promise<void> };
      };
    }> = [
      {
        name: "control",
        expectedCount: 8,
        expectedNames: [...PLATFORM_CONTROL_TOOLS, "get_server_info", "preflight_check"],
        create: () => createControlMcpServer({ dataRoot, repoRoot }),
      },
      {
        name: "worker",
        expectedCount: 4,
        expectedNames: PLATFORM_WORKER_TOOLS,
        create: () =>
          createStandaloneWorkerMcpServer({
            dataRoot,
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
      },
      {
        name: "gateway",
        expectedCount: 4,
        expectedNames: ["domain_discover", "domain_call", "domain_resource", "domain_skill"],
        create: () => createGatewayMcpServer({ repoRoot }),
      },
      {
        name: "video",
        expectedCount: 15,
        create: () => createMediaMcpServer({ dataRoot, repoRoot }),
      },
      {
        name: "modeling",
        expectedCount: 11,
        create: () => createModelingMcpServer({ dataRoot, repoRoot }),
      },
      {
        name: "game",
        expectedCount: 11,
        create: () => createGameMcpServer({ dataRoot, repoRoot }),
      },
    ];

    try {
      for (const spec of cases) {
        const { server } = spec.create();
        const client = new Client({ name: `mcp-arch-${spec.name}`, version: "1.0.0" });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        try {
          await server.connect(serverTransport);
          await client.connect(clientTransport);
          const { tools } = await client.listTools();
          const toolNames = tools.map(({ name }) => name);
          expect(toolNames, spec.name).toHaveLength(spec.expectedCount);
          expect(new Set(toolNames).size, spec.name).toBe(spec.expectedCount);
          if (spec.expectedNames) {
            expect([...toolNames].sort(), spec.name).toEqual([...spec.expectedNames].sort());
          }
          if (spec.name === "control") {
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
              {
                type: "text",
                text: expect.stringContaining('"startupSourceFingerprint": "platform:'),
              },
            ]);
          }
        } finally {
          try {
            await client.close();
          } finally {
            await server.close();
          }
        }
      }
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("keeps the standalone control plane composition root small", () => {
    expect(lineCount("../../adapters/controlMcp.ts")).toBeLessThan(250);
  });
});
