import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlatformDataRoot } from "../platform/config/dataRoot.js";
import { loadProjectEnv } from "../platform/config/envLoader.js";
import { parseCliFlag, runStdioMcpServer } from "../platform/mcp/stdioLifecycle.js";
import { createControlMcpServer } from "./controlMcp.js";

async function main() {
  const argv = process.argv.slice(2);
  const defaultRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
  const repoRoot = path.resolve(
    parseCliFlag(argv, "--repo-root") ?? process.env.AGENTFORGE_REPO_ROOT ?? defaultRoot,
  );
  loadProjectEnv(repoRoot);
  const dataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain: "control",
    cliDataRoot: parseCliFlag(argv, "--data-root"),
  });
  const { server } = createControlMcpServer({
    repoRoot,
    dataRoot,
    pluginsConfigPath: parseCliFlag(argv, "--plugins-config") ?? parseCliFlag(argv, "--config"),
  });
  await runStdioMcpServer({ server });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
