import fs from "node:fs";
import path from "node:path";
import { resolveRoleTaskSkills } from "../../../../platform/skills/resolver.js";
import { resolveSafeSkillSource } from "../../../../platform/skills/staging.js";
import {
  type DirectorMode,
  type ExternalMcpPlugin,
  type ProjectState,
  type SkillPlugin,
  type WorkerRole,
  WorkerRoleSchema,
} from "../shared/contracts/index.js";
import { shortId } from "../shared/hash.js";
import { PathSecurityError, resolveContainedPath } from "../shared/paths.js";

export interface IsolatedWorkerBundle {
  workerId: string;
  role: WorkerRole;
  directorMode?: DirectorMode;
  workerDir: string;
  outputDir?: string;
  agentsMdPath: string;
  skillPaths: string[];
  mcpConfigPath: string;
  mcpArgs: string[];
  includeVideoCreatorMcp?: boolean;
  companionMcpIds: string[];
  companionMcps: ExternalMcpPlugin[];
  snapshotPath?: string;
  assetsManifestPath?: string;
  referencesManifestPath?: string;
  tsconfigPath?: string;
  stagedAttachmentPaths?: string[];
  sharedModulePaths?: string[];
  previousShotPath?: string;
  compiledSpecPath?: string;
}

interface PersistedCompiledStoryboard {
  compiledAt?: string;
  gate?: { mode?: string; passed?: boolean; overallScore?: number; blockers?: string[] };
  enrichmentAudit?: Record<string, unknown>;
  bible?: Record<string, unknown>;
  executionTokens?: Record<string, unknown>;
  antiDriftNegatives?: string[];
  shots?: Record<
    string,
    {
      visualDriver?: string;
      positivePrompt?: string;
      negativePrompt?: string;
      executionTokens?: Record<string, unknown>;
      handoff?: { outgoingTransition?: string; exitStateNote?: string; screenDirection?: string };
    }
  >;
}

function readCompiledStoryboard(projectDir: string): PersistedCompiledStoryboard | undefined {
  try {
    const file = resolveContainedPath(projectDir, "prompts/compiled-storyboard.json");
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as PersistedCompiledStoryboard;
  } catch {
    // Compiled prompts are optional. A worker can always use the storyboard itself.
    return undefined;
  }
}

function fallbackHandoff(shot: ProjectState["storyboard"]["shots"][number]) {
  const exitStateNote = [shot.place, shot.view, ...(shot.continuityProps ?? [])]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" | ");
  return {
    outgoingTransition: shot.transition,
    ...(exitStateNote ? { exitStateNote } : {}),
  };
}

function segment(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) || value.endsWith(".")) {
    throw new PathSecurityError(`Invalid worker bundle path segment: ${value}`);
  }
  return value;
}

function sanitizeAttachmentName(filename: string, index: number): string {
  const base = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_");
  const clean = base && base !== "." && base !== ".." ? base : `attachment-${index + 1}`;
  return `${String(index + 1).padStart(2, "0")}-${clean}`;
}

