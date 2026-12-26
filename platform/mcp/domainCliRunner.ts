import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { buildMcpErrorResult, formatMcpErrorEnvelope } from "./errorEnvelope.js";
import { hasCliFlag, parseCliFlag } from "./stdioLifecycle.js";

export interface DomainToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

export interface DomainToolSpec {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  handler: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<DomainToolOutcome> | DomainToolOutcome;
}

export interface DescribedToolParameter {
  type: string;
  required: boolean;
  default?: unknown;
  enum?: string[];
  description?: string;
}

export interface DescribedToolHelp {
  tool: string;
  description: string;
  actions?: string[];
  actionField?: string;
  keyParameters: string[];
  parameters: Record<string, DescribedToolParameter>;
}

function unwrapZodType(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  required: boolean;
  hasDefault: boolean;
  defaultValue?: unknown;
  description?: string;
} {
  let current: z.ZodTypeAny = schema;
  let required = true;
  let hasDefault = false;
  let defaultValue: unknown;
  let description = current.description;

  for (let depth = 0; depth < 12; depth++) {
    const def = (current as { _def?: Record<string, unknown> })._def;
    if (!def) break;
    if (!description && typeof def.description === "string") {
      description = def.description;
    }
    const typeName = def.typeName;
    if (typeName === "ZodOptional") {
      required = false;
      current = def.innerType as z.ZodTypeAny;
      continue;
    }
    if (typeName === "ZodDefault") {
      required = false;
      hasDefault = true;
      try {
        const defaultFn = def.defaultValue as (() => unknown) | undefined;
        defaultValue = typeof defaultFn === "function" ? defaultFn() : undefined;
      } catch {
        defaultValue = undefined;
      }
      current = def.innerType as z.ZodTypeAny;
      continue;
    }
    if (typeName === "ZodNullable") {
      current = def.innerType as z.ZodTypeAny;
      continue;
    }
    if (typeName === "ZodEffects") {
      current = def.schema as z.ZodTypeAny;
      continue;
    }
    if (typeName === "ZodPipeline") {
      current = def.in as z.ZodTypeAny;
      continue;
    }
    break;
  }

  return { inner: current, required, hasDefault, defaultValue, description };
}

function summarizeZodLeaf(schema: z.ZodTypeAny): { type: string; enumValues?: string[] } {
  const def = (schema as { _def?: Record<string, unknown> })._def;
  const typeName = def?.typeName;
  switch (typeName) {
    case "ZodString":
      return { type: "string" };
    case "ZodNumber":
      return { type: "number" };
    case "ZodBoolean":
      return { type: "boolean" };
    case "ZodLiteral":
      return { type: "literal", enumValues: [String(def?.value)] };
    case "ZodEnum":
      return {
        type: "enum",
        enumValues: Array.isArray(def?.values) ? def.values.map(String) : undefined,
      };
    case "ZodNativeEnum":
      return {
        type: "enum",
        enumValues:
          def?.values && typeof def.values === "object"
            ? Object.values(def.values as Record<string, unknown>).map(String)
            : undefined,
      };
    case "ZodArray":
      return { type: "array" };
    case "ZodRecord":
    case "ZodObject":
      return { type: "object" };
    case "ZodUnion": {
      const options = Array.isArray(def?.options) ? (def.options as z.ZodTypeAny[]) : [];
      const types = [
        ...new Set(options.map((opt) => summarizeZodLeaf(unwrapZodType(opt).inner).type)),
      ];
      return { type: types.join(" | ") || "union" };
    }
    default:
      return { type: "unknown" };
  }
}

function extractObjectShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> {
  const { inner } = unwrapZodType(schema);
  const def = (inner as { _def?: Record<string, unknown> })._def;
  if (def?.typeName === "ZodObject") {
    const shape =
      typeof def.shape === "function"
        ? (def.shape as () => Record<string, z.ZodTypeAny>)()
        : def.shape;
    if (shape && typeof shape === "object") {
      return shape as Record<string, z.ZodTypeAny>;
    }
  }
  return {};
}

