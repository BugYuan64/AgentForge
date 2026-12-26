import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveExplicitPlatformDataRoot } from "../../platform/config/dataRoot.js";
import { loadProjectEnv } from "../../platform/config/envLoader.js";
import { parseCliFlag, runStdioMcpServer } from "../../platform/mcp/stdioLifecycle.js";
import { createGatewayMcpServer } from "./server.js";

async function main() {
  const argv = process.argv.slice(2);
  const repoRoot = path.resolve(
    parseCliFlag(argv, "--repo-root") ??
      process.env.AGENTFORGE_REPO_ROOT ??
      fileURLToPath(new URL("../..", import.meta.url)),
  );
  loadProjectEnv(repoRoot);
  const dataRoot = resolveExplicitPlatformDataRoot({
    domain: "gateway",
    cliDataRoot: parseCliFlag(argv, "--data-root"),
  });
  const idleMsRaw = parseCliFlag(argv, "--idle-ttl-ms") ?? process.env.AGENTFORGE_GATEWAY_IDLE_MS;
  const idleTtlMs = idleMsRaw ? Number(idleMsRaw) : undefined;

  const { server } = createGatewayMcpServer({
    repoRoot,
    dataRoot,
    idleTtlMs: Number.isFinite(idleTtlMs) ? idleTtlMs : undefined,
  });

  await runStdioMcpServer({ server });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
