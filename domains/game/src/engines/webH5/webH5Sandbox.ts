import path from "node:path";
import { transformSync } from "esbuild";
import type { GameSourceIssue, GameSourceValidationResult } from "../../shared/gdscriptSandbox.js";

export const WEB_H5_PUBLISH_TARGETS = [
  "web_offline",
  "douyin_mobile",
  "douyin_pc",
  "minitool_mobile",
  "toy_web",
] as const;
export type WebH5PublishTarget = (typeof WEB_H5_PUBLISH_TARGETS)[number];

export interface WebH5CompatAuditOptions {
  publishTargets?: readonly WebH5PublishTarget[];
  assetPaths?: readonly string[];
}

export interface WebH5SourceFile {
  relativePath: string;
  content: string;
  encoding?: "utf8" | "base64";
}

export interface WebH5SourceValidationOptions {
  allowExternalUrls?: boolean;
  forbiddenLiteralCopy?: readonly string[];
  maxSourceBytes?: number;
  bundleBudgetKb?: number;
  publishTargets?: readonly WebH5PublishTarget[];
}

// Namespace identifiers are data, even when they use the same scheme as a fetchable URL.
function isNamespaceUrl(url: string): boolean {
  return /^(?:https?:)?\/\/(?:www\.w3\.org\/(?:1999\/(?:xhtml|xlink)|2000\/svg|1998\/Math\/MathML|2000\/xmlns\/?|XML\/1998\/namespace|2001\/XMLSchema(?:-instance)?)|(?:www\.)?khronos\.org\/(?:collada(?:\/[^\s]*)?|registry\/collada\/[^\s]*))$/i.test(
    url,
  );
}

export function auditWebH5OfflineBundle(htmlOrJs: string): {
  offlineClean: boolean;
  externalUrls: string[];
} {
  const rawUrls =
    htmlOrJs.match(
      /https?:\/\/[^\s<>"'\\)]+|(?:["'(=]\s*)\/\/(?:[\w-]+\.)+[\w-]+[^\s<>"'\\)]*/gi,
    ) ?? [];
  const externalUrls = [
    ...new Set(
      rawUrls.map((url) => url.replace(/^[^/h]+/i, "")).filter((url) => !isNamespaceUrl(url)),
    ),
  ];
  return { offlineClean: externalUrls.length === 0, externalUrls };
}

const scriptLoaders = {
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".ts": "ts",
  ".mts": "ts",
} as const;
const inspectedExtensions = new Set([
  ...Object.keys(scriptLoaders),
  ".html",
  ".htm",
  ".css",
  ".svg",
  ".gltf",
]);

export function isWebH5SourcePath(relativePath: string): boolean {
  return inspectedExtensions.has(path.extname(relativePath).toLowerCase());
}

