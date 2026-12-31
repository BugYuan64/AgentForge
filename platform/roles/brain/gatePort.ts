import {
  type BrainGatePort,
  type BuiltinPlatformRoleId,
  type CreationModeGateInput,
  type CreationModeGateResult,
  type DeliverableAcceptanceCheckInput,
  type DeliverableAcceptanceCheckResult,
  type EnableApprovalCheckInput,
  type EnableApprovalCheckResult,
  type ProposalGateCheckInput,
  type ProposalGateCheckResult,
  type RoleDispatchGateInput,
  type RoleDispatchGateResult,
  type RoleProvenanceEntry,
  RoleProvenanceEntrySchema,
  type RoleProvenanceSummary,
  RoleProvenanceSummarySchema,
} from "../../contracts/roles.js";
import { CREATION_MODE_ADVISORY } from "../../contracts/workflowNode.js";

export class DefaultBrainGatePort implements BrainGatePort {
  readonly role = "brain";

  evaluateProposalGate(input: ProposalGateCheckInput): ProposalGateCheckResult {
    const { approvalMode, availableOptionIds, selectedOptionId } = input;
    if (approvalMode === "waived_by_user") {
      return { status: "waived_by_user", message: "The user waived proposal selection." };
    }
    if (selectedOptionId === undefined) {
      return {
        status: "awaiting_user_selection",
        message: "Wait for the user to select a proposal option.",
      };
    }
    const selection = selectedOptionId.toLowerCase();
    if (
      availableOptionIds?.length &&
      !availableOptionIds.some((optionId) => optionId.toLowerCase() === selection)
    ) {
      return {
        status: "invalid_selection",
        message: `Proposal option '${selectedOptionId}' is unavailable.`,
      };
    }
    return {
      status: "approved",
      selectedOptionId,
      message: `The user selected proposal option '${selectedOptionId}'.`,
    };
  }

  evaluateCreationMode(input: CreationModeGateInput): CreationModeGateResult {
    const { creationMode } = input;
    if (creationMode === undefined) {
      return {
        resolved: false,
        requiresDecisionGatePause: false,
        advisory: CREATION_MODE_ADVISORY,
      };
    }
    return {
      resolved: true,
      creationMode,
      requiresDecisionGatePause: creationMode === "guided_debug",
    };
  }

  evaluateEnableApproval(input: EnableApprovalCheckInput): EnableApprovalCheckResult {
    if (input.changes.length === 0) return { approved: true, pendingApproval: [] };

    const approvalNote = input.approvalNote?.trim();
    if (input.userApprovedEnableToggle === true && approvalNote) {
      return { approved: true, pendingApproval: [], approvalNote };
    }
    return { approved: false, pendingApproval: [...input.changes] };
  }

  evaluateDeliverableAcceptance(
    input: DeliverableAcceptanceCheckInput,
  ): DeliverableAcceptanceCheckResult {
    const blockingReasons: string[] = [];
    if (input.qcPassed === false) blockingReasons.push("Quality control failed.");
    if (input.visualReviewVerdict === "revise") {
      blockingReasons.push("Visual review requires revision.");
    }
    if (
      input.visualReviewVerdict === "needs_brain_visual_review" &&
      !input.brainExplicitlyApproved
    ) {
      blockingReasons.push("Visual review requires explicit brain approval.");
    }
    if (!input.artifactSha256?.trim()) blockingReasons.push("Artifact SHA-256 is missing.");
    return { acceptable: blockingReasons.length === 0, blockingReasons };
  }