function outputFileHint(role: WorkerRole, directorMode?: DirectorMode): string {
  switch (role) {
    case "shot_coder":
      return [
        "- Write your complete, frame-driven TSX component to `output/shot.tsx`.",
        "- Verify TypeScript locally ONLY via `npx tsc --noEmit -p tsconfig.worker.json` inside this worker directory (NEVER scan `AppData`, `VS Code`, or `pnpm store` for `tsc` or `node_modules`).",
        '- In your final reply, return concise JSON: `{"summary":"...","outputFile":"output/shot.tsx"}` (or `{"summary":"...","customShotCode":"..."}` if running in a read-only non-file executor).',
      ].join("\n");
    case "director":
      if (directorMode === "ideation") {
        return [
          '- In `directorMode: "ideation"`, write a `CreativeProposalBundleSchema`-valid bundle to `output/proposals.json`.',
          "- Produce at least 3 and at most 4 distinct creative proposals. Each must differ in both `styleDirection` and the overall `flowStructure`. Cosmetic reskins are prohibited.",
          "- Give each proposal a unique `id`, a `title`, and concrete `differentiators`, `toolingAndAssets`, and `tradeoffs`. Set `domain` and `briefSummary`, nominate a `recommendedProposalId`, and explain the comparison in `comparisonSummary`.",
          "- Require `thematicLens`, `visualWorld`, and `authoringMode` in every proposal. Root one or two options in a relevant cultural tradition, historical setting, or physical object world to give the concepts concrete visual anchors.",
          "- Specify `visualWorld.medium`, `semanticColorPairs` (hex colors or two-stop gradients), `typographyVoice`, and `recurringSymbols`. Choose `preset_accelerated`, `hybrid_ai_plus_code`, or `bespoke_custom_world` for `authoringMode`. Include at least one hybrid or bespoke option with a look independent of existing template skins.",
          "- **Concept-First, Library-Second** (anti-template-gravity). Never force a cultural myth, historical scroll, or bespoke diorama into dark SaaS cards because presets lean that way. For video, carry the original world through `themeOverrides` and `StyleBible`, with pure procedural TSX shared worlds (`code_motion`) or anchor-locked diffusion cinema (`diffusion_cinema`). Borrow transferable craft from the library.",
          "- Include up to 3 high-leverage `openQuestions` for the user, each with `id`, `question`, and `whyItMatters`.",
          '- In your final reply, return concise JSON: `{"summary":"...","outputFile":"output/proposals.json"}` (or `{"summary":"...","proposals":{...}}` in a read-only executor).',
        ].join("\n");
      }
      if (directorMode === "refine") {
        return [
          '- In `directorMode: "refine"`, write the deepened `RefinedSpecOutputSchema`-valid JSON (bible, spec, executionTokens, antiDriftNegatives) to `output/refined-spec.json`.',
          "- Lock any user-supplied aesthetic verbatim; deepen physical micro-surface, lighting architecture, optical look, motion texture, anti-drift negatives, and engine-routed `executionTokens` without bloating diffusion prompts.",
          '- In your final reply, return concise JSON: `{"summary":"...","outputFile":"output/refined-spec.json"}` (or `{"summary":"...","refinedSpec":{...}}` in a read-only executor).',
        ].join("\n");
      }
      if (directorMode === "plan") {
        return [
          '- In `directorMode: "plan"`, write a `PlanDraftSchema`-valid cross-domain or multi-stage DAG draft to `output/plan-draft.json`.',
          "- Include `domains`, `sharedFoundation`, `styleFidelityChecks`, `reviewGates`, ordered `tasks` (with `dependsOn`, `skills`, `highMotionRisk`), and up to 5 `openQuestions` for External Brain review before `plan_manage`.",
          '- In your final reply, return concise JSON: `{"summary":"...","outputFile":"output/plan-draft.json"}` (or `{"summary":"...","planDraft":{...}}` in a read-only executor).',
        ].join("\n");
      }
      return [
        "- Write the complete `StoryboardSchema`-valid JSON to `output/storyboard.json`.",
        '- In your final reply, return concise JSON: `{"summary":"...","outputFile":"output/storyboard.json"}` (or `{"summary":"...","storyboard":{...}}` in a read-only executor).',
      ].join("\n");
    case "template_filler":
      return [
        "- Write the schema-valid props patch JSON to `output/props-patch.json`.",
        '- In your final reply, return concise JSON: `{"summary":"...","outputFile":"output/props-patch.json"}` (or `{"summary":"...","shotPropsPatch":{...}}` in a read-only executor).',
      ].join("\n");
    case "visual_reviewer":
      return [
        '- Write the structured review JSON (`{"verdict":"approve"|"revise","summary":"...","issues":[],"affectedShotIds":[]}`) to `output/review.json`.',
        '- In your final reply, return concise JSON: `{"review":{...}}`.',
      ].join("\n");
  }
}

