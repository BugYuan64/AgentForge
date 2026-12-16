import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests-ts/**/*.test.ts", "tests-ts/**/*.test.tsx"],
    testTimeout: 120000,
    hookTimeout: 120000,
  },
});
