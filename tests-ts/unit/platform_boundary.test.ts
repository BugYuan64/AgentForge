import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const platformRoot = fileURLToPath(new URL("../../platform/", import.meta.url));
const forbiddenReferences = [
  /\b(?:video|studio|presets|adapters)[/\\]/,
  /\.\.[/\\](?:video|studio|presets|adapters)(?=["'`\s]|$)/,
  /\bStoryboardSchema\b/,
];
const hardlinkCalls = [/\bfs\s*\.\s*linkSync\b/, /\bfs\s*\.\s*promises\s*\.\s*link\b/];

const sourceFiles = fs
  .readdirSync(platformRoot, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => path.join(entry.parentPath, entry.name))
  .sort();

function findViolations(patterns: RegExp[]): string[] {
  return sourceFiles.flatMap((filename) => {
    const relativePath = path.relative(platformRoot, filename);
    const source = fs.readFileSync(filename, "utf8");
    return patterns.flatMap((pattern) => {
      const match = pattern.exec(source);
      if (!match) return [];
      const lineNumber = source.slice(0, match.index).split(/\r?\n/).length;
      return [`${relativePath}:${lineNumber}: ${match[0]}`];
    });
  });
}

it("keeps the platform independent of domain code and assets", () => {
  expect(sourceFiles.length).toBeGreaterThan(10);
  expect(findViolations(forbiddenReferences)).toEqual([]);
});

it("prohibits hardlink APIs throughout the platform", () => {
  expect(findViolations(hardlinkCalls)).toEqual([]);
});
