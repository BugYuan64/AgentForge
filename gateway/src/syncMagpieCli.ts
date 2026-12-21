import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkMagpieAlignment,
  syncMagpieTargetsToLocalConfigs,
} from "../../platform/config/magpieSync.js";
import { defaultMagpieSyncTargets } from "./server.js";

function parseFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx === -1 ? undefined : argv[idx + 1];
}

function main() {
  const argv = process.argv.slice(2);
  const repoRoot = path.resolve(
    parseFlag(argv, "--repo-root") ??
      process.env.AGENTFORGE_REPO_ROOT ??
      fileURLToPath(new URL("../..", import.meta.url)),
  );
  const targets = defaultMagpieSyncTargets(repoRoot);
  if (argv.includes("--check")) {
    const report = checkMagpieAlignment(targets);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const dryRun = argv.includes("--dry-run");
  const approveRaw = parseFlag(argv, "--approve-enable") ?? "";
  const approveEnableIds = approveRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const reason = parseFlag(argv, "--reason");
  const auditDir = path.join(repoRoot, ".local", "video-platform");
  const synced = syncMagpieTargetsToLocalConfigs(targets, {
    dryRun,
    approveEnableIds,
    reason,
    auditDir,
  });
  const alignment = checkMagpieAlignment(targets);
  process.stdout.write(`${JSON.stringify({ synced, alignment }, null, 2)}\n`);
}

main();
