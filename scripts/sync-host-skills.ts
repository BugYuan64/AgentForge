import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const HOST_SKILLS = ["videocreator-platform", "brain-worker-orchestration"] as const;

function parseFlag(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === flag) return argv[i + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function syncSkill(sourceDir: string, targetDir: string, dryRun: boolean): string[] {
  const copied: string[] = [];
  const walk = (src: string, dst: string) => {
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const srcPath = path.join(src, entry.name);
      const dstPath = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        walk(srcPath, dstPath);
      } else if (entry.isFile()) {
        copied.push(dstPath);
        if (!dryRun) {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(srcPath, dstPath);
        }
      }
    }
  };
  walk(sourceDir, targetDir);
  return copied;
}

function main(): void {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const syncGlobal = argv.includes("--global");
  const customTarget = parseFlag(argv, "--target");

  const targets: string[] = [path.join(REPO_ROOT, ".agents", "skills")];
  if (customTarget) {
    targets.push(path.resolve(customTarget));
  } else if (syncGlobal) {
    const home = os.homedir();
    const agentsGlobal = path.join(home, ".agents", "skills");
    const geminiGlobal = path.join(home, ".gemini", "config", "skills");
    if (fs.existsSync(path.dirname(agentsGlobal))) targets.push(agentsGlobal);
    if (fs.existsSync(path.dirname(geminiGlobal))) targets.push(geminiGlobal);
  }

  const report: Array<{ skill: string; target: string; files: number; dryRun: boolean }> = [];
  for (const skill of HOST_SKILLS) {
    const src = path.join(REPO_ROOT, "host", "skills", skill);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing source host skill directory: ${src}`);
    }
    for (const targetRoot of [...new Set(targets)]) {
      const dst = path.join(targetRoot, skill);
      const files = syncSkill(src, dst, dryRun);
      report.push({ skill, target: dst, files: files.length, dryRun });
    }
  }
  console.log(JSON.stringify({ ok: true, dryRun, synced: report }, null, 2));
}

main();
