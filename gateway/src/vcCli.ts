import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DOMAIN_CLI_ENTRIES: Record<string, string> = {
  image: "domains/image/src/cli.ts",
  video: "domains/video/src/cli.ts",
  modeling: "domains/modeling/src/cli.ts",
  game: "domains/game/src/cli.ts",
  control: "adapters/controlToolCli.ts",
};

const CANONICAL_DOMAINS = ["image", "video", "modeling", "game", "control"] as const;

function main() {
  const argv = process.argv.slice(2);
  const rawDomain = argv[0];

  if (!rawDomain || rawDomain === "help" || rawDomain === "--help" || rawDomain === "-h") {
    process.stdout.write(
      `${JSON.stringify(
        {
          cli: "agentforge-vc",
          usage:
            "npm run vc -- <domain> <tool> [--help | --json '{...}' | --file args.json | --file -] [--project-dir <user-dir>] [--data-root <dir>]",
          domains: CANONICAL_DOMAINS,
          examples: [
            "npm run vc -- video media_env --help",
            'npm run vc -- image image_catalog --json \'{"action":"list_skills"}\'',
            'npm run vc -- control platform_capabilities --json \'{"action":"list_models"}\'',
          ],
        },
        null,
        2,
      )}\n`,
    );
    process.exitCode = 0;
    return;
  }

  const entryRel = Object.hasOwn(DOMAIN_CLI_ENTRIES, rawDomain)
    ? DOMAIN_CLI_ENTRIES[rawDomain]
    : undefined;
  if (!entryRel) {
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        domain: rawDomain,
        code: "INVALID_DOMAIN",
        error: `Unknown domain '${rawDomain}'.`,
        hint: `Use one of: ${CANONICAL_DOMAINS.join(", ")}.`,
      })}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const entryAbs = path.resolve(repoRoot, entryRel);
  const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
  const childArgs = [
    ...(fs.existsSync(tsxCli) ? [tsxCli] : ["--import", "tsx"]),
    entryAbs,
    ...argv.slice(1),
  ];

  const result = spawnSync(process.execPath, childArgs, {
    cwd: process.cwd(),
    stdio: "inherit",
    env: process.env,
    windowsHide: true,
  });

  if (result.error) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: result.error.message })}\n`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}

main();
