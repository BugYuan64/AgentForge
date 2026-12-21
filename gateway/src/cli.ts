import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadProjectEnv } from "../../platform/config/envLoader.js";
import { createGatewayMcpServer } from "./server.js";

function parseFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}

async function main() {
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  const argv = process.argv.slice(2);
  const repoRoot = path.resolve(
    parseFlag(argv, "--repo-root") ??
      process.env.AGENTFORGE_REPO_ROOT ??
      fileURLToPath(new URL("../..", import.meta.url)),
  );
  loadProjectEnv(repoRoot);
  const dataRoot = parseFlag(argv, "--data-root") ?? process.env.AGENTFORGE_DATA_ROOT;
  const idleMsRaw = parseFlag(argv, "--idle-ttl-ms") ?? process.env.AGENTFORGE_GATEWAY_IDLE_MS;
  const idleTtlMs = idleMsRaw ? Number(idleMsRaw) : undefined;

  const { server } = createGatewayMcpServer({
    repoRoot,
    dataRoot,
    idleTtlMs: Number.isFinite(idleTtlMs) ? idleTtlMs : undefined,
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  const transport = new StdioServerTransport();
  transport.onclose = () => void shutdown();
  await server.connect(transport);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
