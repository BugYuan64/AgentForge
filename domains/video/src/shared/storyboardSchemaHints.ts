import { z } from "zod";
import {
  PromptCameraAngleSchema,
  VideoCameraMoveSchema,
  WorldEnginePerspectiveRigSchema,
} from "../../../../platform/contracts/prompt.js";
import {
  BeatIntentSchema,
  CustomShotSchema,
  MusicSectionRoleSchema,
  SegmentRhythmIntentSchema,
  ShotNarrativeSpecSchema,
  ShotRoleSchema,
  ShotSchema,
  StoryBlueprintSchema,
  StoryboardSchema,
  TemplateShotSchema,
  TransitionTypeSchema,
} from "./contracts/project.js";
import { StyleBibleSchema } from "./contracts/promptBlueprint.js";
import { VideoCategorySchema, VideoClipPropsSchema } from "./contracts/templates.js";

function inputOptional(schema: z.ZodTypeAny): boolean {
  if (schema instanceof z.ZodEffects) return inputOptional(schema._def.schema);
  return schema instanceof z.ZodOptional || schema instanceof z.ZodDefault;
}

function enumOptions(schema: z.ZodTypeAny): readonly string[] {
  if (schema instanceof z.ZodEnum) return schema._def.values;
  if (schema instanceof z.ZodEffects) return enumOptions(schema._def.schema);
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault) {
    return enumOptions(schema._def.innerType);
  }
  throw new Error(`Expected a storyboard enum, received ${schema._def.typeName}.`);
}

function fieldPresence(shape: z.ZodRawShape) {
  const required: string[] = [];
  const optional: string[] = [];
  for (const [name, schema] of Object.entries(shape)) {
    (inputOptional(schema) ? optional : required).push(name);
  }
  return { required, optional };
}

// Zod 3 stores the authorable shapes inside wrappers such as defaults and refinements.
function describeSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  if (schema instanceof z.ZodEffects) return describeSchema(schema._def.schema);
  if (schema instanceof z.ZodOptional) return describeSchema(schema._def.innerType);
  if (schema instanceof z.ZodDefault) {
    return { ...describeSchema(schema._def.innerType), default: schema._def.defaultValue() };
  }
  if (schema instanceof z.ZodObject) {
    const shape = schema._def.shape();
    return {
      type: "object",
      required: fieldPresence(shape).required,
      properties: describeFields(shape),
    };
  }
  if (schema instanceof z.ZodArray) {
    const { type, minLength, maxLength } = schema._def;
    return {
      type: "array",
      items: describeSchema(type),
      ...(minLength ? { minItems: minLength.value } : {}),
      ...(maxLength ? { maxItems: maxLength.value } : {}),
    };
  }
  if (schema instanceof z.ZodTuple) {
    return { type: "tuple", items: schema._def.items.map(describeSchema) };
  }
  if (schema instanceof z.ZodUnion) return { anyOf: schema._def.options.map(describeSchema) };
  if (schema instanceof z.ZodRecord) {
    return {
      type: "object",
      propertyNames: describeSchema(schema._def.keyType),
      additionalProperties: describeSchema(schema._def.valueType),
    };
  }
  if (schema instanceof z.ZodEnum) return { type: "string", enum: schema._def.values };
  if (schema instanceof z.ZodLiteral) return { const: schema._def.value };
  if (schema instanceof z.ZodBoolean) return { type: "boolean" };
  if (schema instanceof z.ZodUnknown) return {};
  if (schema instanceof z.ZodString) {
    const hints: Record<string, unknown> = { type: "string" };
    for (const check of schema._def.checks) {
      if (check.kind === "min") hints.minLength = check.value;
      if (check.kind === "max") hints.maxLength = check.value;
      if (check.kind === "regex") hints.pattern = check.regex.source;
    }
    return hints;
  }
  if (schema instanceof z.ZodNumber) {
    const hints: Record<string, unknown> = { type: "number" };
    for (const check of schema._def.checks) {
      if (check.kind === "int") hints.type = "integer";
      if (check.kind === "min")
        hints[check.inclusive ? "minimum" : "exclusiveMinimum"] = check.value;
      if (check.kind === "max")
        hints[check.inclusive ? "maximum" : "exclusiveMaximum"] = check.value;
    }
    return hints;
  }
  throw new Error(`No storyboard schema hint for ${schema._def.typeName}.`);
}

function describeFields(shape: z.ZodRawShape) {
  return Object.fromEntries(
    Object.entries(shape).map(([name, schema]) => [name, describeSchema(schema)]),
  );
}

export function buildStoryboardSchemaHints() {
  const storyboard = StoryboardSchema._def.schema._def.shape();
  const template = TemplateShotSchema._def.shape();
  const custom = CustomShotSchema._def.shape();
  // Both variants share the same base schema instances. Describe those fields once.
  const shared: z.ZodRawShape = Object.fromEntries(
    Object.entries(template).filter(([name, schema]) =>
      Object.is(schema, custom[name as keyof typeof custom]),
    ),
  );
  const shotExample = {
    title: "Diffusion clip",
    category: "cinematic_short",
    productionTrack: "diffusion_cinema",
    shots: [
      {
        id: "opening",
        title: "Opening",
        durationInFrames: 30,
        kind: "template",
        componentId: "video_clip",
        props: { videoAssetId: "opening-clip" },
      },
    ],
  } satisfies z.input<typeof StoryboardSchema>;

  return {
    storyboard: fieldPresence(storyboard),
    shots: {
      discriminator: ShotSchema._def.discriminator,
      shared: {
        ...fieldPresence(shared),
        properties: describeFields({
          id: template.id,
          title: template.title,
          durationInFrames: template.durationInFrames,
          internalPhases: template.internalPhases,
          entityIds: template.entityIds,
        }),
      },
      variants: Object.fromEntries(
        ShotSchema._def.options.map((variant) => {
          const shape = variant._def.shape();
          const fields = Object.fromEntries(
            Object.entries(shape).filter(([name]) => !Object.hasOwn(shared, name)),
          );
          return [
            shape.kind._def.value,
            { ...fieldPresence(fields), properties: describeFields(fields) },
          ];
        }),
      ),
    },
    storyBlueprint: describeSchema(StoryBlueprintSchema),
    styleBible: describeSchema(
      StyleBibleSchema.pick({
        entityTruths: true,
        worldMedium: true,
        lightingAndLens: true,
        forbiddenPatterns: true,
      }),
    ),
    masterPlan: describeSchema(storyboard.masterPlan),
    videoClipProps: describeSchema(VideoClipPropsSchema),
    category: VideoCategorySchema.options,
    shotScale: enumOptions(template.shotScale),
    cameraAngle: PromptCameraAngleSchema.options,
    cameraMove: VideoCameraMoveSchema.options,
    cameraDirection: describeSchema(template.cameraDirection),
    cameraPerspectiveRigs: WorldEnginePerspectiveRigSchema.options,
    shotRole: ShotRoleSchema.options,
    beatIntent: BeatIntentSchema.options,
    sectionRole: MusicSectionRoleSchema.options,
    narrativeFunction: ShotNarrativeSpecSchema.shape.narrativeFunction.options,
    framingDevice: enumOptions(template.framingDevice),
    matchCutAxis: enumOptions(template.matchCutAxis),
    transition: TransitionTypeSchema.options,
    lyricStylePreset: enumOptions(storyboard.lyricStylePreset),
    rhythmIntent: SegmentRhythmIntentSchema.options,
    diffusionCinemaExample: shotExample,
  };
}
