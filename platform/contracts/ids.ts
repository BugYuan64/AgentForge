import { z } from "zod";

export const EntityIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
    "Identifier must start with an alphanumeric character and contain only letters, digits, '.', '_' or '-'",
  );

export const Sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "Expected lowercase 64-character SHA-256 hex digest");

export const ResourceClaimKeySchema = z
  .string()
  .min(2)
  .max(160)
  .regex(
    /^[a-z][a-z0-9_-]*(?::[a-zA-Z0-9._-]+)+$/,
    "Resource claim key must follow '<domain>:<scope>[:<id>]' (e.g. 'video:shot:opening', 'model:hero-device', 'game:scene:warehouse')",
  );

export const CapabilityNameSchema = z
  .string()
  .min(2)
  .max(96)
  .regex(
    /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+$/,
    "Capability must follow '<domain>.<action>' (e.g. 'video.render_still', 'modeling.export_glb', 'game.godot.headless_check')",
  );

export type EntityId = z.infer<typeof EntityIdSchema>;
export type ResourceClaimKey = z.infer<typeof ResourceClaimKeySchema>;
export type CapabilityName = z.infer<typeof CapabilityNameSchema>;
