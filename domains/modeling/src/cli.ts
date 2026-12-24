import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "../../../platform/config/envLoader.js";
import { createModelingHandlers } from "./mcp/server.js";

function parseFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx === -1 ? undefined : argv[idx + 1];
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const defaultRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const repoRoot = path.resolve(
    parseFlag(argv, "--repo-root") ?? process.env.AGENTFORGE_REPO_ROOT ?? defaultRoot,
  );
  loadProjectEnv(repoRoot);
  const ctx = createModelingHandlers({
    repoRoot,
    dataRoot: parseFlag(argv, "--data-root") ?? process.env.AGENTFORGE_MODELING_DATA_ROOT,
    configPath: parseFlag(argv, "--config"),
  });

  try {
    if (!command || command === "help" || command === "--help") {
      process.stdout.write(
        `${JSON.stringify(
          {
            domain: "modeling",
            usage:
              "vc-modeling <tool> [--json '{...}' | --file args.json] [--project-dir <user-dir>] [--data-root <dir>]",
            tools: Object.keys(ctx.handlers),
          },
          null,
          2,
        )}\n`,
      );
      return;
    }
    const handler = ctx.handlers[command];
    if (!handler) {
      throw new Error(
        `Unknown modeling command '${command}'. Available: ${Object.keys(ctx.handlers).join(", ")}`,
      );
    }
    const jsonInline = parseFlag(argv, "--json");
    const jsonFile = parseFlag(argv, "--file");
    const args: Record<string, unknown> = jsonFile
      ? JSON.parse(fs.readFileSync(path.resolve(jsonFile), "utf8").replace(/^\uFEFF/, ""))
      : jsonInline
        ? JSON.parse(jsonInline.replace(/^\uFEFF/, ""))
        : {};
    const projectDirFlag = parseFlag(argv, "--project-dir");
    if (projectDirFlag && (args.projectDir === undefined || args.projectDir === "")) {
      args.projectDir = projectDirFlag;
    }
    const outcome = await handler(args);
    const dataObj =
      outcome.data && typeof outcome.data === "object" && !Array.isArray(outcome.data)
        ? (outcome.data as Record<string, unknown>)
        : undefined;
    const semanticOk = dataObj?.ok !== false;
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: semanticOk,
          domain: "modeling",
          tool: command,
          data: outcome.data,
          ...(outcome.inlineImages?.length
            ? { imagePaths: outcome.inlineImages.map((img) => img.path) }
            : {}),
        },
        null,
        2,
      )}\n`,
    );
    if (!semanticOk) {
      process.exitCode = 1;
    }
  } finally {
    ctx.close();
  }
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ ok: false, domain: "modeling", error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exit(1);
});
