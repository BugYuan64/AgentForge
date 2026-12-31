import { defaultComputeBackendRegistry } from "../../platform/resources/computeSession.js";
import type { ResourceAdapterPlugin } from "../../platform/resources/contracts.js";
import {
  defaultResourcePluginRegistry,
  type ResourcePluginRegistry,
} from "../../platform/resources/registry.js";
import { COMFYUI_HTTP_RESOURCE_ADAPTERS } from "./plugins/comfyuiHttpAdapter.js";
import { BUILTIN_COMPUTE_BACKENDS, COMPUTE_RESOURCE_ADAPTERS } from "./plugins/computeAdapters.js";
import { CORE_RESOURCE_ADAPTERS } from "./plugins/coreAdapters.js";
import { GOOGLE_FLOW_RESOURCE_ADAPTERS } from "./plugins/googleFlowAdapters.js";
import { PROVIDER_RESOURCE_ADAPTERS } from "./plugins/providerResourceAdapters.js";
import { registerBuiltinResourceCards } from "./resourceCardCatalog.js";

export * from "./catalogDefaults.js";
export * from "./drivers/imagemagickDriver.js";
export * from "./drivers/matteCutoutDriver.js";
export * from "./imageProviders/index.js";
export * from "./plugins/comfyuiHttpAdapter.js";
export * from "./plugins/computeAdapters.js";
export * from "./plugins/coreAdapters.js";
export * from "./plugins/googleFlowAdapters.js";
export * from "./plugins/providerResourceAdapters.js";
export * from "./resourceCardCatalog.js";

export const BUILTIN_RESOURCE_ADAPTERS: readonly ResourceAdapterPlugin[] = [
  ...CORE_RESOURCE_ADAPTERS,
  ...PROVIDER_RESOURCE_ADAPTERS,
  ...GOOGLE_FLOW_RESOURCE_ADAPTERS,
  ...COMPUTE_RESOURCE_ADAPTERS,
  ...COMFYUI_HTTP_RESOURCE_ADAPTERS,
];

export function registerBuiltinComputeBackends(registry = defaultComputeBackendRegistry): void {
  for (const adapter of BUILTIN_COMPUTE_BACKENDS) {
    registry.register(adapter, { replace: true });
  }
}

export function registerBuiltinResourceAdapters(
  registry: ResourcePluginRegistry = defaultResourcePluginRegistry,
): void {
  registerBuiltinComputeBackends();
  for (const adapter of BUILTIN_RESOURCE_ADAPTERS) {
    registry.register(adapter, { replace: true });
  }
}

registerBuiltinResourceAdapters();
registerBuiltinResourceCards();
