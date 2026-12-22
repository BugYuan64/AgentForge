import { RoleExecutorRegistry } from "../executorPlugin.js";
import { agyCliExecutorPlugin, agyModelHasEmbeddedEffort } from "./agyCli.js";
import { builtinApiExecutorPlugin } from "./builtinApi.js";
import { claudeCliExecutorPlugin } from "./claudeCli.js";
import { codexCliExecutorPlugin } from "./codexCli.js";
import { deterministicLocalExecutorPlugin } from "./deterministicLocal.js";
import { geminiCliExecutorPlugin } from "./geminiCli.js";

export {
  agyCliExecutorPlugin,
  agyModelHasEmbeddedEffort,
  builtinApiExecutorPlugin,
  claudeCliExecutorPlugin,
  codexCliExecutorPlugin,
  deterministicLocalExecutorPlugin,
  geminiCliExecutorPlugin,
};

export function createDefaultRoleExecutorRegistry(): RoleExecutorRegistry {
  return new RoleExecutorRegistry()
    .register(codexCliExecutorPlugin)
    .register(agyCliExecutorPlugin)
    .register(claudeCliExecutorPlugin)
    .register(geminiCliExecutorPlugin)
    .register(builtinApiExecutorPlugin)
    .register(deterministicLocalExecutorPlugin);
}

export const defaultRoleExecutorRegistry = createDefaultRoleExecutorRegistry();
