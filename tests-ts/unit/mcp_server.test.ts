import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createControlMcpServer } from "../../adapters/controlMcp.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { createGatewayMcpServer } from "../../gateway/src/server.js";
import { PLATFORM_CONTROL_TOOLS, PLATFORM_WORKER_TOOLS } from "../../platform/mcp/policy.js";
import { createStandaloneWorkerMcpServer } from "../../platform/mcp/workerCli.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-mcp-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function connectServer<
  T extends { connect: (t: InMemoryTransport) => Promise<void>; close: () => Promise<void> },
>(server: T) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    server,
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("Standalone Domain, Control, Gateway & Scoped Worker MCP Servers", () => {
  it("exposes strictly scoped domain/control/worker tool surfaces and zero generic bash/fs tools", async () => {
    const root = makeTempRoot();
    const repoRoot = process.cwd();

    const surfaces = [
      {
        label: "gateway",
        expectedTools: ["domain_discover", "domain_call", "domain_resource", "domain_skill"],
        create: () => createGatewayMcpServer({ repoRoot }).server,
      },
      {
        label: "control",
        expectedTools: [...PLATFORM_CONTROL_TOOLS, "get_server_info", "preflight_check"],
        create: () => createControlMcpServer({ dataRoot: root, repoRoot }).server,
      },
      {
        label: "worker",
        expectedTools: [...PLATFORM_WORKER_TOOLS],
        create: () =>
          createStandaloneWorkerMcpServer({
            dataRoot: root,
            taskScope: {
              projectId: "mcp-demo",
              planId: "plan-demo",
              taskId: "task-demo",
              attemptId: "att-demo",
              capabilities: [],
              allowedInputArtifactIds: [],
              stagingDir: path.join(root, "staging"),
            },
          }).server,
      },
      {
        label: "media",
        expectedCount: 15,
        create: () => createMediaMcpServer({ dataRoot: root, repoRoot }).server,
      },
      {
        label: "modeling",
        expectedCount: 11,
        create: () => createModelingMcpServer({ dataRoot: root, repoRoot }).server,
      },
      {
        label: "game",
        expectedCount: 10,
        create: () => createGameMcpServer({ dataRoot: root, repoRoot }).server,
      },
    ];

    for (const surface of surfaces) {
      const conn = await connectServer(surface.create());
      try {
        const listed = await conn.client.listTools();
        const names = listed.tools.map((t) => t.name).sort();
        if (surface.expectedTools) {
          expect(names, surface.label).toEqual([...surface.expectedTools].sort());
        } else if (surface.expectedCount !== undefined) {
          expect(names, surface.label).toHaveLength(surface.expectedCount);
        }
        expect(names).not.toContain("bash");
        expect(names).not.toContain("read_file");
        expect(names).not.toContain("write_file");
      } finally {
        await conn.close();
      }
    }
  });

  it("supports full Media MCP project lifecycle, read-only resources, reference inspection, custom shots, and visual review", async () => {
    const root = makeTempRoot();
    const repoRoot = process.cwd();
    const referenceIds = { intro: "", "custom-01": "" };

    const control = await connectServer(
      createControlMcpServer({ dataRoot: root, repoRoot }).server,
    );
    try {
      const ctrlResources = await control.client.listResources();
      expect(ctrlResources.resources.map((r) => r.uri).sort()).toEqual([
        "videocreator://plan-templates",
        "videocreator://platform-capabilities",
        "videocreator://resource-cards",
        "videocreator://workflow-nodes",
      ]);
    } finally {
      await control.close();
    }

    const media = await connectServer(createMediaMcpServer({ dataRoot: root, repoRoot }).server);
    try {
      const resources = await media.client.listResources();
      const uris = resources.resources.map((r) => r.uri).sort();
      expect(uris).toEqual([
        "videocreator://asset-packs",
        "videocreator://resource-cards",
        "videocreator://resource-library",
        "videocreator://skills",
        "videocreator://tts-voices",
      ]);

      const libraryRes = await media.client.readResource({
        uri: "videocreator://resource-library",
      });
      const libraryPayload = JSON.parse(
        (libraryRes.contents[0] as { text?: string })?.text ?? "{}",
      ) as { totalProjects?: number; projects?: unknown[] };
      expect(libraryPayload.totalProjects).toBe(40);
      expect(libraryPayload.projects?.length).toBe(40);

      const createdRes = await media.client.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "mcp-demo",
          name: "MCP Demo Video",
          storyboard: {
            schemaVersion: 1,
            title: "MCP Demo",
            category: "tech_explainer",
            theme: "obsidian-editorial",
            fps: 30,
            width: 1280,
            height: 720,
            shots: [
              {
                kind: "template",
                id: "intro",
                title: "Intro",
                componentId: "title_card",
                durationInFrames: 60,
                transition: "fade",
                props: { headline: "Hello MCP" },
              },
              {
                kind: "custom",
                id: "custom-01",
                title: "Custom Shot 1",
                customFile: "shots/custom-01.tsx",
                durationInFrames: 60,
                transition: "fade",
                props: {},
              },
            ],
          },
        },
      });
      expect(createdRes.isError).not.toBe(true);

      const propsRes = await media.client.callTool({
        name: "storyboard_manage",
        arguments: {
          action: "set_props",
          projectId: "mcp-demo",
          shotId: "intro",
          props: { headline: "Updated via MCP" },
        },
      });
      expect(propsRes.isError).not.toBe(true);

      for (const shotId of ["intro", "custom-01"] as const) {
        const reference = await media.client.callTool({
          name: "reference_manage",
          arguments: {
            action: "import",
            projectId: "mcp-demo",
            shotId,
            styleAnchorId: "ceramic-orbit",
          },
        });
        expect(reference.isError).not.toBe(true);
        const [result] = reference.content as [{ text: string }, ...unknown[]];
        referenceIds[shotId] = JSON.parse(result.text).id;
      }

      const ownReference = await media.client.callTool({
        name: "reference_manage",
        arguments: {
          action: "inspect",
          projectId: "mcp-demo",
          referenceId: referenceIds["custom-01"],
        },
      });
      expect(ownReference.isError).not.toBe(true);
      expect(ownReference.content).toMatchObject([{ type: "text" }, { type: "image" }]);

      // Unknown project must fail cleanly
      const wrongProject = await media.client.callTool({
        name: "media_project",
        arguments: { action: "get", projectId: "other-proj" },
      });
      expect(wrongProject.isError).toBe(true);

      // Assigned shot write succeeds cleanly
      const goodShot = await media.client.callTool({
        name: "shot_code",
        arguments: {
          action: "write_shot",
          projectId: "mcp-demo",
          shotId: "custom-01",
          code: `import React from "react";
import { AbsoluteFill } from "remotion";
export const CustomShot: React.FC = () => <AbsoluteFill>OK</AbsoluteFill>;
`,
        },
      });
      expect(goodShot.isError).not.toBe(true);

      const stateText = (
        (
          await media.client.callTool({
            name: "media_project",
            arguments: { action: "get", projectId: "mcp-demo" },
          })
        ).content as Array<{ text: string }>
      )[0]!.text;
      const state = JSON.parse(stateText);
      const revRes = await media.client.callTool({
        name: "qc_and_report",
        arguments: {
          action: "submit_review",
          projectId: "mcp-demo",
          review: {
            reviewId: "rev_001",
            projectId: "mcp-demo",
            round: 1,
            reviewerExecutor: "claude-cli",
            contentHash: state.contentHash,
            verdict: "approve",
            summary: "All keyframes crisp and legible.",
            issues: [],
            affectedShotIds: [],
            createdAt: new Date().toISOString(),
          },
        },
      });
      expect(revRes.isError).not.toBe(true);
    } finally {
      await media.close();
    }
  });
});
