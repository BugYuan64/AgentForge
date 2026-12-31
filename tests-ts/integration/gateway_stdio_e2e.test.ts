import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

const tempDirs: string[] = [];
// A generated 4 × 4 RGB PNG with a solid blue fill.
const sourcePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGPQS10ORwzEcQD28xOhnduDvQAAAABJRU5ErkJggg==",
  "base64",
);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it("discovers, routes to, and evicts real domain MCP children over Gateway stdio", async () => {
  const repoRoot = process.cwd();
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agentforge-gateway-stdio-"));
  tempDirs.push(dataRoot);
  const tsxCli = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  const gatewayEntry = path.resolve(repoRoot, "gateway/src/cli.ts");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, gatewayEntry, "--repo-root", repoRoot, "--data-root", dataRoot],
    cwd: repoRoot,
    env: { AGENTFORGE_IGNORE_LOCAL_OVERRIDES_UNDER: repoRoot, TSX_DISABLE_CACHE: "1" },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "gateway-stdio-e2e", version: "1.0.0" });
  const signal = AbortSignal.timeout(105_000);

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }, CallToolResultSchema, {
        signal,
        timeout: 30_000,
      }),
    );
    const block = result.content.find((item) => item.type === "text");
    expect(result.isError, block?.text).not.toBe(true);
    if (!block) throw new Error(`Missing text result from ${name}`);
    const data: unknown = JSON.parse(block.text);
    return { data, content: result.content };
  };

  try {
    await client.connect(transport, { signal, timeout: 30_000 });
    const { tools } = await client.listTools(undefined, { signal, timeout: 30_000 });
    expect(tools.map(({ name }) => name).sort()).toEqual([
      "domain_call",
      "domain_discover",
      "domain_resource",
      "domain_skill",
    ]);
    const schemaBytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
    const instructionsBytes = Buffer.byteLength(client.getInstructions() ?? "", "utf8");
    expect(Math.round((schemaBytes + instructionsBytes) / 4)).toBeLessThanOrEqual(800);

    const initial = await call("domain_discover", {});
    expect(initial.data).toMatchObject({
      domains: ["image", "video", "modeling", "game", "control"].map((domain) => ({
        domain,
        status: "idle",
      })),
    });

    const modeling = await call("domain_discover", { domain: "modeling" });
    expect(modeling.data).toMatchObject({
      domain: "modeling",
      status: "warm",
      toolCount: 11,
      tools: expect.arrayContaining([expect.objectContaining({ name: "apply_material" })]),
    });

    const model = await call("domain_call", {
      domain: "modeling",
      tool: "apply_material",
      projectDir: path.join(dataRoot, "modeling-project"),
      args: { presetModelId: "phone", materialId: "brushed-metal" },
    });
    expect(model.data).toMatchObject({
      materialId: "brushed-metal",
      inspection: { valid: true },
    });

    const projectId = "gateway-image";
    const projectDir = path.join(dataRoot, "image-project");
    const created = await call("domain_call", {
      domain: "image",
      tool: "image_project",
      projectDir,
      args: { action: "create", projectId, title: "Gateway image test" },
    });
    expect(created.data).toMatchObject({ projectId });

    const assetId = "source-image";
    const sourcePath = path.join(dataRoot, "source.png");
    fs.writeFileSync(sourcePath, sourcePng);
    const imported = await call("domain_call", {
      domain: "image",
      tool: "image_generate",
      projectDir,
      args: { action: "import", projectId, sourcePath, assetId, returnImage: false },
    });
    expect(imported.data).toMatchObject({ assetId, width: 4, height: 4 });

    const outputFilename = "contact-sheet.png";
    const sheet = await call("domain_call", {
      domain: "image",
      tool: "image_edit",
      projectDir,
      args: {
        action: "contact_sheet",
        projectId,
        assetIds: [assetId],
        columns: 1,
        tileWidth: 4,
        tileHeight: 4,
        outputFilename,
        returnImage: true,
      },
    });
    expect(sheet.data).toMatchObject({ assetIds: [assetId], columns: 1, rows: 1 });
    const sheetBytes = fs.readFileSync(path.join(projectDir, "sheets", outputFilename));
    expect(sheetBytes.subarray(0, 8)).toEqual(sourcePng.subarray(0, 8));
    expect(sheet.content.filter(({ type }) => type === "image")).toEqual([
      { type: "image", mimeType: "image/png", data: sheetBytes.toString("base64") },
    ]);

    const uri = "videocreator://resource-cards";
    const resource = await call("domain_resource", { domain: "modeling", uri });
    const { contents } = z
      .object({
        domain: z.literal("modeling"),
        uri: z.literal(uri),
        contents: z.tuple([
          z.object({
            uri: z.literal(uri),
            mimeType: z.literal("application/json"),
            text: z.string(),
          }),
        ]),
      })
      .parse(resource.data);
    expect(JSON.parse(contents[0].text)).toMatchObject({
      schemaVersion: 1,
      domain: "modeling",
      cards: expect.any(Array),
    });

    const evicted = await call("domain_discover", { action: "evict", domain: "modeling" });
    expect(evicted.data).toEqual({ evicted: ["modeling"], activeDomains: ["image"] });
    const respawned = await call("domain_discover", { domain: "modeling" });
    expect(respawned.data).toEqual(modeling.data);
  } catch (error) {
    if (stderr.trim()) throw new Error(`Gateway stdio failed. ${stderr.trim()}`, { cause: error });
    throw error;
  } finally {
    await client.close();
  }
}, 120_000);
