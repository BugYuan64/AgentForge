import fs from "node:fs";
import path from "node:path";
import { bundle } from "@remotion/bundler";
import { isPathInsideDir } from "../../../../../platform/core/projectRoots.js";
import { computeDirectoryHash, sha256File, sha256Json } from "../../shared/hash.js";
import { resolveContainedPath } from "../../shared/paths.js";
import type { CustomShotSource } from "./types.js";

function moduleSpecifier(entry: string, filename: string): string {
  const relative = path.relative(path.dirname(entry), filename).replaceAll("\\", "/");
  const specifier =
    path.isAbsolute(relative) || relative.startsWith("../") ? relative : `./${relative}`;
  return JSON.stringify(specifier.replace(/\.tsx?$/, ".js"));
}

function customEntry(entry: string, remotionDir: string, sources: CustomShotSource[]): string {
  const imports = sources.map(
    ({ filename }, index) => `import * as Shot${index} from ${moduleSpecifier(entry, filename)};`,
  );
  const renderers = sources.map(
    ({ id }, index) => `  ${JSON.stringify(id)}: Shot${index}.CustomShot ?? Shot${index}.default,`,
  );
  return [
    'import React from "react";',
    'import { Composition, registerRoot } from "remotion";',
    `import { RemotionRoot } from ${moduleSpecifier(entry, path.join(remotionDir, "Root.tsx"))};`,
    ...imports,
    "const customShotRenderers = {",
    ...renderers,
    "};",
    // Wrap each registered composition without putting React components in serialized input props.
    "function injectRenderers(children) {",
    "  return React.Children.map(children, (child) => {",
    "    if (!React.isValidElement(child)) return child;",
    "    if (child.type === Composition) {",
    "      const Component = child.props.component;",
    "      return React.cloneElement(child, {",
    "        component: (props) => <Component {...props} customShotRenderers={customShotRenderers} />,",
    "      });",
    "    }",
    "    return child.props.children ? React.cloneElement(child, {}, injectRenderers(child.props.children)) : child;",
    "  });",
    "}",
    "function CustomRoot() {",
    "  return <>{injectRenderers(RemotionRoot({}))}</>;",
    "}",
    "registerRoot(CustomRoot);",
    "",
  ].join("\n");
}

export function pruneBundleCache(bundlesDir: string, keepName: string, maxKeep = 12): number {
  let removed = 0;
  if (maxKeep < 1 || !fs.statSync(bundlesDir, { throwIfNoEntry: false })?.isDirectory()) {
    return 0;
  }
  const entries = fs
    .readdirSync(bundlesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== keepName &&
        !entry.name.startsWith("build-") &&
        !entry.name.startsWith("."),
    )
    .map((entry) => {
      const fullPath = path.join(bundlesDir, entry.name);
      const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
      return { name: entry.name, fullPath, mtimeMs: stat?.mtimeMs ?? 0 };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const surplus = entries.slice(Math.max(0, maxKeep - 1));
  for (const item of surplus) {
    try {
      fs.rmSync(item.fullPath, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Ignore busy/locked bundles on Windows.
    }
  }
  return removed;
}

export class RemotionBundleCache {
  private readonly bundles = new Map<string, Promise<string>>();

  constructor(private readonly getDataRoot: () => string) {}

  clear(): number {
    const clearedMemoryEntries = this.bundles.size;
    this.bundles.clear();
    return clearedMemoryEntries;
  }

  getServeUrl(
    repoRoot: string,
    sources: CustomShotSource[],
    sharedModulesHash?: string,
    projectDir?: string,
  ): Promise<string> {
    const remotionDir = path.join(repoRoot, "domains", "video", "src", "video-code", "remotion");
    const lockfile = path.join(repoRoot, "package-lock.json");
    const hash = sha256Json({
      repoRoot,
      remotion: computeDirectoryHash(remotionDir),
      contracts: computeDirectoryHash(
        path.join(repoRoot, "domains", "video", "src", "shared", "contracts"),
      ),
      lockfile: fs.existsSync(lockfile) ? sha256File(lockfile).sha256 : undefined,
      sources,
      sharedModulesHash: sources.length ? sharedModulesHash : undefined,
      customEntry: sources.length ? customEntry.toString() : undefined,
      version: 3,
    });
    const dataRoot = this.getDataRoot();
    const useProjectCache = Boolean(projectDir && !isPathInsideDir(projectDir, dataRoot));
    const bundlesDir = useProjectCache
      ? resolveContainedPath(projectDir!, ".cache/bundles")
      : resolveContainedPath(dataRoot, ".bundles");
    const cacheKey = `${bundlesDir}::${hash}`;
    const outDir = resolveContainedPath(bundlesDir, hash);
    const complete = () =>
      fs.existsSync(path.join(outDir, "index.html")) &&
      fs.existsSync(path.join(outDir, "bundle.js"));
    const existing = this.bundles.get(cacheKey);
    if (existing) return existing;
    if (complete()) {
      const cached = Promise.resolve(outDir);
      this.bundles.set(cacheKey, cached);
      return cached;
    }

    const build = async () => {
      fs.mkdirSync(bundlesDir, { recursive: true });
      let entry = path.join(remotionDir, "index.ts");
      const createdTempEntry = sources.length > 0;
      if (createdTempEntry) {
        entry = resolveContainedPath(bundlesDir, `entry-${hash}.tsx`);
        fs.writeFileSync(entry, customEntry(entry, remotionDir, sources));
      }
      const stagingDir = fs.mkdtempSync(path.join(bundlesDir, `build-${hash}-`));
      try {
        await bundle({
          entryPoint: entry,
          rootDir: repoRoot,
          outDir: stagingDir,
          // VideoRenderer already caches finished bundles by content hash under <dataRoot>/.bundles/.
          // Disabling Webpack persistent disk cache prevents multi-GB bloat in node_modules/.cache/webpack.
          enableCaching: false,
          webpackOverride: (config) => ({
            ...config,
            cache: false,
            resolve: {
              ...config.resolve,
              alias: {
                ...config.resolve?.alias,
                "videocreator/primitives": path.join(remotionDir, "primitives", "index.tsx"),
              },
              extensionAlias: {
                ...config.resolve?.extensionAlias,
                ".js": [".ts", ".tsx", ".js", ".jsx"],
              },
              modules: [
                ...(config.resolve?.modules ?? ["node_modules"]),
                path.join(repoRoot, "node_modules"),
              ],
            },
          }),
        });
        try {
          fs.renameSync(stagingDir, outDir);
        } catch (error) {
          if (!complete()) throw error;
        }
        pruneBundleCache(bundlesDir, hash, 12);
        return outDir;
      } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        if (createdTempEntry) {
          fs.rmSync(entry, { force: true });
        }
      }
    };
    const pending = build().catch((error: unknown) => {
      this.bundles.delete(cacheKey);
      throw error;
    });
    this.bundles.set(cacheKey, pending);
    return pending;
  }
}
