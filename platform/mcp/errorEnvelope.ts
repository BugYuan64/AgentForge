import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ResourceDisabledError } from "../config/runtimeContext.js";
import { WorkflowNodeEnableApprovalError } from "../contracts/workflowNode.js";
import { PlatformNotFoundError, PlatformRevisionConflictError } from "../core/store.js";
import { PlatformScopeError } from "./policy.js";

export interface McpErrorEnvelope {
  ok: false;
  code: string;
  tool?: string;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

export function formatMcpErrorEnvelope(error: unknown, tool?: string): McpErrorEnvelope {
  const name = error instanceof Error ? error.name : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const context = { ...(tool !== undefined && { tool }), message };

  if (error instanceof WorkflowNodeEnableApprovalError) {
    return {
      ok: false,
      code: error.code,
      ...context,
      hint: "Ask the user for explicit approval, then retry with userApprovedEnableToggle=true and approvalNote.",
      details: { pendingApproval: error.pendingApproval },
    };
  }
  if (error instanceof ResourceDisabledError) {
    return {
      ok: false,
      code: error.code,
      ...context,
      hint: "Resource is disabled (enabled=false). Ask the user for explicit approval before enabling it.",
      details: { category: error.category, resourceId: error.resourceId },
    };
  }
  if (error instanceof PlatformNotFoundError) return { ok: false, code: "not_found", ...context };
  if (error instanceof PlatformScopeError || name === "ScopeViolationError") {
    return { ok: false, code: "scope_violation", ...context };
  }
  if (name === "PathSecurityError")
    return { ok: false, code: "path_security_violation", ...context };
  if (error instanceof z.ZodError) {
    return {
      ok: false,
      code: "validation_error",
      ...context,
      details: { issues: error.issues.slice(0, 8) },
    };
  }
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