const scriptStringsOrComments =
  /("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`)|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\//g;

function maskScriptToken(token: string): string {
  return token.replace(/[^\r\n\u2028\u2029]/g, " ");
}

function findClosingDelimiter(
  source: string,
  opening: number,
  open: string,
  close: string,
): number {
  let depth = 1;
  for (let index = opening + 1; index < source.length; index++) {
    if (source[index] === open) depth++;
    if (source[index] === close && --depth === 0) return index;
  }
  return -1;
}

function findRandomInRenderBody(code: string): number | undefined {
  const functions = /\bfunction\s+(?:render|draw|frame|paint|renderFrame|drawFrame)\s*\(/g;
  for (const declaration of code.matchAll(functions)) {
    const parametersEnd = findClosingDelimiter(
      code,
      declaration.index + declaration[0].length - 1,
      "(",
      ")",
    );
    if (parametersEnd === -1) continue;
    const bodyStart = /^\s*(?::[^{};]+)?\s*\{/.exec(code.slice(parametersEnd + 1));
    if (!bodyStart) continue;
    const bodyOpening = parametersEnd + bodyStart[0].length;
    const bodyEnd = findClosingDelimiter(code, bodyOpening, "{", "}");
    if (bodyEnd === -1) continue;
    const random = /\bMath\.random\s*\(/.exec(code.slice(bodyOpening + 1, bodyEnd));
    if (random) return bodyOpening + 1 + random.index;
  }
  return undefined;
}

export function auditWebH5PlatformCompat(
  files: readonly WebH5SourceFile[],
  options: WebH5CompatAuditOptions = {},
): GameSourceValidationResult {
  const { publishTargets, assetPaths = [] } = options;
  if (!publishTargets?.length) return { ok: true, issues: [], blockingIssues: [], warnings: [] };

  const hasDouyinMobile = publishTargets.includes("douyin_mobile");
  const hasDouyinPc = publishTargets.includes("douyin_pc");
  const hasMiniTool = publishTargets.includes("minitool_mobile");
  const hasMinigameTarget = hasDouyinMobile || hasDouyinPc || hasMiniTool;
  const hasMobileTarget = hasDouyinMobile || hasMiniTool;
  const issues: GameSourceIssue[] = [];

  for (const file of files) {
    const { relativePath } = file;
    if (!Object.hasOwn(scriptLoaders, path.extname(relativePath).toLowerCase())) continue;
    const content =
      file.encoding === "base64"
        ? Buffer.from(file.content, "base64").toString("utf8")
        : file.content;
    const source = content.replace(
      scriptStringsOrComments,
      (token, literal: string | undefined) => literal ?? maskScriptToken(token),
    );
    // Mask string contents for code-only patterns and brace counting.
    const codeOnly = source.replace(scriptStringsOrComments, maskScriptToken);
    const findCodeMatch = (pattern: RegExp) => {
      for (const match of source.matchAll(pattern)) {
        if (codeOnly[match.index] === match[0][0]) return match.index;
      }
    };
    const report = (
      code: string,
      message: string,
      index: number | undefined,
      severity: GameSourceIssue["severity"] = "warning",
    ) => {
      if (index === undefined) return;
      const line = source.slice(0, index).split(/\r\n|[\r\n\u2028\u2029]/).length;
      issues.push({ code, severity, relativePath, message, line });
    };

    if (hasMinigameTarget) {
      report(
        "WEB_H5_UNSUPPORTED_CLIP",
        "Canvas 2D clip() is incompatible with some minigame containers. Use container-compatible drawing instead.",
        /\b(?:ctx|context|canvasCtx|renderCtx|drawCtx)\w*\.\s*clip\s*\(/i.exec(codeOnly)?.index,
        hasMobileTarget ? "error" : "warning",
      );
      report(
        "WEB_H5_AUDIO_PRELOAD_OUTSIDE_CONTRACT",
        "Audio().preload is outside the minigame SDK contract.",
        /\.preload\s*=/.exec(codeOnly)?.index,
      );
    }

    const posixPath = relativePath.replaceAll("\\", "/");
    if (hasMobileTarget && !/(?:^|\/)targets\/pc\//i.test(posixPath)) {
      report(
        "WEB_H5_MOBILE_KEYBOARD_LISTENER",
        "Mobile containers can warn about h5.keyboard. Isolate keyboard handlers to PC targets.",
        findCodeMatch(/addEventListener\s*\(\s*["'](?:keydown|keyup)["']/g),
      );
    }
    if (!/\.repeat\b/.test(codeOnly)) {
      report(
        "WEB_H5_MISSING_REPEAT_GUARD",
        "Ignore event.repeat in keydown handlers to avoid repeated actions for a held key.",
        findCodeMatch(/addEventListener\s*\(\s*["']keydown["']/g),
      );
    }
    if (hasDouyinPc && !/(?:\.\s*[xy]\s*\?\?|Number\.isFinite\s*\()/.test(codeOnly)) {
      report(
        "WEB_H5_PC_RAW_CLIENT_XY",
        "PC-BC-15 pointer coordinates can be missing or invalid. Use e.x ?? e.clientX ?? 0 and Number.isFinite, with the same fallback for y.",
        /\.\s*client[XY]\b/.exec(codeOnly)?.index,
      );
    }

    if (hasMinigameTarget) {
      const audioCreations = [
        ...codeOnly.matchAll(/\b(?:new\s+Audio\s*\(|createInnerAudioContext\s*\()/g),
      ];
      report(
        "WEB_H5_AUDIO_EAGER_PREWARM_HIGH",
        "Mobile audio handle pools are capped at 10. Allocate handles lazily and add an SFX cooldown.",
        audioCreations[8]?.index,
      );
      if (!/\bunsubscribe\s*\(/.test(codeOnly)) {
        for (const listener of codeOnly.matchAll(
          /\bdy\s*\.\s*on(WindowResize|SafeAreaChange|HostSafeAreaChange)\s*\(/g,
        )) {
          const name = listener[1];
          if (new RegExp(String.raw`\boff${name}\s*\(`).test(codeOnly)) continue;
          report(
            "WEB_H5_UNCLEANED_PLATFORM_LISTENER",
            `Pair dy.on${name} with off${name} or call its unsubscribe function during teardown.`,
            listener.index,
          );
        }
      }
      report(
        "WEB_H5_NON_DETERMINISTIC_RENDER_RANDOM",
        "Math.random() in a render loop can make frames nondeterministic. Use seeded randomness or deterministic trauma-based camera shake.",
        findRandomInRenderBody(codeOnly),
      );
    }

    if (
      (hasDouyinPc || hasDouyinMobile) &&
      /(?:^|\/)(?:feed|entry|main|index)\.(?:[mc]?js|m?ts)$/i.test(posixPath)
    ) {
      report(
        "WEB_H5_STATIC_DETAIL_IMPORT",
        "Douyin pack/pack-pc subpackage splitting requires dynamic import() for detail modules.",
        findCodeMatch(/\bimport\b[^;"'().]{0,160}?\bfrom\s*["'][^"']*detail[^"']*["']/g),
      );
    }
  }

  if (hasMobileTarget) {
    for (const relativePath of assetPaths) {
      if (!/\.(?:ogg|webp|woff2)$/i.test(relativePath)) continue;
      issues.push({
        code: "WEB_H5_CONTAINER_ASSET_COMPAT",
        severity: "warning",
        relativePath,
        message:
          "Verify codec and font support in the target container. Consider .mp3/.wav, .png/.jpg, or a subset .ttf/system font fallback.",
      });
    }
  }

  const blockingIssues = issues.filter(({ severity }) => severity === "error");
  return {
    ok: blockingIssues.length === 0,
    issues,
    blockingIssues,
    warnings: issues.filter(({ severity }) => severity === "warning"),
  };
}

export function validateWebH5PatchFiles(
  writeFiles: readonly WebH5SourceFile[],
  options: WebH5SourceValidationOptions = {},
): GameSourceValidationResult {
  const issues: GameSourceIssue[] = [];
  let sourceBytes = 0;
  const maxSourceBytes = options.maxSourceBytes ?? 256 * 1024;
  for (const file of writeFiles) {
    if (!isWebH5SourcePath(file.relativePath)) continue;
    const extension = path.extname(file.relativePath).toLowerCase();
    const content =
      file.encoding === "base64"
        ? Buffer.from(file.content, "base64").toString("utf8")
        : file.content;
    const bytes = Buffer.byteLength(content);
    sourceBytes += bytes;
    const issue = (code: string, message: string, line?: number) => {
      issues.push({ code, severity: "error", relativePath: file.relativePath, message, line });
    };
    if (bytes > maxSourceBytes) {
      issue("WEB_H5_SOURCE_TOO_LARGE", `Source exceeds the ${maxSourceBytes}-byte limit.`);
      continue;
    }
    const loader = scriptLoaders[extension as keyof typeof scriptLoaders];
    if (loader) {
      try {
        transformSync(content, { loader, sourcefile: file.relativePath, logLevel: "silent" });
      } catch (error) {
        issue("WEB_H5_INVALID_SYNTAX", error instanceof Error ? error.message : String(error));
      }
    }
    const dangerous =
      /\beval\s*\(|\bnew\s+Function\s*\(|\bdocument\s*(?:\.\s*write|\[\s*["']write["']\s*\])\s*\(/i.exec(
        content,
      );
    if (dangerous) {
      issue(
        "WEB_H5_UNSAFE_SOURCE",
        "Blocked dynamic code execution or document.write.",
        content.slice(0, dangerous.index).split("\n").length,
      );
    }
    if (!options.allowExternalUrls) {
      const audit = auditWebH5OfflineBundle(content);
      if (!audit.offlineClean)
        issue("WEB_H5_EXTERNAL_URL", `External URLs: ${audit.externalUrls.join(", ")}`);
    }
    const copy = options.forbiddenLiteralCopy?.find(
      (literal) => literal && content.includes(literal),
    );
    if (copy)
      issue("WEB_H5_FORBIDDEN_COPY", `Found forbidden literal copy ${JSON.stringify(copy)}.`);
  }
  if (options.bundleBudgetKb !== undefined && sourceBytes > options.bundleBudgetKb * 1024) {
    issues.push({
      code: "WEB_H5_SOURCE_BUDGET",
      severity: "warning",
      relativePath: "",
      message:
        "Source exceeds the bundle budget before bundling. Export measures the emitted bytes.",
    });
  }
  if (options.publishTargets?.length) {
    issues.push(
      ...auditWebH5PlatformCompat(writeFiles, { publishTargets: options.publishTargets }).issues,
    );
  }
  const blockingIssues = issues.filter(({ severity }) => severity === "error");
  return {
    ok: blockingIssues.length === 0,
    issues,
    blockingIssues,
    warnings: issues.filter(({ severity }) => severity === "warning"),
  };
}
