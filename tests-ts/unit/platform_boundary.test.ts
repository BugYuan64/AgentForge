import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const platformRoot = path.join(repoRoot, "platform");
const forbiddenReferences = [
  /\b(?:video|studio|presets|adapters|domains)[/\\]/,
  /\.\.[/\\](?:video|studio|presets|adapters|domains)(?=["'`\s]|$)/,
  /\bStoryboardSchema\b/,
];
const hardlinkCalls = [/\bfs\s*\.\s*linkSync\b/, /\bfs\s*\.\s*promises\s*\.\s*link\b/];

function sourceFiles(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

function withoutComments(source: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false);
  scanner.setText(source);
  let code = "";
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    const text = scanner.getTokenText();
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      code += text.replace(/[^\r\n]/g, " ");
    } else {
      code += text;
    }
  }
  return code;
}

const platformFiles = sourceFiles(platformRoot);

function findViolations(patterns: RegExp[]): string[] {
  return platformFiles.flatMap((filename) => {
    const relativePath = path.relative(platformRoot, filename);
    const source = withoutComments(fs.readFileSync(filename, "utf8"));
    return patterns.flatMap((pattern) => {
      const match = pattern.exec(source);
      if (!match) return [];
      const lineNumber = source.slice(0, match.index).split(/\r?\n/).length;
      return [`${relativePath}:${lineNumber}: ${match[0]}`];
    });
  });
}

it("keeps the platform independent of domain code and assets", () => {
  expect(platformFiles.length).toBeGreaterThan(10);
  expect(findViolations(forbiddenReferences)).toEqual([]);
});

it("prohibits hardlink APIs throughout the platform", () => {
  expect(findViolations(hardlinkCalls)).toEqual([]);
});

it.each([
  {
    domain: "image",
    forbidden: /(?:^domains\/(?:video|media|modeling|game)(?:\/|$)|^video(?:\/|$))/,
  },
  {
    domain: "modeling",
    forbidden: /(?:^domains\/(?:video|media|image|game)(?:\/|$)|^video(?:\/|$))/,
  },
  {
    domain: "game",
    forbidden: /(?:^domains\/(?:video|media|image|modeling)(?:\/|$)|^video(?:\/|$))/,
  },
  {
    domain: "video",
    forbidden: /(?:^domains\/(?:modeling|game|image|media)(?:\/|$)|^video(?:\/|$))/,
  },
])(
  "keeps $domain imports independent of other domains and legacy video",
  ({ domain, forbidden }) => {
    const files = sourceFiles(path.join(repoRoot, "domains", domain, "src"));
    expect(files.length).toBeGreaterThan(0);
    for (const filename of files) {
      const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
      const violations = importedFiles.filter(({ fileName }) => {
        const specifier = fileName.replaceAll("\\", "/");
        const target = specifier.startsWith(".")
          ? path.relative(repoRoot, path.resolve(path.dirname(filename), specifier))
          : specifier;
        return forbidden.test(target.replaceAll("\\", "/"));
      });
      expect(violations, path.relative(repoRoot, filename)).toEqual([]);
    }
  },
);

it("keeps gateway thin and decoupled from domain, host, and adapter implementations", () => {
  const gatewayFiles = sourceFiles(path.join(repoRoot, "gateway", "src"));
  expect(gatewayFiles.length).toBeGreaterThan(0);
  const forbidden = /(?:^|\/)(?:domains|host|adapters)(?:\/|$)|^video(?:\/|$)/;
  for (const filename of gatewayFiles) {
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
    const violations = importedFiles.filter(({ fileName }) => {
      const specifier = fileName.replaceAll("\\", "/");
      const target = specifier.startsWith(".")
        ? path.relative(repoRoot, path.resolve(path.dirname(filename), specifier))
        : specifier;
      return forbidden.test(target.replaceAll("\\", "/"));
    });
    expect(violations, path.relative(repoRoot, filename)).toEqual([]);
  }
});

it("forbids cross-domain string tool paths across image and video domains", () => {
  const videoFiles = sourceFiles(path.join(repoRoot, "domains", "video", "src"));
  const forbiddenVideo = /\bdomains[/\\](?:modeling|game|image)[/\\]tools[/\\]/;
  for (const filename of videoFiles) {
    const code = withoutComments(fs.readFileSync(filename, "utf8"));
    const match = forbiddenVideo.exec(code);
    expect(
      match,
      `${path.relative(repoRoot, filename)} must not hardcode cross-domain tool paths`,
    ).toBeNull();
  }
  const imageFiles = sourceFiles(path.join(repoRoot, "domains", "image", "src"));
  const forbiddenImage = /\bdomains[/\\](?:modeling|game|video|media)[/\\]tools[/\\]/;
  for (const filename of imageFiles) {
    const code = withoutComments(fs.readFileSync(filename, "utf8"));
    const match = forbiddenImage.exec(code);
    expect(
      match,
      `${path.relative(repoRoot, filename)} must not hardcode cross-domain tool paths`,
    ).toBeNull();
  }
});

