import { RoleExecutorRegistry } from "../plugin.js";
import {
  agyCliExecutorPlugin,
  agyModelHasEmbeddedEffort,
  parseAgyTerminalResult,
} from "./agyCli.js";
import { builtinApiExecutorPlugin, resolveWorkerApiCredentials } from "./builtinApi.js";
import { claudeCliExecutorPlugin } from "./claudeCli.js";
import { codexCliExecutorPlugin } from "./codexCli.js";
import { deterministicLocalExecutorPlugin } from "./deterministicLocal.js";

export {
  agyCliExecutorPlugin,
  agyModelHasEmbeddedEffort,
  builtinApiExecutorPlugin,
  claudeCliExecutorPlugin,
  codexCliExecutorPlugin,
  deterministicLocalExecutorPlugin,
  parseAgyTerminalResult,
  resolveWorkerApiCredentials,
};

export function createDefaultRoleExecutorRegistry(): RoleExecutorRegistry {
  return new RoleExecutorRegistry()
    .register(codexCliExecutorPlugin)
    .register(agyCliExecutorPlugin)
    .register(claudeCliExecutorPlugin)
    .register(builtinApiExecutorPlugin)
    .register(deterministicLocalExecutorPlugin);
}

export const defaultRoleExecutorRegistry = createDefaultRoleExecutorRegistry();
