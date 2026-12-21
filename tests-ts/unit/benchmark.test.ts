import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BENCHMARK_SCENARIOS } from "../../domains/media/src/video-code/eval/fixtures.js";
import { runBenchmarkSuite } from "../../domains/media/src/video-code/eval/runner.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-bench-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("V13 6-Scenario Benchmark Suite", () => {
  it("covers all 6 target video categories and evaluates all 4 execution modes in dry-run", async () => {
    const categories = new Set(BENCHMARK_SCENARIOS.map((s) => s.category));
    expect(categories).toEqual(
      new Set([
        "product_promo",
        "ui_demo",
        "tech_explainer",
        "data_viz",
        "motion_poster",
        "marketing_batch",
      ]),
    );

    const root = makeTempRoot();
    const report = await runBenchmarkSuite({
      repoRoot: process.cwd(),
      dataRoot: root,
      modes: [
        "single_session",
        "same_tool_split",
        "heterogeneous_multi_agent",
        "builtin_api_local",
      ],
      realRender: false,
    });

    expect(report.totals.scenarios).toBe(24);
    expect(report.totals.failed).toBe(0);
    expect(report.totals.passRate).toBe(1);
    expect(fs.existsSync(report.summaryJsonPath)).toBe(true);
    expect(fs.existsSync(report.summaryMarkdownPath)).toBe(true);
    const md = fs.readFileSync(report.summaryMarkdownPath, "utf8");
    expect(md).toContain("single_session");
    expect(md).toContain("same_tool_split");
    expect(md).toContain("heterogeneous_multi_agent");
    expect(md).toContain("builtin_api_local");
  });
});