it("keeps legacy monolith MCP directories permanently removed", () => {
  expect(fs.existsSync(path.join(repoRoot, "host", "mcp"))).toBe(false);
  expect(fs.existsSync(path.join(repoRoot, "domains", "video", "src", "video-code", "mcp"))).toBe(
    false,
  );
  expect(
    fs.existsSync(path.join(repoRoot, "domains", "video", "src", "video-code", "orchestration")),
  ).toBe(false);
  expect(fs.existsSync(path.join(repoRoot, "domains", "video", "presets", "roles"))).toBe(false);
  // Built-in host skills remain intact.
  expect(
    fs.existsSync(path.join(repoRoot, "host", "skills", "videocreator-platform", "SKILL.md")),
  ).toBe(true);
});

it("keeps magpie sync files permanently removed", () => {
  expect(fs.existsSync(path.join(repoRoot, "platform", "config", "magpieSync.ts"))).toBe(false);
  expect(fs.existsSync(path.join(repoRoot, "gateway", "src", "syncMagpieCli.ts"))).toBe(false);
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  expect(pkg.scripts?.["sync:magpie"]).toBeUndefined();
});

it("keeps adapters decoupled from video pluginRegistry, contracts/plugins, preflight, and workerRuntime", () => {
  const adapterFiles = sourceFiles(path.join(repoRoot, "adapters"));
  expect(adapterFiles.length).toBeGreaterThan(0);
  const forbidden =
    /domains\/(?:video|media)\/src\/(?:shared\/(?:pluginRegistry|contracts\/plugins)|workers\/preflight|video-code\/workerRuntime)(?:\.[jt]s)?$/;
  for (const filename of adapterFiles) {
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
    const violations = importedFiles.filter(({ fileName }) => {
      const specifier = fileName.replaceAll("\\", "/");
      const target = specifier.startsWith(".")
        ? path.relative(repoRoot, path.resolve(path.dirname(filename), specifier))
        : specifier;
      return forbidden.test(target.replaceAll("\\", "/"));
    });
    expect(violations, path.relative(repoRoot, filename)).toEqual([]);
  }
});

