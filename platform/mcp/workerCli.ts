import { Console } from "node:console";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ArtifactRegistry } from "../core/artifactRegistry.js";
import { PlatformStore } from "../core/store.js";
import type { PlatformRuntime } from "../orchestration/index.js";
import type { TaskScopeContext } from "./policy.js";
import { registerPlatformWorkerTools } from "./workerTools.js";

function parseFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}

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
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  const argv = process.argv.slice(2);
  const dataRoot = path.resolve(
    parseFlag(argv, "--data-root") ?? process.env.AGENTFORGE_DATA_ROOT ?? ".local",
  );
  const projectId = parseFlag(argv, "--project");
  const planId = parseFlag(argv, "--plan");
  const taskId = parseFlag(argv, "--task");
  const attemptId = parseFlag(argv, "--attempt");
  const stagingDir = parseFlag(argv, "--staging-dir");
  const capability = parseFlag(argv, "--capability");
  const allowedInputsRaw = parseFlag(argv, "--allowed-inputs") ?? "";
  if (!projectId || !planId || !taskId || !attemptId || !stagingDir || !capability) {
    throw new Error(
      "workerCli requires --project, --plan, --task, --attempt, --staging-dir, and --capability",
    );
  }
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
    serverName: parseFlag(argv, "--server-name"),
  });
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void server.close().catch(() => {});
  };
  await server.connect(transport);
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
