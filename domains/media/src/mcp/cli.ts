import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadProjectEnv } from "../../../../platform/config/envLoader.js";
import { createMediaMcpServer } from "./server.js";

function parseFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx === -1 ? undefined : argv[idx + 1];
}

async function main() {
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  const argv = process.argv.slice(2);
  const defaultRoot = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
  const repoRoot = path.resolve(
    parseFlag(argv, "--repo-root") ?? process.env.AGENTFORGE_REPO_ROOT ?? defaultRoot,
  );
  loadProjectEnv(repoRoot);
  const { server } = createMediaMcpServer({
    repoRoot,
    dataRoot: parseFlag(argv, "--data-root") ?? process.env.AGENTFORGE_MEDIA_DATA_ROOT,
    configPath: parseFlag(argv, "--config"),
    legacyPluginsConfigPath: parseFlag(argv, "--plugins-config"),
  });
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void server.close().catch(() => {});
  };
  await server.connect(transport);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
