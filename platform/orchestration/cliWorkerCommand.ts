import fs from "node:fs";
import { buildAgyStdinPayload } from "../executors/builtin/agyCli.js";
import {
  agyModelHasEmbeddedEffort,
  buildAgyIsolationSettings,
  buildClaudeIsolationBundle,
  buildCodexProfileExecArgs,
  DEFAULT_CODEX_WORKER_PROFILE_BASE,
  defaultRoleExecutorRegistry,
  normalizeExecutorModel,
  parseAgyTerminalResult,
  type RoleExecutorRegistry,
  stripMarkdownJsonFence,
  syncCodexWorkerProfile,
} from "../executors/index.js";
import { PLATFORM_WORKER_TOOLS } from "../mcp/policy.js";
import type { TaskAttemptBundle } from "./bundleBuilder.js";
import type { ScheduledWorkUnit } from "./scheduler.js";

export interface CliWorkerCommandSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  passEnv?: string[];
  cwd?: string;
  profileName?: string;
  cleanup?: () => void;
  stdinPayload?: string;
  executorKind?: "codex_cli" | "claude_cli" | "agy_cli" | (string & {});
  allowedMcpIds?: string[];
}

export type CliWorkerCommandResolver = (input: {
  unit: ScheduledWorkUnit;
  bundle: TaskAttemptBundle;
}) => CliWorkerCommandSpec | undefined;

export function validateCliWorkerCommand(value: unknown): asserts value is CliWorkerCommandSpec {
  const spec = value as Partial<CliWorkerCommandSpec> | null | undefined;
  if (
    typeof spec?.command !== "string" ||
    !spec.command.trim() ||
    !Array.isArray(spec.args) ||
    spec.args.some((arg) => typeof arg !== "string") ||
    (spec.cwd !== undefined && (typeof spec.cwd !== "string" || !spec.cwd.trim())) ||
    (spec.passEnv !== undefined &&
      (!Array.isArray(spec.passEnv) || spec.passEnv.some((key) => typeof key !== "string"))) ||
    (spec.env !== undefined &&
      (!spec.env ||
        typeof spec.env !== "object" ||
        Array.isArray(spec.env) ||
        Object.values(spec.env).some((entry) => typeof entry !== "string")))
  ) {
    throw new Error("Invalid CLI worker command. Expected a non-empty command and string args");
  }
}

