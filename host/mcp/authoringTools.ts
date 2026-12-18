import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ProjectIdSchema,
  PromptBlueprintInputSchema,
  ReferenceImageInputSchema,
  ReferenceRoleSchema,
  ReferenceScopeSchema,
  ShotIdSchema,
  TargetModelModeSchema,
} from "../../video/contracts/index.js";
import {
  writeCustomShot,
  writeCustomShotsBatch,
  writeSharedShotModule,
} from "../../video/core/customShotSandbox.js";
import { getAllowedCustomShotImports } from "../../video/core/pluginRegistry.js";
import {
  findPreset,
  libraryImportOptions,
  resolvePresetFile,
} from "../../video/core/presetCatalog.js";
import { compilePromptBlueprint } from "../../video/core/promptCompiler/index.js";
import {
  executeReferenceGenerationNode,
  importReference,
  inspectReference,
  promoteReferenceToAsset,
  renderReferenceSheet,
} from "../../video/core/reference.js";
import { compareShotWithReference } from "../../video/core/visualCompare.js";
import { assertScopeAccess } from "../../video/mcp/policy.js";
import {
  type HostMcpContext,
  jsonText,
  projectShotView,
  propsSchema,
  readContainedImage,
  scaleSchema,
} from "./context.js";

export function registerAuthoringTools(host: HostMcpContext): void {
  const {
    register,
    ctx,
    boundShotId,
    repoRoot,
    workspace,
    renderer,
    getRegistryConfig,
    assertShotMutationAccess,
    projectInput,
    shotInput,
  } = host;

  // Shot Editing & Custom Shot Sandbox
  register(
    "set_shot_props",
    "Merge validated component props into a template shot. Returns a compact receipt by default (pass compact=false for full project state).",
    {
      ...shotInput,
      props: propsSchema,
      expectedRevision: z.number().int().positive().optional(),
      compact: z.boolean().optional(),
    },
    ({ projectId, shotId, props, expectedRevision, compact = true }) => {
      assertScopeAccess(ctx, projectId, shotId);
      const project = workspace.setShotProps(projectId, shotId, props, expectedRevision);
      if (compact) {
        return {
          ok: true,
          projectId: project.id,
          shotId,
          revision: project.revision,
          contentHash: project.contentHash,
        };
      }
      return boundShotId === undefined ? project : projectShotView(project, shotId);
    },
  );
  register(
    "write_custom_shot",
    "Validate, typecheck, and save TSX for one custom shot (imports restricted to enabled pluggable engine libraries and project-local ./_shared/* helpers). Returns a compact receipt by default (pass compact=false for full project state).",
    {
      ...shotInput,
      tsxCode: z.string().min(1),
      compact: z.boolean().optional(),
    },
    async ({ projectId, shotId, tsxCode, compact = true }) => {
      assertShotMutationAccess(projectId, shotId);
      const allowedImports = getAllowedCustomShotImports(getRegistryConfig().config);
      const result = await writeCustomShot(workspace, projectId, shotId, tsxCode, {
        repoRoot,
        allowedImports,
      });
      if (compact) {
        return {
          ok: result.ok,
          projectId,
          shotId,
          relativePath: result.relativePath,
          sha256: result.sha256,
          diagnostics: result.diagnostics,
          revision: result.project?.revision,
          contentHash: result.project?.contentHash,
        };
      }
      return boundShotId === undefined || result.project === undefined
        ? result
        : { ...result, project: projectShotView(result.project, shotId) };
    },
  );
  register(
    "write_custom_shots_batch",
    "Atomically validate, typecheck in one shared in-process TypeScript Program, and save TSX for multiple custom shots at once (eliminates repeated cold tsc spawns). Rolls back completely if any shot fails AST or type validation.",
    {
      ...projectInput,
      shots: z
        .array(
          z.object({
            shotId: ShotIdSchema,
            tsxCode: z.string().min(1),
          }),
        )
        .min(1)
        .max(40),
      expectedRevision: z.number().int().positive().optional(),
      compact: z.boolean().optional(),
    },
    async ({ projectId, shots, expectedRevision, compact = true }) => {
      assertScopeAccess(ctx, projectId);
      for (const entry of shots) {
        assertShotMutationAccess(projectId, entry.shotId);
      }
      const allowedImports = getAllowedCustomShotImports(getRegistryConfig().config);
      const result = await writeCustomShotsBatch(workspace, projectId, shots, {
        repoRoot,
        allowedImports,
        expectedRevision,
      });
      if (compact) {
        return {
          ok: result.ok,
          projectId,
          results: result.results,
          diagnostics: result.diagnostics,
          revision: result.project?.revision,
          contentHash: result.project?.contentHash,
        };
      }
      return result;
    },
  );
  register(
    "write_shared_module",
    "Validate, typecheck, and save a reusable TypeScript/TSX helper under shots/_shared/<moduleName> importable by project custom shots via './_shared/<name>'. Returns a compact receipt by default (pass compact=false for full project state).",
    {
      ...projectInput,
      moduleName: z.string().min(1).max(64),
      tsxCode: z.string().min(1),
      compact: z.boolean().optional(),
    },
    async ({ projectId, moduleName, tsxCode, compact = true }) => {
      assertScopeAccess(ctx, projectId);
      const allowedImports = getAllowedCustomShotImports(getRegistryConfig().config);
      const result = await writeSharedShotModule(workspace, projectId, moduleName, tsxCode, {
        repoRoot,
        allowedImports,
      });
      return compact
        ? {
            ok: result.ok,
            projectId,
            relativePath: result.relativePath,
            sha256: result.sha256,
            diagnostics: result.diagnostics,
            revision: result.project?.revision,
            contentHash: result.project?.contentHash,
          }
        : result;
    },
  );

  // Deterministic Prompt Compiler & Optional Pluggable Diffusion Visual Reference Loop
  register(
    "compile_prompt_blueprint",
    "Read-only deterministic compiler for Track A (static_visual: posters, covers, multi-page series with HTML Safe-Zone & anti-collapse) and Track B (cinematic_motion: 3-block action/epic storyboards, 6-level impact macros across 5 skins, tension-keyframe fast-slow-fast I2V). Returns compiled prompt, negativePrompt, referenceImages, and static lintIssues.",
    {
      blueprint: PromptBlueprintInputSchema,
      projectId: ProjectIdSchema.optional(),
      inheritStyleBible: z.boolean().optional(),
    },
    ({ blueprint, projectId, inheritStyleBible = true }) => {
      if (projectId) assertScopeAccess(ctx, projectId);
      else assertScopeAccess(ctx);
      const styleBible =
        projectId && inheritStyleBible
          ? workspace.loadProject(projectId).storyboard.styleBible
          : undefined;
      return compilePromptBlueprint(blueprint, { repoRoot, styleBible });
    },
  );
  register(
    "generate_reference",
    "OPTIONAL: Generate a project-level (scope='project') or shot-level (scope='shot') image/video reference. Accepts either a raw prompt (up to 8000 chars) or a structured blueprint compiled via compile_prompt_blueprint, plus role-isolated referenceImages (supporting referenceId / assetId / styleAnchorId / sourcePath) and optional inheritProjectReferences.",
    {
      ...projectInput,
      scope: ReferenceScopeSchema.optional(),
      shotId: ShotIdSchema.optional(),
      prompt: z.string().min(1).max(8000).optional(),
      negativePrompt: z.string().max(2500).optional(),
      blueprint: PromptBlueprintInputSchema.optional(),
      referenceImages: z.array(ReferenceImageInputSchema).max(8).optional(),
      inheritStyleBible: z.boolean().optional(),
      inheritProjectReferences: z.boolean().optional(),
      targetModelMode: TargetModelModeSchema.optional(),
      providerId: z.string().min(1).max(64).optional(),
      role: ReferenceRoleSchema.optional(),
      mediaKind: z.enum(["image", "video"]).optional(),
      model: z.string().max(120).optional(),
      seed: z.number().int().optional(),
      width: z.number().int().min(256).max(3840).optional(),
      height: z.number().int().min(256).max(3840).optional(),
      notes: z.string().max(400).optional(),
      promoteToAsset: z.boolean().optional(),
      assetId: z.string().min(1).max(64).optional(),
      bindToShotProp: z.string().min(1).max(64).optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId, input.shotId);
      if (!input.prompt && !input.blueprint) {
        throw new Error("generate_reference requires either 'prompt' or 'blueprint'.");
      }
      const registry = getRegistryConfig().config;
      const outcome = await executeReferenceGenerationNode(workspace, registry, projectId, input);
      if (outcome.status === "delegate_to_brain") {
        return { outcome, image: undefined };
      }
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, outcome.reference.previewImageRelativePath);
      return { outcome, image };
    },
    ({ outcome, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(outcome) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "import_reference",
    "Register a local sourcePath or a styleAnchorId as a project-level (scope='project', omit shotId — usable before authoring shots!) or shot-level (scope='shot', provide shotId) reference, extract visual tokens, and optionally promote/bind the image.",
    {
      ...projectInput,
      scope: ReferenceScopeSchema.optional(),
      shotId: ShotIdSchema.optional(),
      sourcePath: z.string().min(1).optional(),
      styleAnchorId: libraryImportOptions.itemId.optional(),
      providerId: z.string().min(1).max(64).optional(),
      role: ReferenceRoleSchema.optional(),
      prompt: z.string().max(8000).optional(),
      model: z.string().max(120).optional(),
      seed: z.number().int().optional(),
      notes: z.string().max(400).optional(),
      promoteToAsset: z.boolean().optional(),
      assetId: z.string().min(1).max(64).optional(),
      bindToShotProp: z.string().min(1).max(64).optional(),
    },
    ({ projectId, styleAnchorId, sourcePath, ...input }) => {
      assertScopeAccess(ctx, projectId, input.shotId);
      if (!!styleAnchorId === !!sourcePath)
        throw new Error("Specify exactly one of sourcePath or styleAnchorId");
      const assetPacks = getRegistryConfig().config.assetPacks;
      const anchor = styleAnchorId
        ? findPreset(repoRoot, "style-anchors", styleAnchorId, { assetPacks })
        : undefined;
      const reference = importReference(workspace, projectId, {
        ...input,
        sourcePath: anchor ? resolvePresetFile(repoRoot, "style-anchors", anchor) : sourcePath!,
        prompt: input.prompt ?? anchor?.prompt,
        providerId: input.providerId ?? (anchor ? "style-anchors" : undefined),
      });
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, reference.previewImageRelativePath);
      return { reference, image };
    },
    ({ reference, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(reference) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "inspect_reference",
    "Inspect a stored diffusion reference artifact, its visual tokens, and preview image.",
    {
      ...projectInput,
      referenceId: z.string().min(1).max(64),
    },
    ({ projectId, referenceId }) => {
      assertScopeAccess(ctx, projectId, boundShotId);
      const found = inspectReference(workspace, projectId, referenceId);
      if (found.reference.shotId) {
        assertScopeAccess(ctx, projectId, found.reference.shotId);
      }
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, found.reference.previewImageRelativePath);
      return { reference: found.reference, image };
    },
    ({ reference, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(reference) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "render_reference_sheet",
    "Compose all project- and/or shot-level reference images into a single labeled PNG grid contact sheet (plus missingShotIds) so you can verify whole-film visual consistency before writing scene animation code.",
    {
      ...projectInput,
      scope: z.enum(["all", "project", "shot"]).optional(),
      shotIds: z.array(ShotIdSchema).max(120).optional(),
      columns: z.number().int().min(1).max(8).optional(),
      tileWidth: z.number().int().min(120).max(960).optional(),
      tileHeight: z.number().int().min(90).max(540).optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      const sheet = await renderReferenceSheet(workspace, projectId, input);
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, sheet.relativePath);
      if (!image) {
        throw new Error(
          `Cannot attach reference sheet '${sheet.relativePath}'. Try smaller tiles or select fewer shots.`,
        );
      }
      return { sheet, image };
    },
    ({ sheet, image }) => ({ content: [{ type: "text", text: jsonText(sheet) }, image] }),
  );
  register(
    "compare_with_reference",
    "Render the shot's current frame and generate a side-by-side comparison PNG (Reference vs Code Render) plus advisory palette/luma/layout alignment metrics.",
    {
      ...shotInput,
      referenceId: z.string().min(1).max(64).optional(),
      frame: z.number().int().nonnegative().optional(),
      scale: scaleSchema.optional(),
      forceRender: z.boolean().optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId, input.shotId);
      const result = await compareShotWithReference(workspace, renderer, projectId, input);
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, result.comparison.comparisonImageRelativePath);
      return { comparison: result.comparison, image };
    },
    ({ comparison, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(comparison) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "promote_reference_to_asset",
    "Promote a project- or shot-level diffusion reference image into tracked project assets and optionally bind it to a shot prop (pass targetShotId when binding a project-level reference).",
    {
      ...projectInput,
      referenceId: z.string().min(1).max(64),
      assetId: z.string().min(1).max(64).optional(),
      filename: z.string().min(1).optional(),
      bindToShotProp: z.string().min(1).max(64).optional(),
      targetShotId: ShotIdSchema.optional(),
    },
    ({ projectId, referenceId, assetId, filename, bindToShotProp, targetShotId }) => {
      assertScopeAccess(ctx, projectId);
      return promoteReferenceToAsset(workspace, projectId, referenceId, {
        assetId,
        filename,
        bindToShotProp,
        targetShotId,
      });
    },
  );
}
