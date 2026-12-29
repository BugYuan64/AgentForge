import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests-ts/**/*.test.ts", "tests-ts/**/*.test.tsx"],
    env: {
      AGENTFORGE_IGNORE_LOCAL_OVERRIDES_UNDER: repoRoot,
    },
    testTimeout: 120000,
    hookTimeout: 120000,
  },
});
