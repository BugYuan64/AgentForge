import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlatformDataRoot } from "../platform/config/dataRoot.js";
import { loadProjectEnv } from "../platform/config/envLoader.js";
import { runDomainCli } from "../platform/mcp/domainCliRunner.js";
import { parseCliFlag } from "../platform/mcp/stdioLifecycle.js";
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
  const ctx = createControlMcpServer({
    repoRoot,
    dataRoot,
    pluginsConfigPath: parseCliFlag(argv, "--plugins-config") ?? parseCliFlag(argv, "--config"),
    registerResources: false,
  });

  const code = await runDomainCli({
    domain: "control",
    cliName: "vc-control",
    argv,
    tools: ctx.toolSpecs,
    close: () => ctx.server.close(),
  });
  process.exitCode = code;
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({
      ok: false,
      domain: "control",
      error: error instanceof Error ? error.message : String(error),
    })}\n`,
  );
  process.exitCode = 1;
});
