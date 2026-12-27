import type {
  DiffusionProviderPlugin,
  PluginRegistryConfig,
  ResourceProvider,
  ResourceSet,
} from "../../../platform/contracts/index.js";
import { allImageProviders } from "../../../platform/contracts/pluginRegistry.js";
import {
  buildResourceProviderFromMeta,
  buildResourceSetFromProviders,
} from "../../../platform/plugins/capabilityProvider.js";
import { buildCardInputFromImageProvider } from "../../../platform/resources/resourceCard.js";
import { buildDefaultImageProviders } from "../../../resources/src/catalogDefaults.js";
import { resolveProviderMaxLongEdge } from "../../../resources/src/imageProviders/resolution.js";

export const IMAGE_RESOURCE_SET_IDS = {
  generate: "image.generate",
  edit: "image.edit",
  renderHtml: "image.render_html",
  renderTemplate: "image.render_template",
  inspect: "image.inspect",
  verifyQc: "image.verify_qc",
} as const;

const DEFAULT_IMAGE_PROVIDERS: DiffusionProviderPlugin[] = buildDefaultImageProviders()
  .filter((entry) => entry.mediaKinds.includes("image"))
  .map((entry) =>
    entry.kind === "external_brain_agent"
      ? {
          ...entry,
          // Image Studio gives this shared provider its own timeout and media scope.
          mediaKinds: ["image"],
          timeoutSec: 120,
          notes:
            "Delegates image generation to external Brain and imports via image_generate(action='import').",
        }
      : entry,
  );

export function imageGenerateResourceSet(config?: PluginRegistryConfig): ResourceSet {
  const entries = config ? allImageProviders(config) : DEFAULT_IMAGE_PROVIDERS;
  const providers: ResourceProvider[] = entries.map((entry, index) => {
    const card = buildCardInputFromImageProvider(entry);
    const requiredTools =
      entry.kind === "external_brain_agent" || entry.kind === "external_agent_import"
        ? []
        : [entry.id];
    return buildResourceProviderFromMeta(
      {
        id: entry.id,
        domain: "image",
        pool: "imageProviders",
        resourceSetId: IMAGE_RESOURCE_SET_IDS.generate,
        adapterId: "image",
        name: entry.name,
        description:
          entry.purpose?.trim() ||
          entry.notes?.trim() ||
          `Image Studio generation via '${entry.id}'.`,
        features: [...new Set(["image", "generation", entry.kind, ...entry.mediaKinds])],
        outputKinds: ["image", "image_png"],
        requiredTools,
        priority: entry.isDefault ? 120 : Math.max(10, 100 - index * 5),
        estimatedCost: entry.kind === "mcp_tool" ? "medium" : "low",
        toolId: entry.id,
        notes: entry.notes,
        setupHint: card.setupHint,
        quickCapabilities: {
          ...card.quickCapabilities,
          maxLongEdge: resolveProviderMaxLongEdge(entry),
        },
      },
      entry.enabled,
    );
  });
  return buildResourceSetFromProviders({
    id: IMAGE_RESOURCE_SET_IDS.generate,
    name: "Image Studio generation providers",
    description:
      "Pluggable image generation providers governed by imageProviders with independent per-provider approval.",
    capability: "image.generate",
    workspaceKind: "image",
    providers,
  });
}

