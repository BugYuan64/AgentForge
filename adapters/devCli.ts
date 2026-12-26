import "../platform/drivers/index.js";
import "../domains/video/src/drivers/index.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  scaffoldResourceEntry,
  validateResourceLibrary,
} from "../domains/video/src/shared/resourceValidator.js";
import {
  type EvalExecutionMode,
  runBenchmarkSuite,
} from "../domains/video/src/video-code/eval/runner.js";
import { resolvePlatformDataRoot } from "../platform/config/dataRoot.js";
import { runEnvDoctor } from "../platform/config/envCheck.js";
import { loadProjectEnv } from "../platform/config/envLoader.js";
import { hasCliFlag, parseCliFlag } from "../platform/mcp/stdioLifecycle.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printHelp(): void {
  printJson({
    usage:
      "npx tsx adapters/devCli.ts <doctor|resource-validate|resource-scaffold|benchmark> [options]",
    commands: {
      doctor: "Check Node, FFmpeg, ffprobe, Chromium, SQLite, and local worker CLIs",
      "resource-validate":
        "Run the 6-gate resource & preset validator across built-in and external packs",
      "resource-scaffold": "Generate a compliant Tier 1/2 resource directory & metadata template",
      benchmark:
        "Run multi-scenario evaluation benchmark (--modes, --scenarios, --dry-run, --scale)",
    },
    domainClis: {
      unified:
        "npm run vc -- <image|video|modeling|game|control> <tool> [--help | --json | --file]",
      direct: [
        "npm run vc:image --",
        "npm run vc:video --",
        "npm run vc:modeling --",
        "npm run vc:game --",
        "npm run vc:control --",
      ],
    },
  });
}

async function main(): Promise<number> {
  loadProjectEnv(REPO_ROOT);
  const argv = process.argv.slice(2);
  const command = argv[0] ?? "help";
  const rest = argv.slice(1);

  switch (command) {
    case "help":
    case "--help":
    case "-h":
      printHelp();
      return 0;

    case "doctor": {
      const report = runEnvDoctor();
      printJson(report);
      return report.ok ? 0 : 1;
    }

    case "resource-validate": {
      const targetRoot = parseCliFlag(rest, "--repo-root") ?? REPO_ROOT;
      const result = validateResourceLibrary(targetRoot, {
        packId: parseCliFlag(rest, "--pack-id"),
        strict: !hasCliFlag(rest, "--no-strict"),
      });
      printJson(result);
      return result.ok ? 0 : 1;
    }

    case "resource-scaffold": {
      const rawTier = parseCliFlag(rest, "--tier") ?? "library";
      const tier: "library" | "preset" =
        rawTier === "preset" || rawTier === "atomic" ? "preset" : "library";
      const category = parseCliFlag(rest, "--category");
      const id = parseCliFlag(rest, "--id");
      const title = parseCliFlag(rest, "--title") ?? id ?? "Untitled Resource";
      if (!category || !id) {
        throw new Error(
          "resource-scaffold requires --category <domain|category> --id <kebab-id> [--tier library|preset] [--title <title>]",
        );
      }
      const created = scaffoldResourceEntry(parseCliFlag(rest, "--repo-root") ?? REPO_ROOT, {
        tier,
        category,
        id,
        title,
        license: parseCliFlag(rest, "--license"),
        creator: parseCliFlag(rest, "--creator"),
        dryRun: hasCliFlag(rest, "--dry-run"),
      });
      printJson(created);
      return 0;
    }

    case "benchmark": {
      const modesRaw = parseCliFlag(rest, "--modes");
      const scenariosRaw = parseCliFlag(rest, "--scenarios");
      const scaleRaw = parseCliFlag(rest, "--scale");
      const scale = scaleRaw !== undefined ? Number(scaleRaw) : undefined;
      if (scale !== undefined && !Number.isFinite(scale)) {
        throw new Error(`Invalid numeric --scale value: ${scaleRaw}`);
      }
      const dataRoot = resolvePlatformDataRoot({
        repoRoot: REPO_ROOT,
        domain: "video",
        cliDataRoot: parseCliFlag(rest, "--data-root"),
      });
      const summary = await runBenchmarkSuite({
        repoRoot: REPO_ROOT,
        dataRoot: path.join(dataRoot, "benchmark"),
        modes: modesRaw
          ? (modesRaw.split(",").map((s) => s.trim()) as EvalExecutionMode[])
          : undefined,
        scenarioIds: scenariosRaw ? scenariosRaw.split(",").map((s) => s.trim()) : undefined,
        realRender: !hasCliFlag(rest, "--dry-run"),
        renderScale: scale,
      });
      printJson(summary);
      return summary.totals.failed === 0 ? 0 : 1;
    }

    default:
      throw new Error(
        `Unknown devCli command '${command}'. Use doctor, resource-validate, resource-scaffold, or benchmark.`,
      );
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    process.exit(1);
  });