const MEDIA_SKILL_SEARCH_ROOTS = [
  "host/skills",
  "domains/image/skills/domain",
  "domains/image/skills/styles",
  "domains/modeling/skills/domain",
  "domains/modeling/skills/styles",
  "domains/game/skills/domain",
  "domains/game/skills/styles",
  "domains/video/skills/domain",
  "domains/video/skills/styles",
] as const;

/**
 * Resolves a designated built-in skill strictly contained inside the repository
 * (`host/skills/`, the domain and style skill directories for video, modeling, and game,
 * or a validated built-in registry path). External host skill catalogs are intentionally
 * excluded from platform workers.
 */
export function resolveSkillSourceFile(
  repoRoot: string,
  skillName: string,
  skillCatalog?: SkillPlugin[],
): { source: string; origin: "registry" | "project" } | undefined {
  const safeName = segment(skillName);
  const found = resolveSafeSkillSource({
    repoRoot,
    skillName: safeName,
    skillSearchRoots: MEDIA_SKILL_SEARCH_ROOTS,
    skillCatalog,
  });
  if (!found) return undefined;
  return {
    source: found.source,
    origin: found.origin === "registry" ? "registry" : "project",
  };
}

export function prepareIsolatedWorkerBundle(options: {
  repoRoot: string;
  dataRoot: string;
  runId: string;
  workerId?: string;
  role: WorkerRole;
  directorMode?: DirectorMode;
  projectId: string;
  shotId?: string;
  project?: ProjectState;
  projectDir?: string;
  skills: string[];
  skillCatalog?: SkillPlugin[];
  companionMcps?: ExternalMcpPlugin[];
  attachments?: string[];
  includeVideoCreatorMcp?: boolean;
  taskBrief: string;
}): IsolatedWorkerBundle {
  const { repoRoot, projectId, shotId, project, projectDir } = options;
  const role = WorkerRoleSchema.parse(options.role);
  const directorMode = role === "director" ? (options.directorMode ?? "storyboard") : undefined;
  const dataRoot = path.resolve(options.dataRoot);
  const workerId = segment(options.workerId ?? shortId(role));
  const workerDir = resolveContainedPath(
    dataRoot,
    `runs/${segment(options.runId)}/workers/${workerId}`,
  );
  const requestedSkills = [...new Set(options.skills)].map((skill) => segment(skill));
  const selectedMcps = (options.companionMcps ?? []).filter((mcp) => {
    if (!mcp.enabled || mcp.id === "videocreator") return false;
    segment(mcp.id);
    return mcp.transport === "http" ? Boolean(mcp.url) : Boolean(mcp.command);
  });
  const includeVideoCreatorMcp = options.includeVideoCreatorMcp === true;

  fs.mkdirSync(path.dirname(workerDir), { recursive: true });
  fs.mkdirSync(workerDir);
  const outputDir = path.join(workerDir, "output");
  fs.mkdirSync(outputDir, { recursive: true });

  const agentsMdPath = path.join(workerDir, "AGENTS.md");
  if (role === "director" || role === "visual_reviewer") {
    const charter = resolveContainedPath(repoRoot, `host/roles/${role}.AGENTS.md`);
    fs.copyFileSync(charter, agentsMdPath);
  } else if (role === "shot_coder") {
    fs.writeFileSync(
      agentsMdPath,
      [
        "# Role Charter: Shot Coder (`shot_coder`)",
        "",
        "You are an isolated Shot Coder worker assigned to a SINGLE custom shot (`shots/<shot_id>.tsx`).",
        "- Read `TASK_BRIEF.md`, `context/storyboard.snapshot.json`, `context/compiled-spec.json` if present, `context/assets.manifest.json`, and staged files under `skills/` or `context/shared/`.",
        '- Write your complete, frame-driven TSX component to `output/shot.tsx` (or return `{"summary":"...","customShotCode":"..."}` if read-only).',
        "- Verify TypeScript locally ONLY via `npx tsc --noEmit -p tsconfig.worker.json` inside this worker directory.",
        "- Hard prohibitions: no Node built-ins (`node:fs`, `node:child_process`, `os`, `path`), no network APIs, no parent relative paths (`../`), no CSS `transition`/`@keyframes`, no global memory or unrelated MCPs.",
        "",
      ].join("\n"),
      "utf8",
    );
  } else {
    fs.writeFileSync(
      agentsMdPath,
      [
        "# Role Charter: Template Filler (`template_filler`)",
        "",
        "You are an isolated Template Filler worker populating schema-compliant JSON props for parameterized template shots.",
        "- Read `TASK_BRIEF.md`, `context/storyboard.snapshot.json`, `context/assets.manifest.json`, and staged files under `skills/`.",
        '- Write the props patch JSON to `output/props-patch.json` (or return `{"summary":"...","shotPropsPatch":{...}}` if read-only).',
        "- Hard prohibitions: never write `.ts`/`.tsx`, never touch unrelated shots, never bypass Zod validation, never read global memory or unrelated MCPs.",
        "",
      ].join("\n"),
      "utf8",
    );
  }
  const resolverRole =
    role === "director" || role === "visual_reviewer" ? role : (`worker:${role}` as const);
  const resolvedSkills = resolveRoleTaskSkills({
    repoRoot,
    targetDir: workerDir,
    domain: "video",
    role: resolverRole,
    taskMode: directorMode,
    explicitSkills: requestedSkills,
    skillSearchRoots: MEDIA_SKILL_SEARCH_ROOTS,
    skillCatalog: options.skillCatalog,
    autoDiscoverByMetadata: false,
  });
  const skillPaths = resolvedSkills.stagedSkillPaths;

  let snapshotPath: string | undefined;
  let assetsManifestPath: string | undefined;
  let referencesManifestPath: string | undefined;
  const sharedModulePaths: string[] = [];
  let previousShotPath: string | undefined;
  let compiledSpecPath: string | undefined;

  if (project) {
    const contextDir = path.join(workerDir, "context");
    fs.mkdirSync(contextDir, { recursive: true });
    snapshotPath = path.join(contextDir, "storyboard.snapshot.json");
    const targetShots = shotId
      ? project.storyboard.shots.filter((s) => s.id === shotId)
      : project.storyboard.shots;
    const compiledStoryboard = projectDir ? readCompiledStoryboard(projectDir) : undefined;
    const compactShot = (shot: (typeof project.storyboard.shots)[number]) => ({
      id: shot.id,
      title: shot.title,
      ...(shot.sceneGroup ? { sceneGroup: shot.sceneGroup } : {}),
      ...(shot.place ? { place: shot.place } : {}),
      ...(shot.view ? { view: shot.view } : {}),
      ...(shot.shotScale ? { shotScale: shot.shotScale } : {}),
      transition: shot.transition,
      handoff: compiledStoryboard?.shots?.[shot.id]?.handoff ?? fallbackHandoff(shot),
      ...(shot.continuityProps?.length ? { continuityProps: shot.continuityProps } : {}),
      ...(shot.lightingMood ? { lightingMood: shot.lightingMood } : {}),
      ...(shot.beatIntent ? { beatIntent: shot.beatIntent } : {}),
      ...(shot.visualDriver ? { visualDriver: shot.visualDriver } : {}),
    });
    const targetIndex = shotId ? project.storyboard.shots.findIndex((s) => s.id === shotId) : -1;
    const neighborShots =
      targetIndex >= 0 && project.storyboard.shots.length > 1
        ? {
            ...(targetIndex > 0
              ? { prev: compactShot(project.storyboard.shots[targetIndex - 1]!) }
              : {}),
            ...(targetIndex + 1 < project.storyboard.shots.length
              ? { next: compactShot(project.storyboard.shots[targetIndex + 1]!) }
              : {}),
          }
        : undefined;
    const compiledPromptContext = compiledStoryboard
      ? {
          compiledAt: compiledStoryboard.compiledAt,
          gate: compiledStoryboard.gate,
          ...(compiledStoryboard.enrichmentAudit
            ? { enrichmentAudit: compiledStoryboard.enrichmentAudit }
            : {}),
          bible: compiledStoryboard.bible,
          ...(compiledStoryboard.executionTokens
            ? { executionTokens: compiledStoryboard.executionTokens }
            : {}),
          ...(compiledStoryboard.antiDriftNegatives?.length
            ? { antiDriftNegatives: compiledStoryboard.antiDriftNegatives }
            : {}),
          targetShotPrompt: shotId ? compiledStoryboard.shots?.[shotId] : undefined,
          neighborHandoffs: neighborShots
            ? { prev: neighborShots.prev?.handoff, next: neighborShots.next?.handoff }
            : undefined,
        }
      : undefined;
    fs.writeFileSync(
      snapshotPath,
      `${JSON.stringify(
        {
          projectId: project.id,
          revision: project.revision,
          contentHash: project.contentHash,
          title: project.storyboard.title,
          category: project.storyboard.category,
          theme: project.storyboard.theme,
          ...(project.storyboard.themeOverrides !== undefined
            ? { themeOverrides: project.storyboard.themeOverrides }
            : {}),
          width: project.storyboard.width,
          height: project.storyboard.height,
          fps: project.storyboard.fps,
          ...(project.storyboard.timingMode !== undefined
            ? { timingMode: project.storyboard.timingMode }
            : {}),
          ...(project.storyboard.showProgressBar !== undefined
            ? { showProgressBar: project.storyboard.showProgressBar }
            : {}),
          subtitleStyle: project.storyboard.subtitleStyle,
          ...(project.storyboard.styleBible !== undefined
            ? { styleBible: project.storyboard.styleBible }
            : {}),
          ...(project.storyboard.backgroundAudioAssetId !== undefined
            ? {
                backgroundAudioAssetId: project.storyboard.backgroundAudioAssetId,
                backgroundAudioLoop: project.storyboard.backgroundAudioLoop,
                backgroundAudioVolume: project.storyboard.backgroundAudioVolume,
                backgroundAudioDuckingDb: project.storyboard.backgroundAudioDuckingDb,
              }
            : {}),
          ...(project.storyboard.lyricsAssetId !== undefined
            ? {
                lyricsAssetId: project.storyboard.lyricsAssetId,
                lyricStylePreset: project.storyboard.lyricStylePreset,
              }
            : {}),
          ...(project.storyboard.beatBpm !== undefined
            ? {
                beatBpm: project.storyboard.beatBpm,
                beatPhaseSec: project.storyboard.beatPhaseSec,
                beatFrames: project.storyboard.beatFrames,
                musicSections: project.storyboard.musicSections,
              }
            : {}),
          ...(project.visualBibleLock !== undefined
            ? { visualBibleLock: project.visualBibleLock }
            : {}),
          ...(project.storyboard.musicTracks?.length
            ? { musicTracks: project.storyboard.musicTracks }
            : {}),
          ...(project.storyboard.audioDuckingCues?.length
            ? { audioDuckingCues: project.storyboard.audioDuckingCues }
            : {}),
          ...(project.storyboard.sfxCues?.length ? { sfxCues: project.storyboard.sfxCues } : {}),
          targetShotId: shotId,
          allShotIds: project.storyboard.shots.map((s) => s.id),
          neighborShots,
          compiledPromptContext,
          shots: targetShots,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    assetsManifestPath = path.join(contextDir, "assets.manifest.json");
    fs.writeFileSync(
      assetsManifestPath,
      `${JSON.stringify(
        {
          assets: project.assets.map(
            ({ id, kind, relativePath, width, height, durationSec, bytes }) => ({
              id,
              kind,
              relativePath,
              width,
              height,
              durationSec,
              bytes,
            }),
          ),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    referencesManifestPath = path.join(contextDir, "references.manifest.json");
    fs.writeFileSync(
      referencesManifestPath,
      `${JSON.stringify(
        {
          references: project.references.map((r) => ({
            id: r.id,
            scope: r.scope ?? (r.shotId ? "shot" : "project"),
            shotId: r.shotId,
            role: r.role,
            mediaKind: r.mediaKind,
            relativePath: r.relativePath,
            previewImageRelativePath: r.previewImageRelativePath,
            promotedAssetId: r.promotedAssetId,
            notes: r.notes,
            visualTokens: r.visualTokens,
          })),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  if (projectDir && fs.statSync(projectDir, { throwIfNoEntry: false })?.isDirectory()) {
    const sharedDir = resolveContainedPath(projectDir, "shots/_shared");
    if (fs.statSync(sharedDir, { throwIfNoEntry: false })?.isDirectory()) {
      const stagedContextShared = path.join(workerDir, "context", "shared");
      fs.mkdirSync(stagedContextShared, { recursive: true });
      const stagedOutputShared =
        role === "shot_coder" ? path.join(outputDir, "_shared") : undefined;
      if (stagedOutputShared) fs.mkdirSync(stagedOutputShared, { recursive: true });
      for (const entry of fs.readdirSync(sharedDir, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.(?:ts|tsx|js|jsx)$/i.test(entry.name)) continue;
        const src = path.join(sharedDir, entry.name);
        const contextCopy = path.join(stagedContextShared, entry.name);
        fs.copyFileSync(src, contextCopy);
        sharedModulePaths.push(contextCopy);
        if (stagedOutputShared) {
          fs.copyFileSync(src, path.join(stagedOutputShared, entry.name));
        }
      }
    }

    try {
      const candidateSpec = resolveContainedPath(projectDir, "prompts/compiled-spec.json");
      if (fs.lstatSync(candidateSpec, { throwIfNoEntry: false })?.isFile()) {
        const contextDir = path.join(workerDir, "context");
        fs.mkdirSync(contextDir, { recursive: true });
        compiledSpecPath = path.join(contextDir, "compiled-spec.json");
        fs.copyFileSync(candidateSpec, compiledSpecPath);
      }
    } catch {
      // Optional compiled-spec.json; ignore if absent or uncontained.
    }

    if (shotId) {
      const relShot = project?.customShots?.[shotId]?.relativePath ?? `shots/${shotId}.tsx`;
      try {
        const candidate = resolveContainedPath(projectDir, relShot);
        if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          const contextDir = path.join(workerDir, "context");
          fs.mkdirSync(contextDir, { recursive: true });
          previousShotPath = path.join(contextDir, "previous-shot.tsx");
          fs.copyFileSync(candidate, previousShotPath);
        }
      } catch {
        // Ignore invalid/uncontained shot paths when staging optional context.
      }
    }
  }

  const posixRepoRoot = path.resolve(repoRoot).replaceAll("\\", "/");
  const tsconfigPath = path.join(workerDir, "tsconfig.worker.json");
  fs.writeFileSync(
    tsconfigPath,
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          allowImportingTsExtensions: true,
          jsx: "react-jsx",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          esModuleInterop: true,
          baseUrl: ".",
          typeRoots: [`${posixRepoRoot}/node_modules/@types`],
          paths: {
            "videocreator/primitives": [
              `${posixRepoRoot}/domains/video/src/video-code/remotion/primitives/index.tsx`,
            ],
            "*": [`${posixRepoRoot}/node_modules/*`],
          },
        },
        include: ["output/**/*.ts", "output/**/*.tsx"],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const stagedAttachmentPaths: string[] = [];
  if (options.attachments?.length) {
    const attachDir = path.join(workerDir, "attachments");
    fs.mkdirSync(attachDir, { recursive: true });
    for (const [index, rawPath] of options.attachments.entries()) {
      const resolved = path.resolve(rawPath);
      if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
      const dest = path.join(attachDir, sanitizeAttachmentName(resolved, index));
      fs.copyFileSync(resolved, dest);
      stagedAttachmentPaths.push(dest);
    }
  }

  const skillSection = resolvedSkills.skillSection;

  const contextEntries = [
    ...(snapshotPath
      ? ["- `context/storyboard.snapshot.json` (slim storyboard & target shot)"]
      : []),
    ...(assetsManifestPath
      ? ["- `context/assets.manifest.json` (project asset IDs & metadata)"]
      : []),
    ...(referencesManifestPath
      ? [
          "- `context/references.manifest.json` (project & shot references, roles, and visual tokens)",
        ]
      : []),
    ...(previousShotPath
      ? ["- `context/previous-shot.tsx` (current custom shot code to revise)"]
      : []),
    ...(compiledSpecPath
      ? [
          "- `context/compiled-spec.json` (refined prompt spec, anti-drift guardrails, and engine-routed executionTokens)",
        ]
      : []),
    ...sharedModulePaths.map(
      (p) => `- \`${path.relative(workerDir, p).replaceAll("\\", "/")}\` (read-only shared helper)`,
    ),
    ...stagedAttachmentPaths.map(
      (p) => `- \`${path.relative(workerDir, p).replaceAll("\\", "/")}\` (staged attachment)`,
    ),
  ];
  const contextSection =
    contextEntries.length > 0
      ? ["## Staged Context Snapshot (Read-Only)", ...contextEntries].join("\n")
      : "";

  const mcpSection =
    selectedMcps.length > 0 || includeVideoCreatorMcp
      ? [
          "## Attached MCP Servers (Orchestrator-Selected)",
          ...(includeVideoCreatorMcp
            ? ["- `videocreator` (role-scoped read/inspection tools only)"]
            : []),
          ...selectedMcps.map((m) => `- \`${m.id}\` (${m.name}): ${m.purpose || m.transport}`),
        ].join("\n")
      : "## Attached MCP Servers\n- Zero-MCP mode: no MCP servers are attached. Work strictly from staged context files and write outputs to `output/`.";

  const deliverySection = `## Output Delivery & Verification\n${outputFileHint(role, directorMode)}`;

  const briefDocument = [
    options.taskBrief.trim(),
    contextSection,
    deliverySection,
    skillSection,
    mcpSection,
  ]
    .filter(Boolean)
    .join("\n\n");
  fs.writeFileSync(path.join(workerDir, "TASK_BRIEF.md"), `${briefDocument}\n`, "utf8");

  const mcpConfigPath = path.join(workerDir, "mcp-config.json");
  const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
  const mcpEntry = path.resolve(repoRoot, "domains/video/src/mcp/cli.ts");
  const mcpArgs = [tsxCli, mcpEntry, "--role", role, "--project", projectId];
  if (shotId !== undefined) mcpArgs.push("--shot", shotId);
  mcpArgs.push("--data-root", dataRoot, "--repo-root", path.resolve(repoRoot));
  const mcpServers: Record<string, unknown> = {};
  if (includeVideoCreatorMcp) {
    mcpServers.videocreator = {
      command: process.execPath,
      args: mcpArgs,
      cwd: path.resolve(repoRoot),
    };
  }
  for (const mcp of selectedMcps) {
    if (mcp.transport === "http" && mcp.url) {
      mcpServers[mcp.id] = { type: "http", url: mcp.url };
    } else if (mcp.command) {
      mcpServers[mcp.id] = {
        command: mcp.command,
        args: mcp.args,
        ...(Object.keys(mcp.env).length > 0 ? { env: mcp.env } : {}),
      };
    }
  }
  fs.writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers }, null, 2)}\n`, "utf8");
  return {
    workerId,
    role,
    ...(directorMode === undefined ? {} : { directorMode }),
    workerDir,
    outputDir,
    agentsMdPath,
    skillPaths,
    mcpConfigPath,
    mcpArgs,
    includeVideoCreatorMcp,
    companionMcpIds: selectedMcps.map((m) => m.id),
    companionMcps: selectedMcps,
    snapshotPath,
    assetsManifestPath,
    referencesManifestPath,
    tsconfigPath,
    stagedAttachmentPaths,
    sharedModulePaths,
    previousShotPath,
    ...(compiledSpecPath ? { compiledSpecPath } : {}),
  };
}