it("enforces acyclic layering between platform/executors, platform/roles, and platform/orchestration", () => {
  const checkForbiddenTargets = (dirRel: string, forbidden: RegExp) => {
    const files = sourceFiles(path.join(repoRoot, dirRel));
    expect(files.length).toBeGreaterThan(0);
    for (const filename of files) {
      const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
      const violations = importedFiles.filter(({ fileName }) => {
        const specifier = fileName.replaceAll("\\", "/");
        if (!specifier.startsWith(".")) return false;
        const target = path
          .relative(repoRoot, path.resolve(path.dirname(filename), specifier))
          .replaceAll("\\", "/");
        return forbidden.test(target);
      });
      expect(violations, path.relative(repoRoot, filename)).toEqual([]);
    }
  };
  checkForbiddenTargets(
    "platform/executors",
    /^platform\/(?:roles|orchestration|workers|resources)\//,
  );
  checkForbiddenTargets("platform/roles", /^platform\/(?:orchestration|workers)\//);
  checkForbiddenTargets("platform/skills", /^platform\/(?:roles|orchestration)\//);
});

it("keeps resources/src independent of platform/roles and platform/executors/builtin", () => {
  const resourceFiles = sourceFiles(path.join(repoRoot, "resources", "src"));
  expect(resourceFiles.length).toBeGreaterThan(0);
  const forbidden = /^platform\/(?:roles|executors\/builtin)\//;
  for (const filename of resourceFiles) {
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
    const violations = importedFiles.filter(({ fileName }) => {
      const specifier = fileName.replaceAll("\\", "/");
      if (!specifier.startsWith(".")) return false;
      const target = path
        .relative(repoRoot, path.resolve(path.dirname(filename), specifier))
        .replaceAll("\\", "/");
      return forbidden.test(target);
    });
    expect(violations, path.relative(repoRoot, filename)).toEqual([]);
  }
});

it("prevents L2A domain drivers from reverse-importing L2B provider registries", () => {
  for (const domain of ["image", "video", "modeling", "game"]) {
    const driversDir = path.join(repoRoot, "domains", domain, "src", "drivers");
    if (!fs.existsSync(driversDir)) continue;
    const driverFiles = sourceFiles(driversDir);
    for (const filename of driverFiles) {
      const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
      const violations = importedFiles.filter(({ fileName }) => {
        const specifier = fileName.replaceAll("\\", "/");
        if (!specifier.startsWith(".")) return false;
        const target = path
          .relative(repoRoot, path.resolve(path.dirname(filename), specifier))
          .replaceAll("\\", "/");
        return /(?:^|\/)(?:providerRegistry|.*Providers)(?:\.[jt]s)?$/.test(target);
      });
      expect(violations, path.relative(repoRoot, filename)).toEqual([]);
    }
  }
});

it("restricts domain child_process imports to drivers and approved edge utilities", () => {
  const allowed = new Set([
    "domains/modeling/src/blenderVerify.ts", // Python AST verifier
    "domains/video/src/video-diffusion/videoGenRegistry.ts", // Kling OAuth CLI
    "domains/video/src/workers/discovery.ts", // Local CLI discovery probe
  ]);
  const violations: string[] = [];
  for (const domain of ["image", "video", "modeling", "game"]) {
    const domainSource = `domains/${domain}/src`;
    for (const filename of sourceFiles(path.join(repoRoot, domainSource))) {
      const relativePath = path.relative(repoRoot, filename).replaceAll("\\", "/");
      if (relativePath.startsWith(`${domainSource}/drivers/`) || allowed.has(relativePath))
        continue;
      const source = fs.readFileSync(filename, "utf8");
      const { importedFiles } = ts.preProcessFile(source, true, true);
      for (const { fileName, pos } of importedFiles) {
        if (fileName === "node:child_process" || fileName === "child_process") {
          const lineNumber = source.slice(0, pos).split(/\r?\n/).length;
          violations.push(`${relativePath}:${lineNumber}: ${fileName}`);
        }
      }
    }
  }
  expect(violations).toEqual([]);
});

it("keeps top-level resources/ workspace decoupled from domains, adapters, and gateway, and platform decoupled from resources/", () => {
  const resourceFiles = sourceFiles(path.join(repoRoot, "resources", "src"));
  expect(resourceFiles.length).toBeGreaterThan(0);
  const forbiddenInResources = /(?:^|\/)(?:domains|adapters|gateway|host)(?:\/|$)|^video(?:\/|$)/;
  for (const filename of resourceFiles) {
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
    const violations = importedFiles.filter(({ fileName }) => {
      const specifier = fileName.replaceAll("\\", "/");
      const target = specifier.startsWith(".")
        ? path.relative(repoRoot, path.resolve(path.dirname(filename), specifier))
        : specifier;
      return forbiddenInResources.test(target.replaceAll("\\", "/"));
    });
    expect(violations, path.relative(repoRoot, filename)).toEqual([]);
  }

  const forbiddenInPlatform = /^resources(?:\/|$)/;
  for (const filename of platformFiles) {
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
    const violations = importedFiles.filter(({ fileName }) => {
      const specifier = fileName.replaceAll("\\", "/");
      const target = specifier.startsWith(".")
        ? path.relative(repoRoot, path.resolve(path.dirname(filename), specifier))
        : specifier;
      return forbiddenInPlatform.test(target.replaceAll("\\", "/"));
    });
    expect(violations, path.relative(repoRoot, filename)).toEqual([]);
  }
});

it("forbids domain-specific proposal themes, video pacing/scorecards, and domain worker slot literals inside platform/roles/", () => {
  const roleFiles = sourceFiles(path.join(repoRoot, "platform", "roles"));
  expect(roleFiles.length).toBeGreaterThan(0);
  const forbiddenRoleLeaks = [
    /\bVALID_PROPOSAL_THEMES\b/,
    /obsidian-editorial/,
    /\bmotionDesignBible\b/,
    /\bpacingBlueprint\b/,
    /\baestheticScorecard\b/,
    /\bblender_scene_coder\b/,
    /\bshot_coder\b/,
    /\btemplate_filler\b/,
  ];
  const violations = roleFiles.flatMap((filename) => {
    const relativePath = path.relative(repoRoot, filename).replaceAll("\\", "/");
    const source = withoutComments(fs.readFileSync(filename, "utf8"));
    return forbiddenRoleLeaks.flatMap((pattern) => {
      const match = pattern.exec(source);
      if (!match) return [];
      const lineNumber = source.slice(0, match.index).split(/\r?\n/).length;
      return [`${relativePath}:${lineNumber}: ${match[0]}`];
    });
  });
  expect(violations).toEqual([]);
});
