import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-mcp-stdio-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Real Stdio Media MCP Server E2E", () => {
  it("connects via StdioClientTransport to domains/media MCP and drives projects, governance, and worker batches", async () => {
    const dataRoot = makeTempRoot();
    const pluginsPath = path.join(dataRoot, "plugins.test.json");
    const tsxCli = path.resolve(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    const mcpCli = path.resolve(process.cwd(), "domains", "media", "src", "mcp", "cli.ts");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, mcpCli, "--data-root", dataRoot, "--plugins-config", pluginsPath],
      cwd: process.cwd(),
      stderr: "pipe",
    });

    const client = new Client({ name: "external-brain-e2e", version: "1.0.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.length).toBe(15);
      for (const expectedTool of [
        "media_env",
        "media_catalog",
        "media_project",
        "media_ideation",
        "prompt_manage",
        "storyboard_manage",
        "shot_code",
        "asset_manage",
        "audio_manage",
        "reference_manage",
        "web_capture",
        "media_produce",
        "render_media",
        "qc_and_report",
        "worker_and_handoff",
      ]) {
        expect(tools.tools.some((t) => t.name === expectedTool)).toBe(true);
      }

      const createRes = await client.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "stdio-promo",
          name: "Stdio MCP Promo",
          templateId: "tpl-product-promo",
        },
      });
      expect(createRes.isError).not.toBe(true);

      const validateRes = await client.callTool({
        name: "storyboard_manage",
        arguments: { action: "validate", projectId: "stdio-promo" },
      });
      expect(validateRes.isError).not.toBe(true);
      const parsed = JSON.parse(
        ((validateRes.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text,
      );
      expect(parsed.ok).toBe(true);

      const skillsResource = await client.readResource({ uri: "videocreator://skills" });
      const skills = JSON.parse(
        ((skillsResource.contents as Array<{ text: string }>)[0] ?? { text: "{}" }).text,
      );
      expect(Array.isArray(skills.skills)).toBe(true);

      // Configure workers (claude-cli + codex-cli) & v3 modelingTools (sculta-mcp) via MCP media_env(configure).
      // Option B lock must reject unapproved enabled toggles, then succeed with explicit userApprovedEnableToggle + approvalNote.
      const cfgPatch = {
        workers: {
          enabled: true,
          executors: {
            "claude-cli": { enabled: true, kind: "claude_cli", binary: "claude", extraArgs: [] },
            "codex-cli": { enabled: true, kind: "codex_cli", binary: "codex", extraArgs: [] },
          },
          slots: {
            director: {
              primary: "claude-cli",
              fallback: "codex-cli",
              skills: ["product-promo"],
              mcps: [],
            },
            template_filler: {
              primary: "codex-cli",
              fallback: "claude-cli",
              skills: ["marketing-batch"],
              mcps: [],
            },
            shot_coder: {
              primary: "codex-cli",
              fallback: "claude-cli",
              skills: ["ui-demo"],
              mcps: ["sculta-mcp"],
            },
            visual_reviewer: {
              primary: "claude-cli",
              fallback: "codex-cli",
              skills: ["visual-qc-review"],
              mcps: [],
            },
          },
        },
        modelingTools: [
          {
            id: "sculta-mcp",
            name: "Sculta 3D MCP",
            category: "modeling_3d",
            enabled: true,
            transport: "stdio",
            command: "npx",
            args: ["-y", "-p", "sculta-3d", "sculta-mcp"],
            env: {},
            purpose: "3D CAD modeling",
            recommendedFor: ["product_promo"],
          },
        ],
      };
      const blockedCfgRes = await client.callTool({
        name: "media_env",
        arguments: { action: "configure", patch: cfgPatch },
      });
      expect(blockedCfgRes.isError).toBe(true);
      expect(
        ((blockedCfgRes.content as Array<{ text: string }>)[0] ?? { text: "" }).text,
      ).toContain("RESOURCE_ENABLE_APPROVAL_REQUIRED");

      const cfgRes = await client.callTool({
        name: "media_env",
        arguments: {
          action: "configure",
          patch: cfgPatch,
          userApprovedEnableToggle: true,
          approvalNote: "User approved enabling workers and sculta-mcp in stdio E2E test",
        },
      });
      expect(cfgRes.isError).not.toBe(true);

      const dispatchRes = await client.callTool({
        name: "worker_and_handoff",
        arguments: {
          action: "worker_start",
          projectId: "stdio-promo",
          role: "shot_coder",
          shotId: "intro",
          brief: "Polish hero shot via dynamically selected Codex + skill + companion MCP.",
          executorId: "codex-cli",
          skills: ["product-promo", "3d-sculta-showcase"],
          mcps: ["sculta-mcp"],
          dryRun: true,
        },
      });
      expect(dispatchRes.isError).not.toBe(true);
      const dispatched = JSON.parse(
        ((dispatchRes.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text,
      );
      expect(dispatched.mode).toBe("dry_run");
      expect(dispatched.selectedExecutorId).toBe("codex-cli");
      expect(dispatched.selectedSkills).toEqual(["product-promo", "3d-sculta-showcase"]);
      expect(dispatched.selectedMcps).toEqual(["sculta-mcp"]);
      const stagedMcp = JSON.parse(fs.readFileSync(dispatched.mcpConfigPath, "utf8"));
      expect(Object.keys(stagedMcp.mcpServers).sort()).toEqual(["sculta-mcp"]);

      // Test parallel multi-instance fan-out across disjoint shots (2 simultaneous codex-cli instances)
      const batchRes = await client.callTool({
        name: "worker_and_handoff",
        arguments: {
          action: "worker_batch",
          projectId: "stdio-promo",
          maxConcurrency: 3,
          dryRun: true,
          tasks: [
            {
              taskId: "t1",
              role: "template_filler",
              shotId: "intro",
              brief: "Fast copy pass on intro",
              executorId: "codex-cli",
              effort: "low",
              skills: ["product-promo"],
            },
            {
              taskId: "t2",
              role: "template_filler",
              shotId: "impact-metrics",
              brief: "Fast copy pass on metrics",
              executorId: "codex-cli",
              effort: "low",
              skills: ["product-promo"],
            },
          ],
        },
      });
      expect(batchRes.isError).not.toBe(true);
      const batch = JSON.parse(
        ((batchRes.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text,
      );
      expect(batch.total).toBe(2);
      expect(batch.succeeded).toBe(2);
      expect(batch.results[0].effectiveEffort).toBe("low");
      expect(batch.results[0].isolatedWorkDir).not.toBe(batch.results[1].isolatedWorkDir);
    } finally {
      await client.close();
    }
  }, 60000);
});
