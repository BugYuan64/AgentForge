import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadProjectEnv } from "../../../../platform/config/envLoader.js";
import { createMediaMcpServer } from "./server.js";

async function main() {
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  const { values } = parseArgs({
    options: {
      "repo-root": { type: "string" },
      "data-root": { type: "string" },
      config: { type: "string" },
      "plugins-config": { type: "string" },
      // Optional worker launch metadata for the role, project ID, and shot ID.
      role: { type: "string" },
      project: { type: "string" },
      shot: { type: "string" },
    },
    strict: false,
  });
  const stringOption = (name: string) => {
    const value = values[name];
    return typeof value === "string" ? value : undefined;
  };
  const defaultRoot = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
  const repoRoot = path.resolve(
    stringOption("repo-root") ?? process.env.AGENTFORGE_REPO_ROOT ?? defaultRoot,
  );
  loadProjectEnv(repoRoot);
  const { server } = createMediaMcpServer({
    repoRoot,
    dataRoot: stringOption("data-root") ?? process.env.AGENTFORGE_MEDIA_DATA_ROOT,
    configPath: stringOption("config"),
    legacyPluginsConfigPath: stringOption("plugins-config"),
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