export function imageResourceSets(config?: PluginRegistryConfig): ResourceSet[] {
  return [
    imageGenerateResourceSet(config),
    {
      id: IMAGE_RESOURCE_SET_IDS.edit,
      name: "Deterministic image editing & contact sheets",
      description:
        "Crop, Lanczos resize/upscale, fit-aspect, border trim, background removal, overlay compositing, contact sheets, comparison, and 2.5D parallax extraction.",
      capability: "image.edit",
      workspaceKind: "image",
      providers: [
        {
          id: "builtin-image-edit",
          resourceSetId: IMAGE_RESOURCE_SET_IDS.edit,
          name: "FFmpeg / ImageMagick image processor",
          description:
            "Performs deterministic crop, upscale, fit-aspect, border trim, background removal, compositing, contact-sheet composition, and visual diffing.",
          kind: "adapter",
          adapterId: "image",
          features: [
            "crop",
            "upscale",
            "fit_aspect",
            "trim_border",
            "remove_background",
            "composite",
            "contact_sheet",
            "compare",
            "parallax",
          ],
          outputKinds: ["image", "image_png", "report"],
          requiredTools: ["ffmpeg"],
          optionalTools: ["imagemagick", "matte-cutout"],
          priority: 100,
          estimatedCost: "low",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: IMAGE_RESOURCE_SET_IDS.renderHtml,
      name: "Precision HTML/CSS/SVG static visual rendering",
      description:
        "Render deterministic static posters, cards, and UI plates using headless Chromium.",
      capability: "image.render_html",
      workspaceKind: "image",
      providers: [
        {
          id: "chromium-html-render",
          resourceSetId: IMAGE_RESOURCE_SET_IDS.renderHtml,
          name: "Headless Chromium static capture",
          description:
            "Captures HTML/CSS/SVG layouts at exact pixel dimensions with disabled animations.",
          kind: "adapter",
          adapterId: "image",
          features: ["html", "svg", "typography", "poster", "deterministic"],
          outputKinds: ["image", "image_png"],
          requiredTools: ["chromium"],
          optionalTools: [],
          priority: 100,
          estimatedCost: "low",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: IMAGE_RESOURCE_SET_IDS.renderTemplate,
      name: "Asset-pack image template typesetting & layout rendering",
      description:
        "Render parameterized HTML/SVG poster, cover, card, and banner templates from enabled asset packs with [data-fit] auto-fitting via headless Chromium.",
      capability: "image.render_template",
      workspaceKind: "image",
      providers: [
        {
          id: "chromium-image-template",
          resourceSetId: IMAGE_RESOURCE_SET_IDS.renderTemplate,
          name: "Headless Chromium image template renderer",
          description:
            "Hydrates asset-pack image templates with text, palette overrides, local fonts, and project image assets.",
          kind: "adapter",
          adapterId: "image",
          features: [
            "template",
            "html",
            "svg",
            "data-fit",
            "typography",
            "poster",
            "deterministic",
          ],
          outputKinds: ["image", "image_png"],
          requiredTools: ["chromium"],
          optionalTools: ["ffmpeg"],
          priority: 100,
          estimatedCost: "low",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: IMAGE_RESOURCE_SET_IDS.inspect,
      name: "Image visual token inspection",
      description: "Extract dimensions, palette swatches, luma stats, and focal composition grid.",
      capability: "image.inspect",
      workspaceKind: "image",
      providers: [
        {
          id: "builtin-image-inspect",
          resourceSetId: IMAGE_RESOURCE_SET_IDS.inspect,
          name: "Built-in image visual token inspector",
          description:
            "Computes 64x64 RGB visual tokens and composition heatmaps via FFmpeg/FFprobe.",
          kind: "adapter",
          adapterId: "image",
          features: ["tokens", "palette", "composition", "deterministic"],
          outputKinds: ["report"],
          requiredTools: ["ffmpeg", "ffprobe"],
          optionalTools: [],
          priority: 100,
          estimatedCost: "low",
          enabled: true,
          notes: "",
        },
      ],
    },
    {
      id: IMAGE_RESOURCE_SET_IDS.verifyQc,
      name: "Deterministic image machine QC verification",
      description:
        "Verifies image integrity, SHA-256 checksum, resolution, aspect ratio, solid-color / black-border anomalies, alpha channel, and series page coverage.",
      capability: "image.verify_qc",
      workspaceKind: "image",
      providers: [
        {
          id: "builtin-image-qc",
          resourceSetId: IMAGE_RESOURCE_SET_IDS.verifyQc,
          name: "Built-in FFmpeg/FFprobe image machine QC verifier",
          description:
            "Runs deterministic visual and structural QC checks across project image assets.",
          kind: "adapter",
          adapterId: "image",
          features: [
            "qc",
            "resolution",
            "aspect_ratio",
            "luminance",
            "border_check",
            "alpha",
            "series",
            "deterministic",
          ],
          outputKinds: ["report"],
          requiredTools: ["ffmpeg", "ffprobe"],
          optionalTools: [],
          priority: 100,
          estimatedCost: "low",
          enabled: true,
          notes: "",
        },
      ],
    },
  ];
}