  evaluateRoleDispatchGate(input: RoleDispatchGateInput): RoleDispatchGateResult {
    const recordedAt = input.recordedAt ?? new Date().toISOString();
    const roleInstance = input.roleInstance?.trim() || undefined;
    const executorId = input.executorId?.trim() || undefined;
    const model = input.model?.trim() || undefined;
    const runId = input.runId?.trim() || undefined;
    const bypassReason = input.bypassReason?.trim() || undefined;
    const failedRunId = input.failedRunId?.trim() || undefined;

    if (input.usedPlatformRole) {
      const provenance = RoleProvenanceEntrySchema.parse({
        role: input.role,
        ...(roleInstance ? { roleInstance } : {}),
        action: input.action,
        authoredBy: "platform_role",
        ...(input.outcome ? { outcome: input.outcome } : {}),
        ...(executorId ? { executorId } : {}),
        ...(model ? { model } : {}),
        ...(runId ? { runId } : {}),
        bypassSeverity: "none",
        recordedAt,
      });
      return {
        allowed: true,
        bypassed: false,
        severity: "none",
        downgradesDeliveryReport: false,
        provenance,
      };
    }

    const readyExecutors = input.readyExecutorIds.map((id) => id.trim()).filter(Boolean);
    if (!input.roleEnabled || readyExecutors.length === 0) {
      const provenance = RoleProvenanceEntrySchema.parse({
        role: input.role,
        ...(roleInstance ? { roleInstance } : {}),
        action: input.action,
        authoredBy: "external_brain",
        ...(executorId ? { executorId } : {}),
        ...(model ? { model } : {}),
        ...(bypassReason ? { bypassReason } : {}),
        bypassSeverity: "none",
        recordedAt,
      });
      return {
        allowed: true,
        bypassed: false,
        severity: "none",
        downgradesDeliveryReport: false,
        provenance,
      };
    }

    let verification:
      | ReturnType<NonNullable<RoleDispatchGateInput["verifyFailedRunId"]>>
      | undefined;
    if (failedRunId) {
      if (input.verifyFailedRunId) {
        verification = input.verifyFailedRunId(failedRunId, {
          projectId: input.projectId,
          role: input.role,
          roleInstance,
        });
      } else if (input.requireVerifiedFailedRun === true) {
        verification = { ok: false, reason: "Failed run verification callback is required." };
      }
    }
    const verificationFailed =
      verification === false || (typeof verification === "object" && !verification.ok);

    if (bypassReason && failedRunId && !verificationFailed) {
      const provenance = RoleProvenanceEntrySchema.parse({
        role: input.role,
        ...(roleInstance ? { roleInstance } : {}),
        action: input.action,
        authoredBy: "external_brain_fallback",
        ...(executorId ? { executorId } : {}),
        ...(model ? { model } : {}),
        failedRunId,
        bypassReason,
        bypassSeverity: "justified_fallback",
        recordedAt,
      });
      return {
        allowed: true,
        bypassed: true,
        severity: "justified_fallback",
        downgradesDeliveryReport: false,
        advisory: `[ROLE_FALLBACK_RECORDED] External Brain fell back on '${input.action}' after failed platform '${input.role}' run '${failedRunId}' (reason: ${bypassReason}).`,
        provenance,
      };
    }

    const verificationReason =
      typeof verification === "object" ? verification.reason?.trim() : undefined;
    const bypassExplanation = verificationFailed
      ? `with failedRunId '${failedRunId}' that could not be verified as a failed run for the matching project and role${verificationReason ? ` (${verificationReason})` : ""}`
      : "without a recorded failed platform run (both failedRunId and bypassReason are required for justified fallback)";
    const provenance = RoleProvenanceEntrySchema.parse({
      role: input.role,
      ...(roleInstance ? { roleInstance } : {}),
      action: input.action,
      authoredBy: "external_brain",
      ...(executorId ? { executorId } : {}),
      ...(model ? { model } : {}),
      ...(failedRunId ? { failedRunId } : {}),
      ...(bypassReason ? { bypassReason } : {}),
      bypassSeverity: "unjustified_bypass",
      recordedAt,
    });
    return {
      allowed: true,
      bypassed: true,
      severity: "unjustified_bypass",
      downgradesDeliveryReport: true,
      advisory: `[ROLE_BYPASS_WARNING] Platform role '${input.role}' is enabled with ready executor(s) [${readyExecutors.join(", ")}], but '${input.action}' was authored directly by External Brain ${bypassExplanation}. Soft gate allowed execution, and the delivery report will be downgraded with a red-flag warning.`,
      provenance,
    };
  }

