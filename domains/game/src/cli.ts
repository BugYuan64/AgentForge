import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlatformDataRoot } from "../../../platform/config/dataRoot.js";
import { loadProjectEnv } from "../../../platform/config/envLoader.js";
import { runDomainCli } from "../../../platform/mcp/domainCliRunner.js";
import { parseCliFlag } from "../../../platform/mcp/stdioLifecycle.js";
import { createGameHandlers, createGameToolSpecs } from "./mcp/server.js";

async function main() {
  const argv = process.argv.slice(2);
  const defaultRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const repoRoot = path.resolve(
    parseCliFlag(argv, "--repo-root") ?? process.env.AGENTFORGE_REPO_ROOT ?? defaultRoot,
  );
  loadProjectEnv(repoRoot);
  const ctx = createGameHandlers({
    repoRoot,
    dataRoot: resolvePlatformDataRoot({
      repoRoot,
      domain: "game",
      cliDataRoot: parseCliFlag(argv, "--data-root"),
    }),
    configPath: parseCliFlag(argv, "--config") ?? parseCliFlag(argv, "--plugins-config"),
  });
  process.exitCode = await runDomainCli({
    domain: "game",
    cliName: "vc-game",
    argv,
    tools: createGameToolSpecs(ctx),
    close: () => ctx.close(),
  });
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ ok: false, domain: "game", error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exitCode = 1;
});
