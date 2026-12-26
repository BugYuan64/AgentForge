import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolvePlatformDataRoot } from "../config/dataRoot.js";
import { ArtifactRegistry } from "../core/artifactRegistry.js";
import { PlatformStore } from "../core/store.js";
import type { PlatformRuntime } from "../orchestration/index.js";
import type { TaskScopeContext } from "./policy.js";
import { parseCliFlag, runStdioMcpServer } from "./stdioLifecycle.js";
import { registerPlatformWorkerTools } from "./workerTools.js";

export function createStandaloneWorkerMcpServer(options: {
  dataRoot: string;
  taskScope: TaskScopeContext;
  serverName?: string;
}) {
  const store = new PlatformStore(options.dataRoot);
  const artifacts = new ArtifactRegistry(store);
  const server = new McpServer({
    name: options.serverName ?? "agentforge-worker",
    version: "0.1.0",
  });
  registerPlatformWorkerTools(
    server,
    { store, artifacts } as Pick<PlatformRuntime, "store" | "artifacts"> as PlatformRuntime,
    options.taskScope,
  );
  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      store.close();
    }
  };
  return { server, store, artifacts };
}

async function main() {
  const argv = process.argv.slice(2);
  const defaultRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const repoRoot = path.resolve(
    parseCliFlag(argv, "--repo-root") ?? process.env.AGENTFORGE_REPO_ROOT ?? defaultRoot,
  );
  const dataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain: "worker",
    cliDataRoot: parseCliFlag(argv, "--data-root"),
  });
  const projectId = parseFlagRequired(argv, "--project");
  const planId = parseFlagRequired(argv, "--plan");
  const taskId = parseFlagRequired(argv, "--task");
  const attemptId = parseFlagRequired(argv, "--attempt");
  const stagingDir = parseFlagRequired(argv, "--staging-dir");
  const capability = parseFlagRequired(argv, "--capability");
  const allowedInputsRaw = parseCliFlag(argv, "--allowed-inputs") ?? "";
  const taskScope: TaskScopeContext = {
    projectId,
    planId,
    taskId,
    attemptId,
    stagingDir: path.resolve(stagingDir),
    capabilities: capability
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
    allowedInputArtifactIds: allowedInputsRaw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  };
  const { server } = createStandaloneWorkerMcpServer({
    dataRoot,
    taskScope,
    serverName: parseCliFlag(argv, "--server-name"),
  });
  await runStdioMcpServer({ server });
}

function parseFlagRequired(argv: readonly string[], flag: string): string {
  const value = parseCliFlag(argv, flag);
  if (!value) {
    throw new Error(
      "workerCli requires --project, --plan, --task, --attempt, --staging-dir, and --capability",
    );
  }
  return value;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isEntrypoint) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
