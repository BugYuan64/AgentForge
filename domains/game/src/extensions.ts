import { registerProposalRichnessAuditor } from "../../../platform/contracts/proposals.js";
import { registerDomainIdeationRules } from "../../../platform/orchestration/expertDispatch.js";
import {
  auditGameProposalBundleRichness,
  buildGameIdeationRules,
  registerGameRoleProfiles,
} from "./roleProfiles.js";

export { auditGameProposalBundleRichness, buildGameIdeationRules } from "./roleProfiles.js";

let registered = false;

/** Registers the game roles, Phase-1 rules, and proposal richness auditor. */
export function registerGameDomainExtensions(options: { force?: boolean } = {}): void {
  if (registered && !options.force) return;
  registerGameRoleProfiles();
  registerProposalRichnessAuditor("game", auditGameProposalBundleRichness);
  registerDomainIdeationRules("game", buildGameIdeationRules);
  registered = true;
}