  summarizeRoleProvenance(entries: readonly RoleProvenanceEntry[]): RoleProvenanceSummary {
    const normalized = entries.map((entry) => RoleProvenanceEntrySchema.parse(entry));
    let platformRoleCount = 0;
    let failedPlatformRoleCount = 0;
    let justifiedFallbackCount = 0;
    let unjustifiedBypassCount = 0;
    const bypassedRoleSet = new Set<BuiltinPlatformRoleId>();

    for (const entry of normalized) {
      if (entry.authoredBy === "platform_role") {
        platformRoleCount += 1;
        if (
          entry.outcome === "failed" ||
          entry.outcome === "timed_out" ||
          entry.outcome === "cancelled"
        ) {
          failedPlatformRoleCount += 1;
        }
      } else if (entry.bypassSeverity === "justified_fallback") {
        justifiedFallbackCount += 1;
      } else if (entry.bypassSeverity === "unjustified_bypass") {
        unjustifiedBypassCount += 1;
        bypassedRoleSet.add(entry.role);
      }
    }

    const bypassedRoles = [...bypassedRoleSet];
    const downgraded = unjustifiedBypassCount > 0;
    const warningBanner = downgraded
      ? `ROLE BYPASS DETECTED: External Brain bypassed enabled platform role(s) [${bypassedRoles.join(", ")}] without a recorded failed platform run fallback (${unjustifiedBypassCount} unjustified bypass event(s)). Delivery report is soft-downgraded.`
      : undefined;

    return RoleProvenanceSummarySchema.parse({
      totalEntries: normalized.length,
      platformRoleCount,
      failedPlatformRoleCount,
      justifiedFallbackCount,
      unjustifiedBypassCount,
      bypassedRoles,
      downgraded,
      ...(warningBanner ? { warningBanner } : {}),
      entries: normalized,
    });
  }
}

export interface FailedRunVerifierOptions {
  domain: string;
  projectId?: string;
  jobManager?: {
    getJob(jobId: string):
      | {
          projectId?: string;
          domain?: string;
          role?: string;
          status?: string;
        }
      | undefined;
  };
  loadProvenance?: () => readonly RoleProvenanceEntry[];
}

function matchesJobRole(
  jobRole: string | undefined,
  targetRole: string,
  roleInstance?: string,
): boolean {
  if (!jobRole) return false;
  if (jobRole === targetRole || (Boolean(roleInstance) && jobRole === roleInstance)) {
    return true;
  }
  if (targetRole === "visual_reviewer") {
    return /(?:^|_)(?:critic|reviewer|visual_reviewer)$/.test(jobRole);
  }
  if (targetRole === "director") {
    return (
      !/(?:^|_)(?:coder|filler|world_architect|critic|reviewer|worker)$/.test(jobRole) &&
      /(?:^|_)(?:director|ideator|storyboard_architect|designer|lead)$/.test(jobRole)
    );
  }
  if (targetRole === "worker") {
    return /(?:^|_)(?:coder|filler|world_architect|worker)$/.test(jobRole);
  }
  return false;
}

export function createFailedRunVerifier(
  options: FailedRunVerifierOptions,
): NonNullable<RoleDispatchGateInput["verifyFailedRunId"]> {
  const isFailureState = (value?: string) =>
    value === "failed" || value === "timed_out" || value === "cancelled";

  return (failedRunId, context) => {
    const id = failedRunId.trim();
    const targetProjectId = context.projectId ?? options.projectId;
    if (!id || !/^[\w-][\w.-]*$/.test(id)) {
      return { ok: false, reason: "Invalid failedRunId format." };
    }
    let entries: readonly RoleProvenanceEntry[] = [];
    if (options.loadProvenance) {
      try {
        entries = options.loadProvenance();
      } catch {
        return { ok: false, reason: "Failed run provenance could not be loaded." };
      }
      if (
        entries.some(
          (entry) =>
            entry.authoredBy === "external_brain_fallback" &&
            entry.bypassSeverity === "justified_fallback" &&
            entry.failedRunId === id,
        )
      ) {
        return {
          ok: false,
          reason: "failedRunId has already been consumed by a prior justified fallback.",
        };
      }
    }
    if (options.jobManager) {
      try {
        const job = options.jobManager.getJob(id);
        if (
          job &&
          job.domain === options.domain &&
          (!targetProjectId || job.projectId === targetProjectId) &&
          matchesJobRole(job.role, context.role, context.roleInstance) &&
          isFailureState(job.status)
        ) {
          return true;
        }
      } catch {
        // Invalid or inaccessible job record falls through to provenance check.
      }
    }
    const matched = entries.some(
      (entry) =>
        entry.authoredBy === "platform_role" &&
        entry.runId === id &&
        entry.role === context.role &&
        (!entry.roleInstance ||
          !context.roleInstance ||
          entry.roleInstance === context.roleInstance) &&
        isFailureState(entry.outcome),
    );
    if (matched) return true;
    return {
      ok: false,
      reason: "No matching failed/timed_out platform run found for project and role.",
    };
  };
}

export const defaultBrainGatePort = new DefaultBrainGatePort();
