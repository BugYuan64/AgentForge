import type { ResourceAdapterPlugin } from "../../platform/resources/contracts.js";
import {
  defaultResourcePluginRegistry,
  type ResourcePluginRegistry,
} from "../../platform/resources/registry.js";
import { CORE_RESOURCE_ADAPTERS } from "./plugins/coreAdapters.js";
import { PROVIDER_AND_EXECUTOR_ADAPTERS } from "./plugins/providerAndExecutorAdapters.js";
import { registerBuiltinResourceCards } from "./resourceCardCatalog.js";

export * from "./catalogDefaults.js";
export * from "./drivers/imagemagickDriver.js";
export * from "./drivers/matteCutoutDriver.js";
export * from "./imageProviders/index.js";
export * from "./plugins/coreAdapters.js";
export * from "./plugins/providerAndExecutorAdapters.js";
export * from "./resourceCardCatalog.js";

export const BUILTIN_RESOURCE_ADAPTERS: readonly ResourceAdapterPlugin[] = [
  ...CORE_RESOURCE_ADAPTERS,
  ...PROVIDER_AND_EXECUTOR_ADAPTERS,
];

export function registerBuiltinResourceAdapters(
  registry: ResourcePluginRegistry = defaultResourcePluginRegistry,
): void {
  for (const adapter of BUILTIN_RESOURCE_ADAPTERS) {
    registry.register(adapter, { replace: true });
  }
}

registerBuiltinResourceAdapters();
registerBuiltinResourceCards();
