import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DomainResourceEnableApprovalError } from "../config/registryCore.js";
import {
  buildApprovalRequiredHint,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../config/runtimeContext.js";
import { ResourceEnableApprovalError } from "../contracts/pluginRegistry.js";
import { WorkflowNodeEnableApprovalError } from "../contracts/workflowNode.js";
import { PlatformNotFoundError, PlatformRevisionConflictError } from "../core/store.js";
import { ExpertSlotConcurrencyError } from "../roles/shared/singleInstanceLock.js";
import { PlatformScopeError } from "./policy.js";

const STRUCTURED_PROVIDER_ERROR_CODES = new Set([
  "RATE_LIMITED",
  "QUOTA_EXHAUSTED",
  "CONTENT_FILTERED",
  "TIMEOUT",
  "INVALID_RESPONSE",
  "NO_IMAGE_ARTIFACT",
  "PROVIDER_ERROR",
]);

export interface McpErrorEnvelope {
  ok: false;
  code: string;
  tool?: string;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

function allowedValuesForIssue(issue: z.ZodIssue): string[] | undefined {
  if ("options" in issue && Array.isArray(issue.options)) return issue.options.map(String);
  if ("values" in issue && Array.isArray(issue.values)) return issue.values.map(String);
  if (issue.code === "invalid_literal") return [String(issue.expected)];
  return undefined;
}

export function formatMcpErrorEnvelope(error: unknown, tool?: string): McpErrorEnvelope {
  const toolContext = tool !== undefined ? { tool } : {};
  if (error instanceof z.ZodError) {
    const issues = error.issues.slice(0, 8).map((issue) => {
      const { path, code, message } = issue;
      const allowedValues = allowedValuesForIssue(issue);
      return {
        path,
        code,
        message,
        ...(code === "invalid_type" && { expected: issue.expected, received: issue.received }),
        ...(allowedValues && { allowedValues }),
      };
    });
    // Preserve the original Zod message for type mismatches at array indices only.
    const primary =
      issues.find((issue) => issue.allowedValues?.length) ??
      issues.find(
        ({ code, path }) =>
          code !== "invalid_type" ||
          path.length === 0 ||
          path.some((key) => typeof key === "string"),
      );
    const field = primary?.path.join(".") || "input";
    let message = primary ? `${field}: ${primary.message}` : error.message;
    if (primary?.allowedValues?.length) {
      // Avoid listing the same options twice in Zod's default messages.
      const reason = primary.message.replace(/(?:\. Expected |, expected ).*$/, ".");
      message = `${field}: ${reason} Allowed values: ${primary.allowedValues.join(", ")}`;
    }
    return {
      ok: false,
      code: "validation_error",
      ...toolContext,
      message,
      ...(primary?.allowedValues?.length && {
        hint: "Use one of the allowed values listed for each field in details.issues and retry.",
      }),
      details: { issues },
    };
  }
  const name = error instanceof Error ? error.name : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const context = { ...toolContext, message };

  if (error instanceof WorkflowNodeEnableApprovalError) {
    return {
      ok: false,
      code: error.code,
      ...context,
      hint: "Ask the user for explicit approval, then retry with userApprovedEnableToggle=true and approvalNote.",
      details: { pendingApproval: error.pendingApproval },
    };
  }
  if (error instanceof ResourceEnableApprovalError) {
    return {
      ok: false,
      code: error.code,
      ...context,
      hint: "Ask the user for explicit approval, then retry with userApprovedEnableToggle=true and approvalNote.",
      details: { pendingApproval: error.pendingApproval },
    };
  }
  if (error instanceof DomainResourceEnableApprovalError) {
    return {
      ok: false,
      code: error.code,
      ...context,
      hint: "Ask the user for explicit approval, then retry with approveEnable=true (or userApprovedEnableToggle=true with approvalNote).",
      details: { pendingApproval: error.pendingApprovals },
    };
  }
  if (error instanceof ResourceFallbackExhaustedError) {
    return {
      ok: false,
      code: error.code,
      ...context,
      hint: buildApprovalRequiredHint(error.category, error.approvalCandidates),
      details: {
        category: error.category,
        approvalRequired: true,
        attemptedEnabled: error.attemptedEnabled,
        approvalCandidates: error.approvalCandidates,
      },
    };
  }
  if (error instanceof ResourceDisabledError) {
    return {
      ok: false,
      code: error.code,
      ...context,
      hint: buildApprovalRequiredHint(error.category, error.approvalCandidates),
      details: {
        category: error.category,
        resourceId: error.resourceId,
        approvalRequired: true,
        ...(error.approvalCandidates?.length
          ? { approvalCandidates: error.approvalCandidates }
          : {}),
      },
    };
  }
  if (error instanceof ExpertSlotConcurrencyError) {
    return {
      ok: false,
      code: "EXPERT_SLOT_BUSY",
      ...context,
      hint: "Director and Visual Reviewer are single-instance slots (maxConcurrency=1). Wait for the active run to finish.",
    };
  }
  if (
    error instanceof Error &&
    "code" in error &&
    (error as { code?: unknown }).code === "ANCHOR_REQUIRED_NO_SILENT_T2V"
  ) {
    const anchorErr = error as Error & {
      code: string;
      shotId?: string;
      requestedMode?: string;
      visualBibleLocked?: boolean;
      suggestedActions?: string[];
    };
    return {
      ok: false,
      code: anchorErr.code,
      ...context,
      hint:
        anchorErr.suggestedActions?.[0] ??
        "Generate or import a 'first_frame' anchor inheriting VisualBibleLock, switch to 'code_motion' pure procedural rendering, or request explicit user approval before enabling another provider.",
      details: {
        ...(anchorErr.shotId ? { shotId: anchorErr.shotId } : {}),
        ...(anchorErr.requestedMode ? { requestedMode: anchorErr.requestedMode } : {}),
        visualBibleLocked: anchorErr.visualBibleLocked === true,
        ...(anchorErr.suggestedActions?.length
          ? { suggestedActions: anchorErr.suggestedActions }
          : {}),
      },
    };
  }
  if (
    error instanceof Error &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string" &&
    STRUCTURED_PROVIDER_ERROR_CODES.has((error as { code: string }).code)
  ) {
    const providerErr = error as Error & {
      code: string;
      providerId?: string;
      retryAfterSec?: number;
      degradeHint?: string;
      statusCode?: number;
    };
    return {
      ok: false,
      code: providerErr.code,
      ...context,
      ...(providerErr.degradeHint ? { hint: providerErr.degradeHint } : {}),
      details: {
        ...(providerErr.providerId ? { providerId: providerErr.providerId } : {}),
        ...(providerErr.retryAfterSec !== undefined
          ? { retryAfterSec: providerErr.retryAfterSec }
          : {}),
        ...(providerErr.statusCode !== undefined ? { statusCode: providerErr.statusCode } : {}),
      },
    };
  }
  if (error instanceof PlatformNotFoundError) return { ok: false, code: "not_found", ...context };
  if (error instanceof PlatformScopeError || name === "ScopeViolationError") {
    return { ok: false, code: "scope_violation", ...context };
  }
  if (name === "PathSecurityError")
    return { ok: false, code: "path_security_violation", ...context };
  if (
    error instanceof PlatformRevisionConflictError ||
    name === "RevisionConflictError" ||
    message.includes("Revision conflict")
  ) {
    return {
      ok: false,
      code: "revision_conflict",
      ...context,
      hint: "Reload the latest revision and retry with updated expectedRevision/baseRevision.",
    };
  }
  return { ok: false, code: "tool_error", ...context };
}

export function buildMcpErrorResult(error: unknown, tool?: string): CallToolResult {
  const envelope = formatMcpErrorEnvelope(error, tool);
  return { isError: true, content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }] };
}
