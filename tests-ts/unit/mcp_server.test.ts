import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { ROLE_TOOL_ALLOWLIST } from "../../video/mcp/policy.js";
import { createVideoMcpServer } from "../../video/mcp/server.js";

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

async function connectClient(options: Parameters<typeof createVideoMcpServer>[0]) {
  const created = createVideoMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await created.server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    ...created,
    client,
    close: async () => {
      await client.close();
      await created.server.close();
    },
  };
}

describe("V5 Role-Scoped MCP Server", () => {
  it("exposes strictly role-filtered tool allowlists and zero generic bash/fs tools", async () => {
    const root = makeTempRoot();
    for (const role of [
      "external_brain",
      "director",
      "template_filler",
      "shot_coder",
      "visual_reviewer",
    ] as const) {
      const conn = await connectClient({ role, dataRoot: root, repoRoot: process.cwd() });
      try {
        const listed = await conn.client.listTools();
        const names = listed.tools.map((t) => t.name).sort();
        const expected = [...ROLE_TOOL_ALLOWLIST[role]].sort();
        expect(names).toEqual(expected);
        expect(names).not.toContain("bash");
        expect(names).not.toContain("read_file");
        expect(names).not.toContain("write_file");
      } finally {
        await conn.close();
      }
    }
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("compare_with_reference");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("render_shot_still");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("clear_cache");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("cleanup_project_build");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("read_skill");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("platform_capabilities");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("creation_project");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("plan_manage");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("run_control");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("artifact_manage");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("patch_submit");
    expect(ROLE_TOOL_ALLOWLIST.visual_reviewer).not.toContain("set_shot_props");
    expect(ROLE_TOOL_ALLOWLIST.visual_reviewer).not.toContain("write_custom_shot");
    expect(ROLE_TOOL_ALLOWLIST.shot_coder).not.toContain("clear_cache");
    expect(ROLE_TOOL_ALLOWLIST.shot_coder).not.toContain("cleanup_project_build");
    expect(ROLE_TOOL_ALLOWLIST.shot_coder).not.toContain("read_skill");
  });

  it("supports external_brain project lifecycle, resources, and strict shot_coder scope enforcement", async () => {
    const root = makeTempRoot();
    const referenceIds = { intro: "", "custom-01": "" };
    const brain = await connectClient({
      role: "external_brain",
      dataRoot: root,
      repoRoot: process.cwd(),
    });
    try {
      const resources = await brain.client.listResources();
      const uris = resources.resources.map((r) => r.uri).sort();
      expect(uris).toEqual([
        "videocreator://asset-packs",
        "videocreator://audio-presets",
        "videocreator://blender-rigs-presets",
        "videocreator://components",
        "videocreator://fonts-presets",
        "videocreator://hdri-presets",
        "videocreator://image-templates-presets",
        "videocreator://luts-presets",
        "videocreator://manim-presets",
        "videocreator://materials-presets",
        "videocreator://models-presets",
        "videocreator://plan-templates",
        "videocreator://platform-capabilities",
        "videocreator://policy",
        "videocreator://primitives",
        "videocreator://production-presets",
        "videocreator://resource-library",
        "videocreator://shaders-presets",
        "videocreator://shots-presets",
        "videocreator://skills",
        "videocreator://style-anchors-presets",
        "videocreator://templates",
        "videocreator://tts-voices",
        "videocreator://vectors-presets",
        "videocreator://workflow-nodes",
        "videocreator://workflows-presets",
      ]);

      const libraryRes = await brain.client.readResource({
        uri: "videocreator://resource-library",
      });
      const libraryPayload = JSON.parse(
        (libraryRes.contents[0] as { text?: string })?.text ?? "{}",
      ) as { totalProjects?: number; projects?: unknown[] };
      expect(libraryPayload.totalProjects).toBe(40);
      expect(libraryPayload.projects?.length).toBe(40);

      const createdRes = await brain.client.callTool({
        name: "create_project",
        arguments: {
          id: "mcp-demo",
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

      const propsRes = await brain.client.callTool({
        name: "set_shot_props",
        arguments: {
          projectId: "mcp-demo",
          shotId: "intro",
          props: { headline: "Updated via MCP" },
        },
      });
      expect(propsRes.isError).not.toBe(true);
      for (const shotId of ["intro", "custom-01"] as const) {
        const reference = await brain.client.callTool({
          name: "import_reference",
          arguments: { projectId: "mcp-demo", shotId, styleAnchorId: "ceramic-orbit" },
        });
        expect(reference.isError).not.toBe(true);
        const [result] = reference.content as [{ text: string }, ...unknown[]];
        referenceIds[shotId] = JSON.parse(result.text).id;
      }
    } finally {
      await brain.close();
    }

    // Bound shot_coder: can ONLY touch mcp-demo / custom-01
    const coder = await connectClient({
      role: "shot_coder",
      dataRoot: root,
      repoRoot: process.cwd(),
      boundProjectId: "mcp-demo",
      boundShotId: "custom-01",
    });
    try {
      const inspect = (referenceId: string) =>
        coder.client.callTool({
          name: "inspect_reference",
          arguments: { projectId: "mcp-demo", referenceId },
        });
      const ownReference = await inspect(referenceIds["custom-01"]);
      expect(ownReference.isError).not.toBe(true);
      expect(ownReference.content).toMatchObject([{ type: "text" }, { type: "image" }]);
      const otherReference = await inspect(referenceIds.intro);
      expect(otherReference.isError).toBe(true);
      expect(otherReference.content).toMatchObject([
        { type: "text", text: expect.stringContaining("scope_violation") },
      ]);

      // Cross-project access must fail with scope_violation
      const wrongProject = await coder.client.callTool({
        name: "get_project_state",
        arguments: { projectId: "other-proj" },
      });
      expect(wrongProject.isError).toBe(true);

      // Cross-shot write must fail with scope_violation
      const wrongShot = await coder.client.callTool({
        name: "write_custom_shot",
        arguments: {
          projectId: "mcp-demo",
          shotId: "custom-02",
          tsxCode: "export const CustomShot = () => null;",
        },
      });
      expect(wrongShot.isError).toBe(true);

      // Assigned shot write succeeds cleanly
      const goodShot = await coder.client.callTool({
        name: "write_custom_shot",
        arguments: {
          projectId: "mcp-demo",
          shotId: "custom-01",
          tsxCode: `import React from "react";
import { AbsoluteFill } from "remotion";
export const CustomShot: React.FC = () => <AbsoluteFill>OK</AbsoluteFill>;
`,
        },
      });
      expect(goodShot.isError).not.toBe(true);
    } finally {
      await coder.close();
    }

    // Visual reviewer can submit structured review
    const reviewer = await connectClient({
      role: "visual_reviewer",
      dataRoot: root,
      repoRoot: process.cwd(),
      boundProjectId: "mcp-demo",
    });
    try {
      const stateText = (
        (
          await reviewer.client.callTool({
            name: "get_project_state",
            arguments: { projectId: "mcp-demo" },
          })
        ).content as Array<{ text: string }>
      )[0]!.text;
      const state = JSON.parse(stateText);
      const revRes = await reviewer.client.callTool({
        name: "submit_review",
        arguments: {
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
      await reviewer.close();
    }
  });
});
