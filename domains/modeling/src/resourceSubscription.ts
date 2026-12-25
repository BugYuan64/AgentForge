import {
  type DomainResourceSubscription,
  RESOURCE_CATEGORY_TAGS,
} from "../../../platform/resources/contracts.js";
import { defaultDomainSubscriptionRegistry } from "../../../platform/resources/registry.js";

export const MODELING_DOMAIN_RESOURCES: DomainResourceSubscription = {
  domain: "modeling",
  selectors: [
    { allTags: [RESOURCE_CATEGORY_TAGS.modeling_tool] },
    { anyTags: ["capability:transcode", "capability:media_probe"] },
    {
      allTags: [RESOURCE_CATEGORY_TAGS.asset_pack],
      anyTags: ["domain:modeling", "domain:shared"],
    },
    { allTags: [RESOURCE_CATEGORY_TAGS.role_executor] },
  ],
};

defaultDomainSubscriptionRegistry.register(MODELING_DOMAIN_RESOURCES, { replace: true });
