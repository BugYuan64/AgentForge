import { z } from "zod";

export const ShotIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,47}$/,
    "shot id must be lowercase alphanumeric, dash, or underscore",
  );

export const ProjectIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{1,63}$/,
    "project id must be lowercase alphanumeric, dash, or underscore",
  );
