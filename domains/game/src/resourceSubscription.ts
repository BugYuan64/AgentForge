import {
  type DomainResourceSubscription,
  RESOURCE_CATEGORY_TAGS,
} from "../../../platform/resources/contracts.js";
import { defaultDomainSubscriptionRegistry } from "../../../platform/resources/registry.js";

export const GAME_DOMAIN_RESOURCES: DomainResourceSubscription = {
  domain: "game",
  selectors: [
    { allTags: [RESOURCE_CATEGORY_TAGS.game_tool] },
    { allTags: [RESOURCE_CATEGORY_TAGS.asset_pack], anyTags: ["domain:game", "domain:shared"] },
    {
      allTags: [RESOURCE_CATEGORY_TAGS.browser_capture],
      anyTags: ["capability:browser_runtime"],
    },
    {
      allTags: [RESOURCE_CATEGORY_TAGS.media_tool],
      anyTags: ["capability:transcode", "capability:media_probe"],
    },
  ],
};

defaultDomainSubscriptionRegistry.register(GAME_DOMAIN_RESOURCES, { replace: true });