export function buildDefaultCliWorkerCommand(
  unit: ScheduledWorkUnit,
  bundle: TaskAttemptBundle,
  registry: RoleExecutorRegistry = defaultRoleExecutorRegistry,
): CliWorkerCommandSpec {
  const { executorId = unit.executorId, model: rawModel, effort } = unit.task.executorPolicy;
  const model = normalizeExecutorModel(rawModel);

  const readBundledMcps = () => {
    const { mcpServers } = JSON.parse(fs.readFileSync(bundle.mcpConfigPath, "utf8")) as {
      mcpServers?: { videocreator?: { command: string; args: string[]; cwd?: string } };
    };
    const allowedMcps: NonNullable<Parameters<typeof syncCodexWorkerProfile>[0]>["allowedMcps"] =
      [];
    if (mcpServers?.videocreator) {
      const { command, args, cwd } = mcpServers.videocreator;
      allowedMcps.push({
        id: "videocreator_worker",
        transport: "stdio",
        command,
        args,
        cwd,
        approvedTools: [...PLATFORM_WORKER_TOOLS],
      });
    }
    // Narrow exception #2: explicitly whitelisted single-purpose deterministic companion MCPs.
    const rawCompanions = unit.task.parameters.companionMcps;
    if (Array.isArray(rawCompanions)) {
      for (const entry of rawCompanions) {
        if (!entry || typeof entry !== "object") continue;
        const item = entry as Record<string, unknown>;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        const transport = item.transport === "http" ? "http" : "stdio";
        if (!id || id === "videocreator" || id === "videocreator_worker") continue;
        if (transport === "http" && typeof item.url === "string" && item.url.trim()) {
          allowedMcps.push({
            id,
            transport: "http",
            url: item.url.trim(),
            approvedTools: Array.isArray(item.approvedTools)
              ? item.approvedTools.filter((t): t is string => typeof t === "string")
              : [],
          });
        } else if (
          transport === "stdio" &&
          typeof item.command === "string" &&
          item.command.trim()
        ) {
          allowedMcps.push({
            id,
            transport: "stdio",
            command: item.command.trim(),
            args: Array.isArray(item.args)
              ? item.args.filter((a): a is string => typeof a === "string")
              : [],
            cwd: typeof item.cwd === "string" ? item.cwd : undefined,
            approvedTools: Array.isArray(item.approvedTools)
              ? item.approvedTools.filter((t): t is string => typeof t === "string")
              : [],
          });
        }
      }
    }
    return { mcpServers, allowedMcps };
  };

  switch (executorId) {
    case "codex":
    case "codex-cli": {
      const { allowedMcps } = readBundledMcps();
      const profile = syncCodexWorkerProfile({
        profileBaseName: DEFAULT_CODEX_WORKER_PROFILE_BASE,
        memories: false,
        omitSkillDescriptions: true,
        approvalPolicy: "never",
        allowedMcps,
      });
      return {
        command: "codex",
        cwd: bundle.workDir,
        profileName: profile.profileName,
        cleanup: profile.cleanup,
        executorKind: "codex_cli",
        allowedMcpIds: Object.values(profile.effectiveMcpIds),
        args: buildCodexProfileExecArgs({
          workDir: bundle.workDir,
          profileName: profile.profileName,
          sandbox: "workspace-write",
          model,
          effort,
        }),
      };
    }
    case "claude":
    case "claude-cli": {
      const { mcpServers, allowedMcps } = readBundledMcps();
      const hasVc = Boolean(mcpServers?.videocreator);
      const claudeMcps = allowedMcps.map((entry) =>
        entry.id === "videocreator_worker" ? { ...entry, id: "videocreator" } : entry,
      );
      const claudeBundle = buildClaudeIsolationBundle(
        {
          model,
          effort,
          allowedMcps: claudeMcps,
        },
        bundle.workDir,
        {
          disableBuiltins: true,
          allowedTools: hasVc
            ? PLATFORM_WORKER_TOOLS.map((name) => `mcp__videocreator__${name}`)
            : [],
        },
      );
      return {
        command: "claude",
        cwd: bundle.workDir,
        executorKind: "claude_cli",
        allowedMcpIds: claudeBundle.allowedMcpIds,
        args: claudeBundle.args,
      };
    }
    case "agy":
    case "agy-cli": {
      const sandbox = "workspace-write";
      const agy = buildAgyIsolationSettings(
        { model, effort, sandbox },
        { modelHasEmbeddedEffort: agyModelHasEmbeddedEffort(model) },
      );
      const contract = fs.existsSync(bundle.contractPath)
        ? fs.readFileSync(bundle.contractPath, "utf8")
        : `Complete task ${unit.task.id}: ${unit.task.objective}`;
      const content = [
        "Follow the task contract below. Use file tools within this isolated workspace to stage outputs. MCP and command tools are disabled.",
        `Respond with a single JSON object matching WorkerSubmissionSchema: {"attemptId":${JSON.stringify(unit.attempt.attemptId)},"taskId":${JSON.stringify(unit.task.id)},"summary":"...","outputs":[],"patches":[],"selfChecks":[]}.`,
        "",
        contract,
      ].join("\n");
      return {
        command: "agy",
        cwd: bundle.workDir,
        env: { VIDEOCREATOR_AGY_CHILD: "1" },
        executorKind: "agy_cli",
        allowedMcpIds: [],
        stdinPayload: buildAgyStdinPayload(content, undefined, sandbox, bundle.workDir),
        args: agy.args,
      };
    }
    default: {
      const customKind = executorId.replaceAll("-", "_");
      const plugin = registry.get(executorId) ?? registry.get(customKind);
      if (plugin?.prepareCliLaunch) {
        const { allowedMcps } = readBundledMcps();
        const maybePrepared = plugin.prepareCliLaunch({
          executorId,
          def: { id: executorId, kind: plugin.kind, model, effort },
          workDir: bundle.workDir,
          prompt: fs.existsSync(bundle.contractPath)
            ? fs.readFileSync(bundle.contractPath, "utf8")
            : `Complete task ${unit.task.id}: ${unit.task.objective}`,
          sandbox: "workspace-write",
          model,
          effort,
          allowedMcps,
          mcpConfigPath: bundle.mcpConfigPath,
        });
        if (!(maybePrepared instanceof Promise)) {
          return {
            command: maybePrepared.binary,
            args: maybePrepared.args,
            cwd: bundle.workDir,
            env: maybePrepared.env,
            passEnv: maybePrepared.passEnv,
            profileName: maybePrepared.profileName,
            cleanup: maybePrepared.cleanup,
            stdinPayload: maybePrepared.stdin,
            executorKind: plugin.kind,
            allowedMcpIds: maybePrepared.allowedMcpIds,
          };
        }
      }
      throw new Error(`No CLI worker command configured for executor '${executorId}'`);
    }
  }
}

export function parseAgySubmission(stdout: string): unknown {
  const result = parseAgyTerminalResult(stdout);
  if (result.status !== "SUCCESS") {
    throw new Error("agy did not return a successful terminal result");
  }
  const raw = result.structured_output ?? result.response;
  return typeof raw === "string" ? JSON.parse(stripMarkdownJsonFence(raw)) : raw;
}
