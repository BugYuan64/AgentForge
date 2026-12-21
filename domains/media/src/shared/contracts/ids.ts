import { z } from "zod";
import { EntityIdSchema } from "../../../../../platform/contracts/ids.js";

export const ShotIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,47}$/,
    "shot id must be lowercase alphanumeric, dash, or underscore",
  );

/**
 * Lowercase slug project identifier. Every valid ProjectId is guaranteed to satisfy
 * platform `EntityIdSchema` (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`).
 */
export const ProjectIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{1,63}$/,
    "project id must be lowercase alphanumeric, dash, or underscore",
  );

export function isCompatibleEntityId(value: string): boolean {
  return EntityIdSchema.safeParse(value).success;
}
