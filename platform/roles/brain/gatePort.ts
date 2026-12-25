import type {
  BrainGatePort,
  CreationModeGateInput,
  CreationModeGateResult,
  DeliverableAcceptanceCheckInput,
  DeliverableAcceptanceCheckResult,
  EnableApprovalCheckInput,
  EnableApprovalCheckResult,
  ProposalGateCheckInput,
  ProposalGateCheckResult,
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
}

export const defaultBrainGatePort = new DefaultBrainGatePort();