/**
 * Derives truthful CLI `--help` metadata directly from a tool's live Zod inputSchema
 * so CLI help can never drift from MCP schema contracts.
 */
export function describeZodToolSchema(spec: {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
}): DescribedToolHelp {
  const shape = extractObjectShape(spec.inputSchema);
  const keyParameters = Object.keys(shape);
  const parameters: Record<string, DescribedToolParameter> = {};

  for (const [key, fieldSchema] of Object.entries(shape)) {
    const unwrapped = unwrapZodType(fieldSchema);
    const leaf = summarizeZodLeaf(unwrapped.inner);
    parameters[key] = {
      type: leaf.type,
      required: unwrapped.required,
      ...(unwrapped.hasDefault && unwrapped.defaultValue !== undefined
        ? { default: unwrapped.defaultValue }
        : {}),
      ...(leaf.enumValues?.length ? { enum: leaf.enumValues } : {}),
      ...(unwrapped.description ? { description: unwrapped.description } : {}),
    };
  }

  const actionParam = parameters.action?.enum?.length
    ? { field: "action", values: parameters.action.enum }
    : parameters.check?.enum?.length
      ? { field: "check", values: parameters.check.enum }
      : undefined;

  return {
    tool: spec.name,
    description: spec.description,
    ...(actionParam ? { actions: actionParam.values, actionField: actionParam.field } : {}),
    keyParameters,
    parameters,
  };
}

export function defaultFormatDomainOutcome(outcome: DomainToolOutcome): CallToolResult {
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(outcome.data, null, 2) },
  ];
  for (const img of outcome.inlineImages ?? []) {
    if (fs.existsSync(img.path)) {
      content.push({
        type: "image",
        data: fs.readFileSync(img.path).toString("base64"),
        mimeType: img.mimeType ?? "image/png",
      });
    }
  }
  return { content };
}

/**
 * Binds a shared tool specification list onto an `McpServer`, ensuring MCP and CLI
 * share the exact same Zod inputSchema, description, and handler.
 */
export function bindDomainToolsToMcpServer(
  server: McpServer,
  specs: readonly DomainToolSpec[],
  options?: {
    formatOutcome?: (outcome: DomainToolOutcome) => CallToolResult;
    formatError?: (error: unknown, toolName: string) => CallToolResult;
  },
): void {
  const formatOutcome = options?.formatOutcome ?? defaultFormatDomainOutcome;
  const formatError = options?.formatError ?? buildMcpErrorResult;
  for (const spec of specs) {
    server.registerTool(
      spec.name,
      {
        description: spec.description,
        inputSchema: spec.inputSchema as z.ZodObject<z.ZodRawShape>,
      },
      async (args, extra) => {
        try {
          const outcome = await spec.handler(args as Record<string, unknown>, extra?.signal);
          return formatOutcome(outcome);
        } catch (error) {
          return formatError(error, spec.name);
        }
      },
    );
  }
}

