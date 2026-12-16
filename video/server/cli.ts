import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadProjectEnv } from "../core/envLoader.js";
import { defaultDataRoot } from "../core/paths.js";
import { createControlPlaneServer } from "./app.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "4173" },
      host: { type: "string", default: "127.0.0.1" },
      "data-root": { type: "string" },
    },
  });
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65_535) {
    throw new Error("--port must be an integer from 0 to 65535");
  }
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  loadProjectEnv(repoRoot);
  const dataRoot = path.resolve(values["data-root"] ?? defaultDataRoot(repoRoot));
  const controlPlane = createControlPlaneServer({ repoRoot, dataRoot, port, host: values.host });
  function shutdown(): void {
    void controlPlane.close().catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    console.log(`VideoCreator Web Studio listening at ${await controlPlane.listen()}`);
  } catch (error) {
    await controlPlane.close();
    throw error;
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
