#!/usr/bin/env tsx
import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";
import { loadProjectEnv } from "../../../../platform/config/envLoader.js";
import { parseCliFlag, runStdioMcpServer } from "../../../../platform/mcp/stdioLifecycle.js";
import { createMediaMcpServer } from "./server.js";

async function main() {
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  const argv = process.argv.slice(2);
  const defaultRoot = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
  const repoRoot = path.resolve(
    parseCliFlag(argv, "--repo-root") ?? process.env.AGENTFORGE_REPO_ROOT ?? defaultRoot,
  );
  loadProjectEnv(repoRoot);
  const { server } = createMediaMcpServer({
    repoRoot,
    dataRoot: resolvePlatformDataRoot({
      repoRoot,
      domain: "video",
      cliDataRoot: parseCliFlag(argv, "--data-root"),
    }),
    configPath: parseCliFlag(argv, "--config"),
    legacyPluginsConfigPath: parseCliFlag(argv, "--plugins-config"),
  });
  await runStdioMcpServer({ server });
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
