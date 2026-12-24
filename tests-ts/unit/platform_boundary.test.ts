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
  { domain: "modeling", forbidden: /(?:^|\/)(?:domains\/(?:media|game)|video)(?:\/|$)/ },
  { domain: "game", forbidden: /(?:^|\/)(?:domains\/(?:media|modeling)|video)(?:\/|$)/ },
  { domain: "media", forbidden: /(?:^|\/)(?:domains\/(?:modeling|game)|video)(?:\/|$)/ },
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
  const forbidden = /(?:^|\/)(?:domains|host|adapters|video)(?:\/|$)/;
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

it("forbids cross-domain string tool paths in domains/media (e.g. domains/modeling/tools/*)", () => {
  const mediaFiles = sourceFiles(path.join(repoRoot, "domains", "media", "src"));
  const forbidden = /\bdomains[/\\](?:modeling|game)[/\\]tools[/\\]/;
  for (const filename of mediaFiles) {
    const code = withoutComments(fs.readFileSync(filename, "utf8"));
    const match = forbidden.exec(code);
    expect(
      match,
      `${path.relative(repoRoot, filename)} must not hardcode cross-domain tool paths`,
    ).toBeNull();
  }
});

it("keeps legacy monolith MCP directories permanently removed", () => {
  expect(fs.existsSync(path.join(repoRoot, "host", "mcp"))).toBe(false);
  expect(fs.existsSync(path.join(repoRoot, "domains", "media", "src", "video-code", "mcp"))).toBe(
    false,
  );
  expect(
    fs.existsSync(path.join(repoRoot, "domains", "media", "src", "video-code", "orchestration")),
  ).toBe(false);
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

it("keeps adapters decoupled from media pluginRegistry, contracts/plugins, preflight, and workerRuntime", () => {
  const adapterFiles = sourceFiles(path.join(repoRoot, "adapters"));
  expect(adapterFiles.length).toBeGreaterThan(0);
  const forbidden =
    /domains\/media\/src\/(?:shared\/(?:pluginRegistry|contracts\/plugins)|workers\/preflight|video-code\/workerRuntime)(?:\.[jt]s)?$/;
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
