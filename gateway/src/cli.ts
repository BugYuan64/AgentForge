import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveExplicitPlatformDataRoot } from "../../platform/config/dataRoot.js";
import { loadProjectEnv } from "../../platform/config/envLoader.js";
import { hasCliFlag, parseCliFlag, runStdioMcpServer } from "../../platform/mcp/stdioLifecycle.js";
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
  const callTimeoutFlag = "--call-timeout-ms";
  const callTimeoutArg = parseCliFlag(argv, callTimeoutFlag);
  if (callTimeoutArg === undefined && hasCliFlag(argv, callTimeoutFlag, "--call-timeout-ms=")) {
    throw new Error("--call-timeout-ms requires a positive integer.");
  }
  const callTimeoutRaw = callTimeoutArg ?? process.env.AGENTFORGE_GATEWAY_CALL_TIMEOUT_MS;
  const callTimeoutMs = callTimeoutRaw === undefined ? undefined : Number(callTimeoutRaw);
  if (callTimeoutMs !== undefined && (!Number.isInteger(callTimeoutMs) || callTimeoutMs <= 0)) {
    throw new Error(
      "--call-timeout-ms or AGENTFORGE_GATEWAY_CALL_TIMEOUT_MS must be a positive integer.",
    );
  }

  const { server } = createGatewayMcpServer({
    repoRoot,
    dataRoot,
    idleTtlMs: Number.isFinite(idleTtlMs) ? idleTtlMs : undefined,
    callTimeoutMs,
  });

  await runStdioMcpServer({ server });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
