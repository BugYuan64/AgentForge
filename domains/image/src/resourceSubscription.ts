import {
  type DomainResourceSubscription,
  RESOURCE_CATEGORY_TAGS,
} from "../../../platform/resources/contracts.js";
import { defaultDomainSubscriptionRegistry } from "../../../platform/resources/registry.js";

export const IMAGE_DOMAIN_RESOURCES: DomainResourceSubscription = {
  domain: "image",
  selectors: [
    { allTags: [RESOURCE_CATEGORY_TAGS.image_provider] },
    {
      anyTags: [
        "capability:browser_runtime",
        "capability:crop_resize",
        "capability:matte_cutout",
        "capability:media_probe",
      ],
    },
    { allTags: [RESOURCE_CATEGORY_TAGS.asset_pack], anyTags: ["domain:image", "domain:shared"] },
    {
      allTags: [RESOURCE_CATEGORY_TAGS.compute_backend, "capability:remote_gpu"],
      anyTags: ["domain:image", "domain:shared"],
    },
  ],
  computeSelectors: [
    {
      allTags: [RESOURCE_CATEGORY_TAGS.compute_backend],
      anyTags: ["domain:image", "domain:shared"],
    },
  ],
};

defaultDomainSubscriptionRegistry.register(IMAGE_DOMAIN_RESOURCES, { replace: true });