function readJsonInput(argv: readonly string[]): Record<string, unknown> {
  const jsonFile = parseCliFlag(argv, "--file");
  const jsonInline = parseCliFlag(argv, "--json");
  let rawText: string | undefined;
  if (jsonFile !== undefined) {
    rawText =
      jsonFile === "-"
        ? fs.readFileSync(0, "utf8")
        : fs.readFileSync(path.resolve(jsonFile), "utf8");
  } else if (jsonInline !== undefined) {
    rawText = jsonInline;
  }
  if (rawText === undefined) return {};
  const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/, ""));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("CLI JSON input must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export interface RunDomainCliOptions {
  domain: string;
  cliName: string;
  argv: readonly string[];
  tools: readonly DomainToolSpec[];
  close?: () => Promise<void> | void;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

/**
 * Shared 0-token CLI execution engine for all AgentForge domains and Control Plane.
 *
 * Guarantees 100% parity with MCP:
 * - Validates and applies Zod schema defaults identically to MCP (`spec.inputSchema.parse`).
 * - Generates `<tool> --help` / `help <tool>` live from Zod schemas.
 * - Uses prototype-safe `Map` tool dispatch.
 * - Emits structured `McpErrorEnvelope` JSON on stderr (preserving `code`, `pendingApproval`,
 *   `category`, `resourceId`, `hint`, and `details`).
 * - Supports `--flag value`, `--flag=value`, `--file -` (stdin), and `--project-dir`.
 */
export async function runDomainCli(options: RunDomainCliOptions): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const toolMap = new Map<string, DomainToolSpec>();
  for (const spec of options.tools) {
    toolMap.set(spec.name, spec);
  }
  const toolNames = [...toolMap.keys()];
  const argv = options.argv;
  const command = argv[0];

  try {
    const wantsToolHelp =
      (command === "help" && Boolean(argv[1]) && !argv[1]!.startsWith("-")) ||
      (Boolean(command) &&
        command !== "help" &&
        command !== "--help" &&
        command !== "-h" &&
        hasCliFlag(argv.slice(1), "--help", "-h"));

    if (wantsToolHelp) {
      const targetTool = command === "help" ? argv[1]! : command!;
      const spec = toolMap.get(targetTool);
      if (!spec) {
        throw new Error(
          `Unknown ${options.domain} command '${targetTool}'. Available: ${toolNames.join(", ")}`,
        );
      }
      const meta = describeZodToolSchema(spec);
      stdout.write(
        `${JSON.stringify(
          {
            domain: options.domain,
            usage: `${options.cliName} ${targetTool} [--json '{...}' | --file args.json | --file -] [--project-dir <user-dir>] [--data-root <dir>]`,
            ...meta,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    if (!command || command === "help" || command === "--help" || command === "-h") {
      stdout.write(
        `${JSON.stringify(
          {
            domain: options.domain,
            usage: `${options.cliName} <tool> [--help | --json '{...}' | --file args.json | --file -] [--project-dir <user-dir>] [--data-root <dir>]`,
            tools: toolNames,
            hint: `Run \`${options.cliName} <tool> --help\` to inspect actions and schema parameters.`,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    const spec = toolMap.get(command);
    if (!spec) {
      throw new Error(
        `Unknown ${options.domain} command '${command}'. Available: ${toolNames.join(", ")}`,
      );
    }

    const rawArgs = readJsonInput(argv.slice(1));
    const projectDirFlag = parseCliFlag(argv.slice(1), "--project-dir");
    if (projectDirFlag && (rawArgs.projectDir === undefined || rawArgs.projectDir === "")) {
      rawArgs.projectDir = projectDirFlag;
    }

    const validatedArgs = spec.inputSchema.parse(rawArgs) as Record<string, unknown>;
    const outcome = await spec.handler(validatedArgs);
    const dataObj =
      outcome.data && typeof outcome.data === "object" && !Array.isArray(outcome.data)
        ? (outcome.data as Record<string, unknown>)
        : undefined;
    const semanticOk = dataObj?.ok !== false;
    stdout.write(
      `${JSON.stringify(
        {
          ok: semanticOk,
          domain: options.domain,
          tool: command,
          data: outcome.data,
          ...(outcome.inlineImages?.length
            ? { imagePaths: outcome.inlineImages.map((img) => img.path) }
            : {}),
        },
        null,
        2,
      )}\n`,
    );
    return semanticOk ? 0 : 1;
  } catch (error) {
    const envelope = formatMcpErrorEnvelope(
      error,
      command && !command.startsWith("-") ? command : undefined,
    );
    const details = envelope.details;
    const payload: Record<string, unknown> = {
      ok: false,
      domain: options.domain,
      ...(envelope.tool ? { tool: envelope.tool } : {}),
      code: envelope.code,
      ...(details?.pendingApproval !== undefined
        ? { pendingApproval: details.pendingApproval }
        : {}),
      ...(details?.category !== undefined ? { category: details.category } : {}),
      ...(details?.resourceId !== undefined ? { resourceId: details.resourceId } : {}),
      ...(envelope.hint ? { hint: envelope.hint } : {}),
      ...(details ? { details } : {}),
      error: envelope.message,
    };
    stderr.write(`${JSON.stringify(payload)}\n`);
    return 1;
  } finally {
    await options.close?.();
  }
}
