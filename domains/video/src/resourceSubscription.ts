import {
  type DomainResourceSubscription,
  RESOURCE_CATEGORY_TAGS,
} from "../../../platform/resources/contracts.js";
import { defaultDomainSubscriptionRegistry } from "../../../platform/resources/registry.js";

export const VIDEO_DOMAIN_RESOURCES: DomainResourceSubscription = {
  domain: "video",
  selectors: [
    { allTags: [RESOURCE_CATEGORY_TAGS.video_provider] },
    { allTags: [RESOURCE_CATEGORY_TAGS.image_provider] },
    { allTags: [RESOURCE_CATEGORY_TAGS.browser_capture] },
    { allTags: [RESOURCE_CATEGORY_TAGS.audio_tool] },
    { allTags: [RESOURCE_CATEGORY_TAGS.media_tool] },
    { allTags: [RESOURCE_CATEGORY_TAGS.code_engine] },
    { allTags: [RESOURCE_CATEGORY_TAGS.asset_pack], anyTags: ["domain:video", "domain:shared"] },
    {
      allTags: [RESOURCE_CATEGORY_TAGS.compute_backend, "capability:remote_gpu"],
      anyTags: ["domain:video", "domain:shared"],
    },
  ],
  computeSelectors: [
    {
      allTags: [RESOURCE_CATEGORY_TAGS.compute_backend],
      anyTags: ["domain:video", "domain:shared"],
    },
  ],
};

defaultDomainSubscriptionRegistry.register(VIDEO_DOMAIN_RESOURCES, { replace: true });
