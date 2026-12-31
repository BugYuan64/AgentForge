import {
  type DomainResourceSubscription,
  RESOURCE_CATEGORY_TAGS,
} from "../../../platform/resources/contracts.js";
import { defaultDomainSubscriptionRegistry } from "../../../platform/resources/registry.js";

export const MODELING_DOMAIN_RESOURCES: DomainResourceSubscription = {
  domain: "modeling",
  selectors: [
    { allTags: [RESOURCE_CATEGORY_TAGS.modeling_tool] },
    { anyTags: ["capability:transcode", "capability:media_probe", "capability:browser_runtime"] },
    {
      allTags: [RESOURCE_CATEGORY_TAGS.asset_pack],
      anyTags: ["domain:modeling", "domain:shared"],
    },
    {
      allTags: [RESOURCE_CATEGORY_TAGS.compute_backend, "capability:remote_gpu"],
      anyTags: ["domain:modeling", "domain:shared"],
    },
  ],
  computeSelectors: [
    {
      allTags: [RESOURCE_CATEGORY_TAGS.compute_backend],
      anyTags: ["domain:modeling", "domain:shared"],
    },
  ],
};

defaultDomainSubscriptionRegistry.register(MODELING_DOMAIN_RESOURCES, { replace: true });
