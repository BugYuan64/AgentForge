import type { CallToolResult, ImageContent } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  type AssetRecord,
  type ProjectState,
  ResourceDomainSchema,
  ResourceReuseModeSchema,
} from "../../video/contracts/index.js";
import { getAllowedCustomShotImports } from "../../video/core/pluginRegistry.js";
import {
  libraryImportOptions,
  presetInventory,
  presetSources,
  searchPresets,
} from "../../video/core/presetCatalog.js";
import {
  applyShotPreset,
  renderBlenderPreset,
  renderImageTemplate,
  renderManimScene,
  renderShader,
} from "../../video/core/productionPresets.js";
import {
  importLibraryAsset,
  listPresetCatalogs,
  searchResourceLibrary,
} from "../../video/core/resourceLibrary.js";
import { validateResourceLibrary } from "../../video/core/resourceValidator.js";
import { assertScopeAccess } from "../../video/mcp/policy.js";
import {
  type HostMcpContext,
  jsonText,
  propsSchema,
  readContainedImage,
  readImageFile,
} from "./context.js";

export function registerResourceTools(host: HostMcpContext): void {
  const {
    register,
    ctx,
    repoRoot,
    workspace,
    getRegistryConfig,
    trackDirectArtifact,
    assertShotMutationAccess,
    projectInput,
    shotInput,
  } = host;

  register(
    "search_resource_library",
    "Discover production resources across active pluggable assetPacks with bilingual tokenized weighted search. Default source=library lists curated showcase project cards with L1 craft metadata (whyItShines, moduleMap, extractablePatterns, reuseModes, searchKeywordsZh). Pass viewMode='craft_only' to inspect transferable craft without template/skin lock-in, itemId + includeSource=true to read L2 README.md breakdowns and source snippets (optional sourceFile), and includePreview=true to return real PNG/JPG preview image blocks.",
    {
      source: z
        .enum(["library", "all", ...presetSources])
        .optional()
        .describe("Catalog source: 'library' (default), 'all', or a specific preset category."),
      viewMode: z
        .enum(["full", "craft_only"])
        .optional()
        .describe(
          "For source='library': 'craft_only' strips template/recording fields to avoid skin lock-in.",
        ),
      itemId: libraryImportOptions.itemId
        .optional()
        .describe("Exact ID or rank to inspect in detail."),
      includeSource: z
        .boolean()
        .optional()
        .describe("With itemId: read L2 README.md / recipe source code."),
      sourceFile: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Optional relative file under source/ to read."),
      includePreview: z
        .boolean()
        .optional()
        .describe("Attach up to 4 real PNG/JPG preview image blocks."),
      offset: z.number().int().nonnegative().optional(),
      packId: z.string().min(1).max(64).optional(),
      category: z.string().min(1).optional(),
      domain: ResourceDomainSchema.optional().describe(
        "Filter by creative domain: video, image, modeling, or game.",
      ),
      reuseMode: ResourceReuseModeSchema.optional().describe(
        "Filter library projects by reuse mode.",
      ),
      mood: z.string().min(1).max(40).optional().describe("Filter audio/presets by mood tag."),
      query: z.string().min(1).optional().describe("Bilingual tokenized weighted search query."),
      recommendedUse: z.string().min(1).optional(),
      license: z.string().min(1).optional(),
      commercialSafeOnly: z.boolean().optional(),
      hasGlb: z.boolean().optional(),
      limit: z.number().int().min(1).max(40).optional(),
      includePresets: z.boolean().optional(),
    },
    ({ includePresets, source, includePreview, viewMode, ...searchOptions }) => {
      const assetPacks = getRegistryConfig().config.assetPacks;
      const images: ImageContent[] = [];
      if (source && source !== "library") {
        const result = searchPresets(repoRoot, {
          source,
          includePreview,
          ...searchOptions,
          assetPacks,
        });
        const items = result.items.map((item) => {
          const previewPath = (item as { previewAbsolutePath?: string }).previewAbsolutePath;
          if (includePreview && previewPath && images.length < 4) {
            const img = readImageFile(previewPath);
            if (img) images.push(img);
          }
          const { previewAbsolutePath: _omit, ...rest } = item as typeof item & {
            previewAbsolutePath?: string;
          };
          return rest;
        });
        return { payload: { ...result, items }, images };
      }
      const result = searchResourceLibrary(repoRoot, {
        includePreview,
        viewMode,
        ...searchOptions,
        assetPacks,
      });
      const items = result.items.map((item) => {
        if (includePreview && item.previewAbsolutePath && images.length < 4) {
          const img = readImageFile(item.previewAbsolutePath);
          if (img) images.push(img);
        }
        const { previewAbsolutePath: _omit, ...rest } = item;
        return rest;
      });
      const payload = includePresets
        ? { ...result, items, presets: listPresetCatalogs(repoRoot, assetPacks) }
        : { ...result, items, inventory: presetInventory(repoRoot, { assetPacks }) };
      return { payload, images };
    },
    ({ payload, images }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(payload) }];
      for (const image of images) content.push(image);
      return { content };
    },
  );
  register(
    "validate_resource_pack",
    "Run the 6-gate resource library & asset pack ingestion validator (license/no-GPL, hygiene/secrets, path integrity, syntax/media, L1/L2 craft metadata, duplicate ID & meta/catalog sync) across built-in and external_pack directories.",
    {
      strict: z.boolean().optional(),
      packId: z.string().min(1).max(64).optional(),
    },
    ({ strict = true, packId }) => {
      assertScopeAccess(ctx);
      return validateResourceLibrary(repoRoot, {
        assetPacks: getRegistryConfig().config.assetPacks,
        strict,
        packId,
      });
    },
  );
  register(
    "import_library_asset",
    "Import a local project, HDRI, audio, PBR map, GLB, font, SVG or style image from active pluggable assetPacks. For source=models set materialId to embed PBR maps in the body of the GLB. For materials use map. Use imported fonts as storyboard.fontAssetId or monoFontAssetId. Returns a compact receipt by default (pass compact=false for full project state).",
    {
      ...projectInput,
      ...libraryImportOptions,
      compact: z.boolean().optional(),
    },
    ({ projectId, compact = true, ...importOptions }) => {
      assertScopeAccess(ctx, projectId);
      const assetPacks = getRegistryConfig().config.assetPacks;
      const out = importLibraryAsset(workspace, repoRoot, projectId, {
        ...importOptions,
        assetPacks,
      });
      return compact
        ? {
            ok: true,
            projectId,
            asset: out.asset,
            sourcePath: out.sourcePath,
            commercialSafe: out.commercialSafe,
            license: out.license,
            revision: out.project.revision,
            contentHash: out.project.contentHash,
          }
        : out;
    },
  );

  const presetOutput = {
    ...projectInput,
    presetId: libraryImportOptions.itemId,
    assetId: libraryImportOptions.assetId,
  };
  // Return a viewable still alongside the asset id so an external Brain can review it in one call.
  function presetMediaResult(output: {
    project: ProjectState;
    asset: AssetRecord;
  }): CallToolResult {
    const content: CallToolResult["content"] = [{ type: "text", text: jsonText(output) }];
    if (output.asset.kind === "image") {
      const { projectDir } = workspace.getProjectPaths(output.project.id);
      const image = readContainedImage(projectDir, output.asset.relativePath);
      if (image) content.push(image);
    }
    return { content };
  }
  register(
    "render_blender_preset",
    "Render a models preset as a transparent Cycles PNG with optional materialId, hdriId and project screenAssetId. Use placement=right for launch-orbit or lower for a portrait poster. Place the resulting asset via render_image_template(imageAssetId).",
    {
      ...presetOutput,
      materialId: libraryImportOptions.materialId,
      hdriId: libraryImportOptions.itemId.optional(),
      screenAssetId: libraryImportOptions.assetId,
      width: z.number().int().min(64).max(3840).optional(),
      height: z.number().int().min(64).max(3840).optional(),
      samples: z.number().int().min(4).max(128).optional(),
      azimuth: z.number().min(-360).max(360).optional(),
      elevation: z.number().min(-89).max(89).optional(),
      placement: z.enum(["center", "left", "right", "lower"]).optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      getRegistryConfig();
      const output = await renderBlenderPreset(workspace, repoRoot, projectId, input);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "studio_still", {
        tool: "render_blender_preset",
        presetId: input.presetId,
        assetId: output.asset.id,
      });
      return output;
    },
    presetMediaResult,
  );
  register(
    "render_image_template",
    "Typeset exact text into a local image-templates design and save a PNG asset. Supply text fields from its defaultProps, optional project imageAssetId and catalog fontId.",
    {
      ...presetOutput,
      props: z.record(z.string(), z.string().max(2000)).optional(),
      imageAssetId: z.string().min(1).max(64).optional(),
      fontId: libraryImportOptions.itemId.optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      getRegistryConfig();
      const output = await renderImageTemplate(workspace, repoRoot, projectId, input);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "image_template", {
        tool: "render_image_template",
        presetId: input.presetId,
        assetId: output.asset.id,
      });
      return output;
    },
    presetMediaResult,
  );
  register(
    "render_shader",
    "Render a shaders preset as an image at timeSec (default midpoint) or deterministic MP4. Transitions require project images fromAssetId and toAssetId.",
    {
      ...presetOutput,
      output: z.enum(["image", "video"]).optional(),
      width: z.number().int().min(2).max(3840).optional(),
      height: z.number().int().min(2).max(2160).optional(),
      durationSec: z.number().min(0.5).max(30).optional(),
      fps: z.number().min(5).max(60).optional(),
      timeSec: z.number().nonnegative().max(3600).optional(),
      fromAssetId: libraryImportOptions.assetId,
      toAssetId: libraryImportOptions.assetId,
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      getRegistryConfig();
      const output = await renderShader(workspace, repoRoot, projectId, input);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(
        projectId,
        abs,
        output.asset.kind === "video" ? "video_clip" : "shader_still",
        { tool: "render_shader", presetId: input.presetId, assetId: output.asset.id },
      );
      return output;
    },
    presetMediaResult,
  );
  register(
    "render_manim_scene",
    "Render a curated manim scene with the enabled local Manim tool. Returns a project MP4 for video_clip. Default quality is preview.",
    {
      ...presetOutput,
      quality: z.enum(["preview", "high"]).optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      getRegistryConfig();
      const output = await renderManimScene(workspace, repoRoot, projectId, input);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "video_clip", {
        tool: "render_manim_scene",
        presetId: input.presetId,
        assetId: output.asset.id,
      });
      return output;
    },
  );
  register(
    "apply_shot_preset",
    "Append a sandboxed TSX shot or update an existing custom shot. Pass a shots presetId and override defaultProps with props. Reapplying the same source keeps edits, switching sources starts with fresh props. Check ok and diagnostics after validation and typechecking.",
    {
      ...shotInput,
      presetId: libraryImportOptions.itemId,
      title: z.string().min(1).max(100).optional(),
      durationInFrames: z.number().int().min(15).max(3600).optional(),
      props: propsSchema.optional(),
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, ...input }) => {
      assertShotMutationAccess(projectId, input.shotId);
      return applyShotPreset(workspace, repoRoot, projectId, {
        ...input,
        allowedImports: getAllowedCustomShotImports(getRegistryConfig().config),
      });
    },
  );
}
