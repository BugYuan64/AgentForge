import { type ReactNode, useState } from "react";
import {
  type AssetPackPlugin,
  AssetPackPluginSchema,
  AssetPackSourceSchema,
  DiffusionProviderKindSchema,
  type DiffusionProviderPlugin,
  DiffusionProviderPluginSchema,
  EngineLibraryKindSchema,
  EngineLibraryPluginSchema,
  ExecutorEffortSchema,
  ExecutorTierSchema,
  type ExternalMcpPlugin,
  ExternalMcpPluginSchema,
  type PluginProbeItem,
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  SkillPluginSchema,
  ToolchainCategorySchema,
  ToolchainPluginSchema,
  WorkerRoleSchema,
  type WorkersPluginSection,
} from "../../../video/contracts/plugins.js";
import { api, errorMessage, type PluginRegistryDetail } from "../api.js";
import { StudioDialog } from "./StudioDialog.js";

const tabs = [
  ["brains", "外部大脑 (MCP)"],
  ["diffusionProviders", "扩散对照 (可选)"],
  ["workers", "Worker (可选)"],
  ["mcps", "外部 MCP"],
  ["skills", "Skills"],
  ["engines", "引擎库"],
  ["tools", "工具链 (FFmpeg/TTS)"],
  ["assetPacks", "资产包 (Asset Packs)"],
] as const;
type Tab = (typeof tabs)[number][0];
const builtInProviders = new Set(["external-brain-image-gen", "external-agent-import"]);
const builtInAssetPacks = new Set(["builtin-production-presets", "builtin-library-top40"]);
const envFields = ["baseUrlEnv", "apiKeyEnv", "modelEnv"] as const;
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const statuses = {
  ready: ["green", "可用"],
  optional_unconfigured: ["amber", "可选 · 未配置"],
  disabled: ["", "已禁用"],
  unavailable: ["red", "不可用"],
} as const;

// Keep incomplete text in each card's draft across tab switches and probe refreshes.
type ProviderDraft = DiffusionProviderPlugin & { templateText?: string };
type ServerDraft = ExternalMcpPlugin & { envText?: string };
type AssetPackDraft = Omit<AssetPackPlugin, "categories"> & { categories: string[] };
type RegistryDraft = Omit<PluginRegistryConfig, "diffusionProviders" | "mcps" | "assetPacks"> & {
  diffusionProviders: ProviderDraft[];
  mcps: ServerDraft[];
  assetPacks: AssetPackDraft[];
};

// Match credential names without rejecting common options like max_tokens or TOKENIZERS_PARALLELISM.
const secretName =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|token|secret|password|passwd|authorization|credentials?|cookie|(?:^|_)(?:pwd|auth|bearer))$/i;
const secretValue =
  /\b(?:sk-|gh[pousr]_|github_pat_|Bearer\s+)|-----BEGIN [\w ]*PRIVATE KEY-----|:\/\/[^/\s]+@|[?&](?:key|api[_-]?key|token|access_token|password|secret)=/i;

function invalidEnvName(name?: string) {
  return !!name && (!envName.test(name) || secretValue.test(name));
}

function containsSecret(value: unknown): boolean {
  if (typeof value === "string") return secretValue.test(value);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => secretName.test(key) || containsSecret(item));
}

function parseTemplate(text: string, name: string) {
  if (!text.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${name} 的参数模板 mcpArgsTemplate 必须是有效的 JSON 对象。`);
  }
  const result = DiffusionProviderPluginSchema.shape.mcpArgsTemplate.safeParse(parsed);
  if (!result.success) throw new Error(`${name} 的参数模板 mcpArgsTemplate 必须是 JSON 对象。`);
  return result.data;
}

function parseEnv(text: string, name: string) {
  const env = new Map<string, string>();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const separator = line.indexOf("=");
    const key = line.slice(0, separator).trim();
    if (separator < 1 || !envName.test(key) || key === "__proto__" || env.has(key)) {
      throw new Error(`${name} 的 env 第 ${index + 1} 行应为 KEY=VALUE，变量名须合法且不能重复。`);
    }
    env.set(key, line.slice(separator + 1));
  }
  return Object.fromEntries(env);
}

function ProbeBadge({ probe }: { probe?: PluginProbeItem }) {
  if (!probe) return <span className="badge">未探测</span>;
  const [color, label] = statuses[probe.status];
  return (
    <span className={`badge ${color}`} title={`${probe.status} · ${probe.detail}`}>
      {label}
    </span>
  );
}

function textField(label: string, value: string | undefined, update: (next: string) => void) {
  return (
    <label>
      {label}
      <input value={value ?? ""} onChange={(e) => update(e.target.value)} />
    </label>
  );
}

function listField(label: string, values: string[], update: (next: string[]) => void) {
  return textField(`${label}（逗号分隔）`, values.join(","), (value) => update(value.split(",")));
}

function argsField(args: string[], update: (args: string[]) => void) {
  return (
    <label>
      参数 args（每行一个）
      <textarea
        rows={2}
        value={args.join("\n")}
        onChange={(e) => update(e.target.value ? e.target.value.split("\n") : [])}
      />
    </label>
  );
}

function cleanList(values: string[]) {
  return values.map((value) => value.trim()).filter(Boolean);
}

function WorkerSettings({
  workers,
  detail,
  update,
}: {
  workers: WorkersPluginSection;
  detail: PluginRegistryDetail;
  update: (next: WorkersPluginSection) => void;
}) {
  const ids = new Set([
    ...Object.keys(workers.executors),
    ...detail.detectedAgents.map((agent) => agent.id),
  ]);
  const probes = detail.probes.filter((probe) => probe.category === "workers");
  const runtimeById = new Map((detail.workerRuntimes ?? []).map((rt) => [rt.executorId, rt]));
  const probeById = new Map(probes.map((probe) => [probe.id, probe]));
  function patchExecutor(id: string, changes: Partial<WorkersPluginSection["executors"][string]>) {
    const current = workers.executors[id];
    if (!current) return;
    update({
      ...workers,
      executors: {
        ...workers.executors,
        [id]: { ...current, ...changes },
      },
    });
  }
  function bind(
    role: keyof NonNullable<WorkersPluginSection["slots"]>,
    field: "primary" | "fallback",
    id: string,
  ) {
    const executors = { ...workers.executors };
    const agent = detail.detectedAgents.find((entry) => entry.id === id);
    if (agent && !executors[id]) {
      executors[id] = {
        kind: agent.kind,
        binary: agent.binary,
        extraArgs: [],
        effort: "max",
        tier: "balanced",
        maxConcurrency: 2,
        capabilities: [],
        recommendedRoles: [],
        notes: "",
      };
    }
    const binding = { primary: "", timeoutSec: 180, maxRetries: 1, skills: [], mcps: [] };
    const slots = workers.slots ?? {
      director: binding,
      template_filler: binding,
      shot_coder: binding,
      visual_reviewer: binding,
    };
    update({
      ...workers,
      executors,
      slots: { ...slots, [role]: { ...slots[role], [field]: id || undefined } },
    });
  }
  return (
    <>
      <div className="section-heading">
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={workers.enabled}
            onChange={(e) => update({ ...workers, enabled: e.target.checked })}
          />
          启用可选多 Worker 编排
        </label>
        {probes.length === 0 && <ProbeBadge />}
        {probes.map((probe) => (
          <span key={probe.id}>
            {probe.id} <ProbeBadge probe={probe} />
          </span>
        ))}
      </div>
      <div className="notice">
        分级策略：<strong>思考强度默认拉满（effort = max）</strong>
        ，高难度用旗舰模型、低难度用轻量模型。 外部大脑在编排前应通过 <code>detect_agents</code> /{" "}
        <code>get_plugin_registry</code> 核对每个 Worker 的实际调用模型（<code>effectiveModel</code>
        ）。
        {detail.modelRoutingAdvisory?.warnings.map((warning) => (
          <p key={warning} className="warning-text">
            {warning}
          </p>
        ))}
      </div>
      <div className="button-row">
        {detail.detectedAgents.map((agent) => (
          <span
            key={agent.id}
            className={`badge ${agent.available ? "green" : "red"}`}
            title={`${agent.binary}${agent.defaultModel ? ` · 默认模型: ${agent.defaultModel}` : ""}`}
          >
            {agent.id} · {agent.available ? "可用" : "不可用"}
            {agent.defaultModel ? ` (${agent.defaultModel})` : ""}
          </span>
        ))}
        {!detail.detectedAgents.length && <span className="secondary">尚未检测到 Agent</span>}
      </div>
      {workers.enabled &&
        Object.entries(workers.executors).map(([id, exec]) => {
          const runtime = runtimeById.get(id);
          const probe = probeById.get(id);
          return (
            <section className="plugin-card" key={id}>
              <div className="section-heading">
                <div>
                  <strong>{id}</strong> <span className="mono secondary">{exec.kind}</span>{" "}
                  <ProbeBadge probe={probe} />
                </div>
                <span className="mono secondary">
                  实际模型: {runtime?.effectiveModel ?? exec.model ?? "继承 CLI 默认"}
                  {runtime ? ` (${runtime.effectiveModelSource})` : ""}
                </span>
              </div>
              <div className="plugin-grid">
                <label>
                  指定模型 model（留空继承 CLI 默认）
                  <input
                    value={exec.model ?? ""}
                    placeholder={runtime?.effectiveModel ?? "继承 CLI 默认"}
                    onChange={(e) => patchExecutor(id, { model: e.target.value || undefined })}
                  />
                </label>
                <label>
                  思考强度 effort（建议 max）
                  <select
                    value={exec.effort ?? ""}
                    onChange={(e) =>
                      patchExecutor(id, {
                        effort: e.target.value
                          ? ExecutorEffortSchema.parse(e.target.value)
                          : undefined,
                      })
                    }
                  >
                    <option value="">继承 CLI 默认</option>
                    {ExecutorEffortSchema.options.map((level) => (
                      <option key={level} value={level}>
                        {level}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  档位 tier
                  <select
                    value={exec.tier}
                    onChange={(e) =>
                      patchExecutor(id, { tier: ExecutorTierSchema.parse(e.target.value) })
                    }
                  >
                    {ExecutorTierSchema.options.map((tier) => (
                      <option key={tier} value={tier}>
                        {tier}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  最大并发 maxConcurrency
                  <input
                    type="number"
                    min={1}
                    max={16}
                    step={1}
                    value={exec.maxConcurrency}
                    onChange={(e) =>
                      patchExecutor(id, {
                        maxConcurrency: Math.min(16, Math.max(1, Number(e.target.value) || 1)),
                      })
                    }
                  />
                </label>
              </div>
              {runtime && runtime.availableModels.length > 0 && (
                <small className="secondary mono">
                  探测到的本地可用模型: {runtime.availableModels.join(" · ")}
                </small>
              )}
            </section>
          );
        })}
      {workers.enabled &&
        WorkerRoleSchema.options.map((role) => (
          <section className="plugin-card" key={role}>
            <h3>角色默认槽位 · {role}</h3>
            <div className="plugin-grid">
              {(["primary", "fallback"] as const).map((field) => {
                const selected = workers.slots?.[role][field] ?? "";
                return (
                  <label key={field}>
                    {field === "primary" ? "首选 primary" : "备用 fallback"}
                    <select value={selected} onChange={(e) => bind(role, field, e.target.value)}>
                      <option value="" disabled={field === "primary"}>
                        {field === "primary" ? "请选择执行器" : "无备用"}
                      </option>
                      {selected && !ids.has(selected) && (
                        <option value={selected}>{selected}（未注册）</option>
                      )}
                      {Array.from(ids, (id) => (
                        <option key={id} value={id}>
                          {id}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              })}
            </div>
          </section>
        ))}
    </>
  );
}

type PluginRegistryModalProps = {
  detail: PluginRegistryDetail;
  onClose: () => void;
  onSaved: (updated: PluginRegistryDetail) => void;
  onProbed: (updated: PluginRegistryDetail) => void;
};

export function PluginRegistryModal({
  detail,
  onClose,
  onSaved,
  onProbed,
}: PluginRegistryModalProps) {
  const [tab, setTab] = useState<Tab>("brains");
  // Probing refreshes the persisted registry and its badges without replacing unsaved fields.
  const [draft, setDraft] = useState<RegistryDraft>(detail.config);
  const [saveToLocalOverride, setSaveToLocalOverride] = useState<boolean>();
  const [pending, setPending] = useState<"probe" | "save" | null>(null);
  const [error, setError] = useState("");
  const busy = pending !== null;
  const saveToLocal = saveToLocalOverride ?? !!detail.hasLocalOverride;

  function validate(): PluginRegistryConfig {
    const diffusionProviders = draft.diffusionProviders.map(({ templateText, ...provider }) => {
      try {
        for (const key of envFields) {
          if (invalidEnvName(provider[key])) {
            throw new Error(
              `${provider.name} 的 ${key} 只能填写环境变量名，请使用字母或下划线开头，仅含字母、数字及下划线。`,
            );
          }
        }
        if (provider.kind === "mcp_tool" && templateText !== undefined) {
          provider.mcpArgsTemplate = parseTemplate(templateText, provider.name);
        }
        if (
          containsSecret([
            provider.mcpArgsTemplate,
            provider.endpointUrl,
            provider.mcpToolName,
            provider.command,
            provider.args,
          ])
        ) {
          throw new Error(`${provider.name} 的参数、命令或端点地址疑似含有密钥，请改用本地 .env。`);
        }
        return provider;
      } catch (cause) {
        setTab("diffusionProviders");
        throw cause;
      }
    });
    const mcps = draft.mcps.map(({ envText, ...server }) => {
      try {
        if (envText !== undefined) server.env = parseEnv(envText, server.name);
        if (containsSecret([server.env, server.url, server.command, server.args])) {
          throw new Error(
            `${server.name} 的 env、命令参数或服务地址疑似含有密钥，请改用本地 .env。`,
          );
        }
        return server;
      } catch (cause) {
        setTab("mcps");
        throw cause;
      }
    });
    const { workers } = draft;
    const unassigned = WorkerRoleSchema.options.find((role) => !workers.slots?.[role].primary);
    if (workers.enabled && unassigned) {
      setTab("workers");
      throw new Error(`请为 ${unassigned} 选择首选执行器。`);
    }
    const result = PluginRegistryConfigSchema.safeParse({
      ...draft,
      diffusionProviders,
      mcps,
      workers: unassigned ? { ...workers, slots: undefined } : workers,
      skills: draft.skills.map((skill) => ({ ...skill, tags: cleanList(skill.tags) })),
      engines: draft.engines.map((engine) => ({
        ...engine,
        supportedAssetKinds: cleanList(engine.supportedAssetKinds),
        allowedCustomShotImports: cleanList(engine.allowedCustomShotImports),
      })),
      assetPacks: draft.assetPacks.map((pack) => {
        const name = pack.name.trim() || pack.id;
        const rootPath = pack.rootPath.trim();
        if (!rootPath) {
          setTab("assetPacks");
          throw new Error(`请填写资产包「${name}」的目录路径。`);
        }
        if (containsSecret([rootPath, pack.notes])) {
          setTab("assetPacks");
          throw new Error(`资产包「${name}」的目录路径或说明疑似含有密钥。`);
        }
        const categories = cleanList(pack.categories);
        return { ...pack, rootPath, categories: categories.length ? categories : ["*"] };
      }),
      tools: draft.tools.map((tool) => {
        for (const key of [...envFields, "voiceEnv"] as const) {
          if (invalidEnvName(tool[key])) {
            setTab("tools");
            throw new Error(
              `${tool.name} 的 ${key} 只能填写环境变量名，请使用字母或下划线开头，仅含字母、数字及下划线。`,
            );
          }
        }
        if (containsSecret([tool.command, tool.args, tool.probeArgs])) {
          setTab("tools");
          throw new Error(`${tool.name} 的命令或参数疑似含有密钥，请改用本地 .env。`);
        }
        return {
          ...tool,
          args: cleanList(tool.args),
          probeArgs: cleanList(tool.probeArgs),
        };
      }),
    });
    if (!result.success) {
      const issue = result.error.issues[0];
      if (!issue) throw new Error("请检查插件配置");
      const section = tabs.find(([key]) => key === issue.path[0]);
      if (section) setTab(section[0]);
      throw new Error(`请检查 ${issue.path.join(".")} · ${issue.message}`);
    }
    return result.data;
  }

  async function perform(action: "save" | "probe") {
    setError("");
    setPending(action);
    try {
      if (action === "save") {
        onSaved(await api.savePlugins(validate(), saveToLocal ? "local" : "base"));
      } else {
        const probed = await api.probePlugins();
        setDraft((current) => (current === detail.config ? probed.config : current));
        onProbed(probed);
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(null);
    }
  }

  function cards<T extends { id: string; enabled: boolean; name: string }>(
    entries: T[],
    fields: (item: T, patch: (changes: Partial<T>) => void) => ReactNode,
    add?: { label: string; create: () => T },
  ) {
    function replace(next: T[]) {
      setDraft({ ...draft, [tab]: next });
    }
    return (
      <>
        {entries.map((entry) => {
          const probe = detail.probes.find((item) => item.category === tab && item.id === entry.id);
          const removable =
            tab === "engines"
              ? !detail.config.engines.some((item) => item.id === entry.id)
              : !(tab === "diffusionProviders" && builtInProviders.has(entry.id)) &&
                !(tab === "assetPacks" && builtInAssetPacks.has(entry.id));
          const patch = (changes: Partial<T>) =>
            replace(entries.map((item) => (item === entry ? { ...item, ...changes } : item)));
          return (
            <section className="plugin-card" key={entry.id}>
              <div className="section-heading">
                <div className="button-row">
                  <h3>{entry.name || entry.id}</h3>
                  <code className="secondary">{entry.id}</code>
                  <ProbeBadge probe={probe} />
                </div>
                <div className="button-row">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={entry.enabled}
                      onChange={(e) => patch({ enabled: e.target.checked } as Partial<T>)}
                    />
                    启用
                  </label>
                  {add && removable && (
                    <button
                      type="button"
                      className="text-button negative"
                      onClick={() => replace(entries.filter((item) => item !== entry))}
                    >
                      删除
                    </button>
                  )}
                </div>
              </div>
              <div className="plugin-grid">
                {add && textField("名称", entry.name, (name) => patch({ name } as Partial<T>))}
                {fields(entry, patch)}
              </div>
            </section>
          );
        })}
        {add && (
          <div>
            <button
              type="button"
              className="button"
              onClick={() => replace([...entries, add.create()])}
            >
              {add.label}
            </button>
          </div>
        )}
      </>
    );
  }
  return (
    <StudioDialog
      title="插件与资源配置 · videocreator.plugins.json"
      busy={busy}
      wide={true}
      onClose={onClose}
    >
      <div className="dialog-body">
        <p className="secondary">
          {detail.effectiveWritePath ?? detail.configPath} · 可用性探测基于已保存的配置。
          {detail.hasLocalOverride && (
            <>
              {" "}
              <span className="badge">本地覆盖 (videocreator.plugins.local.json)</span>
            </>
          )}
        </p>
        <nav className="tabs plugin-tabs" aria-label="插件与资源分类">
          {tabs.map(([key, label]) => (
            <button type="button" key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </nav>
        <fieldset className="plugin-list" disabled={busy} key={tab}>
          {tab === "brains" && (
            <>
              <div className="notice">
                无内置大脑，仅通过 MCP 供外部 Agent（Antigravity / Claude Code / Codex /
                Cursor）操控。
                <p>
                  在外部 Agent 中添加 stdio 服务器，在项目根目录运行 <code>npm run mcp</code>。
                </p>
              </div>
              {cards(draft.brains, (brain, patch) =>
                textField("宿主提示 hostHint", brain.hostHint, (hostHint) => patch({ hostHint })),
              )}
            </>
          )}
          {tab === "diffusionProviders" && (
            <>
              <div className="notice">
                默认使用外部大脑的内置生图模型。要直接出图，可启用 MCP、CLI 或 HTTP
                路径，并设为默认。 使用 MCP 时，请在「外部 MCP」中启用关联服务。协议版本为
                videocreator.reference.v1。
                <p>
                  环境变量字段仅填写变量名（如 IMAGE_API_KEY）。密钥保存在本地 .env，请勿填入配置或
                  URL。
                </p>
              </div>
              {cards<ProviderDraft>(
                draft.diffusionProviders,
                (provider, patch) => (
                  <>
                    <label>
                      类型 kind
                      <select
                        disabled={builtInProviders.has(provider.id)}
                        value={provider.kind}
                        onChange={(e) =>
                          patch({ kind: DiffusionProviderKindSchema.parse(e.target.value) })
                        }
                      >
                        {DiffusionProviderKindSchema.options.map((kind) => (
                          <option key={kind}>{kind}</option>
                        ))}
                      </select>
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={provider.isDefault}
                        onChange={(e) => {
                          if (!e.target.checked) return patch({ isDefault: false });
                          setDraft({
                            ...draft,
                            diffusionProviders: draft.diffusionProviders.map((item) => ({
                              ...item,
                              isDefault: item === provider,
                            })),
                          });
                        }}
                      />
                      设为默认路径
                    </label>
                    {provider.kind === "mcp_tool" && (
                      <>
                        <label>
                          关联外部 MCP (mcpServerId)
                          <select
                            value={provider.mcpServerId ?? ""}
                            onChange={(e) => patch({ mcpServerId: e.target.value || undefined })}
                          >
                            <option value="">未关联</option>
                            {provider.mcpServerId &&
                              !draft.mcps.some((server) => server.id === provider.mcpServerId) && (
                                <option value={provider.mcpServerId}>
                                  {provider.mcpServerId}（未注册）
                                </option>
                              )}
                            {draft.mcps.map((server) => (
                              <option key={server.id} value={server.id}>
                                {server.name} · {server.id}（{server.enabled ? "已启用" : "已禁用"}
                                ）
                              </option>
                            ))}
                          </select>
                        </label>
                        {textField(
                          "MCP 工具名 (mcpToolName)",
                          provider.mcpToolName,
                          (mcpToolName) => patch({ mcpToolName: mcpToolName || undefined }),
                        )}
                        <label style={{ gridColumn: "1 / -1" }}>
                          参数模板 (mcpArgsTemplate) · JSON 对象
                          <textarea
                            className="mono"
                            rows={3}
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={
                              '{"prompt":"{{prompt}}","width":"{{width}}","height":"{{height}}"}'
                            }
                            value={
                              provider.templateText ??
                              JSON.stringify(provider.mcpArgsTemplate) ??
                              ""
                            }
                            onChange={(e) => patch({ templateText: e.target.value })}
                          />
                          <small className="secondary">
                            {
                              "可用占位符：{{prompt}}、{{width}}、{{height}}、{{outputPath}}、{{seed}}、{{model}}"
                            }
                          </small>
                        </label>
                      </>
                    )}
                    {(provider.kind === "cli_agent" ||
                      provider.kind === "agy_cli" ||
                      provider.kind === "codex_cli") && (
                      <>
                        {textField("命令 command", provider.command, (command) =>
                          patch({ command: command || undefined }),
                        )}
                        {provider.kind === "cli_agent" &&
                          argsField(provider.args, (args) => patch({ args }))}
                      </>
                    )}
                    {(provider.kind === "http_protocol" ||
                      provider.kind === "openai_compatible_image") && (
                      <>
                        {envFields.map((key) => (
                          <label key={key}>
                            {key}（环境变量名）
                            <input
                              autoComplete="off"
                              spellCheck={false}
                              value={provider[key] ?? ""}
                              aria-invalid={invalidEnvName(provider[key])}
                              onChange={(e) => patch({ [key]: e.target.value || undefined })}
                            />
                          </label>
                        ))}
                        {textField("端点地址 endpointUrl", provider.endpointUrl, (endpointUrl) =>
                          patch({ endpointUrl: endpointUrl || undefined }),
                        )}
                      </>
                    )}
                    {provider.kind !== "external_brain_agent" &&
                      provider.kind !== "external_agent_import" && (
                        <>
                          {textField(
                            "默认模型 defaultModel",
                            provider.defaultModel,
                            (defaultModel) => patch({ defaultModel: defaultModel || undefined }),
                          )}
                          <label>
                            超时秒数 timeoutSec
                            <input
                              type="number"
                              min={5}
                              max={600}
                              step={1}
                              value={provider.timeoutSec || ""}
                              onChange={(e) => patch({ timeoutSec: Number(e.target.value) })}
                            />
                          </label>
                        </>
                      )}
                  </>
                ),
                {
                  label: "+ 新增扩散 Provider",
                  create: () =>
                    DiffusionProviderPluginSchema.parse({
                      id: `diffusion-${Date.now()}`,
                      name: "新扩散 Provider",
                      kind: "mcp_tool",
                      isDefault: false,
                      enabled: false,
                    }),
                },
              )}
            </>
          )}
          {tab === "workers" && (
            <WorkerSettings
              workers={draft.workers}
              detail={detail}
              update={(workers) => setDraft({ ...draft, workers })}
            />
          )}
          {tab === "mcps" &&
            cards<ServerDraft>(
              draft.mcps,
              (server, patch) => (
                <>
                  <label>
                    传输方式 transport
                    <select
                      value={server.transport}
                      onChange={(e) =>
                        patch({ transport: e.target.value === "stdio" ? "stdio" : "http" })
                      }
                    >
                      <option>stdio</option>
                      <option>http</option>
                    </select>
                  </label>
                  {textField("命令 command", server.command, (command) =>
                    patch({ command: command || undefined }),
                  )}
                  {argsField(server.args, (args) => patch({ args }))}
                  <label>
                    环境变量 env（每行 KEY=VALUE，勿填密钥）
                    <textarea
                      className="mono"
                      rows={2}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="DO_NOT_TRACK=1"
                      value={
                        server.envText ??
                        Object.entries(server.env)
                          .map(([key, value]) => `${key}=${value}`)
                          .join("\n")
                      }
                      onChange={(e) => patch({ envText: e.target.value })}
                    />
                  </label>
                  {textField("服务地址 url", server.url, (url) => patch({ url: url || undefined }))}
                  {textField("用途 purpose", server.purpose, (purpose) => patch({ purpose }))}
                  {textField("许可说明 licenseNote", server.licenseNote, (licenseNote) =>
                    patch({ licenseNote }),
                  )}
                </>
              ),
              {
                label: "+ 新增外部 MCP",
                create: () =>
                  ExternalMcpPluginSchema.parse({ id: `mcp-${Date.now()}`, name: "新外部 MCP" }),
              },
            )}
          {tab === "skills" &&
            cards(
              draft.skills,
              (skill, patch) => (
                <>
                  {textField("SKILL.md 路径", skill.path, (path) => patch({ path }))}
                  {listField("标签 tags", skill.tags, (tags) => patch({ tags }))}
                </>
              ),
              {
                label: "+ 注册外部 Skill",
                create: () =>
                  SkillPluginSchema.parse({
                    id: `skill-${Date.now()}`,
                    name: "新外部 Skill",
                    source: "external_path",
                    path: "SKILL.md",
                    enabled: false,
                  }),
              },
            )}
          {tab === "engines" &&
            cards(
              draft.engines,
              (engine, patch) => (
                <>
                  <label>
                    引擎类型 kind
                    <select
                      value={engine.kind}
                      onChange={(e) =>
                        patch({ kind: EngineLibraryKindSchema.parse(e.target.value) })
                      }
                    >
                      {EngineLibraryKindSchema.options.map((kind) => (
                        <option key={kind}>{kind}</option>
                      ))}
                    </select>
                  </label>
                  {textField("包名 packageName", engine.packageName, (packageName) =>
                    patch({ packageName: packageName || undefined }),
                  )}
                  {textField("命令 command", engine.command, (command) =>
                    patch({ command: command || undefined }),
                  )}
                  {listField(
                    "支持的素材类型 supportedAssetKinds",
                    engine.supportedAssetKinds,
                    (supportedAssetKinds) => patch({ supportedAssetKinds }),
                  )}
                  {listField(
                    "允许导入 allowedCustomShotImports",
                    engine.allowedCustomShotImports,
                    (allowedCustomShotImports) => patch({ allowedCustomShotImports }),
                  )}
                </>
              ),
              {
                label: "+ 注册引擎库",
                create: () =>
                  EngineLibraryPluginSchema.parse({
                    id: `engine-${Date.now()}`,
                    name: "新引擎库",
                    kind: "custom_shot_library",
                    enabled: false,
                  }),
              },
            )}
          {tab === "tools" && (
            <>
              <div className="notice">
                媒体与 CLI 工具链槽位（FFmpeg、FFprobe、Chromium、TTS 旁白、Whisper 字幕、Blender
                3D、Manim 等）。内核实时读取已启用的 ffmpeg / ffprobe / chromium / TTS 路径。
              </div>
              {cards(
                draft.tools,
                (tool, patch) => (
                  <>
                    <label>
                      工具分类 category
                      <select
                        value={tool.category}
                        onChange={(e) =>
                          patch({ category: ToolchainCategorySchema.parse(e.target.value) })
                        }
                      >
                        {ToolchainCategorySchema.options.map((category) => (
                          <option key={category}>{category}</option>
                        ))}
                      </select>
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={tool.required}
                        onChange={(e) => patch({ required: e.target.checked })}
                      />
                      核心必需工具 required
                    </label>
                    {textField("命令或可执行路径 command", tool.command, (command) =>
                      patch({ command: command || undefined }),
                    )}
                    {listField("默认参数 args", tool.args, (args) => patch({ args }))}
                    {textField("默认音色 defaultVoice（TTS）", tool.defaultVoice, (defaultVoice) =>
                      patch({ defaultVoice: defaultVoice || undefined }),
                    )}
                    {textField("API Key 环境变量名 apiKeyEnv", tool.apiKeyEnv, (apiKeyEnv) =>
                      patch({ apiKeyEnv: apiKeyEnv || undefined }),
                    )}
                    {textField("说明 notes", tool.notes, (notes) => patch({ notes }))}
                  </>
                ),
                {
                  label: "+ 注册工具槽位",
                  create: () =>
                    ToolchainPluginSchema.parse({
                      id: `tool-${Date.now()}`,
                      name: "新 CLI 工具槽位",
                      category: "custom_cli",
                      enabled: false,
                    }),
                },
              )}
            </>
          )}
          {tab === "assetPacks" && (
            <>
              <div className="notice">
                资产包可指向项目内置或外部资源目录。启用后，可通过{" "}
                <code>search_resource_library</code> 和 Studio 资源库搜索。同一资源 ID
                出现在多个资产包时，优先使用优先级数值较高的资产包。
              </div>
              {cards<AssetPackDraft>(
                draft.assetPacks,
                (pack, patch) => (
                  <>
                    <label>
                      来源
                      <select
                        value={pack.source}
                        onChange={(e) =>
                          patch({ source: AssetPackSourceSchema.parse(e.target.value) })
                        }
                      >
                        {AssetPackSourceSchema.options.map((source) => (
                          <option key={source}>{source}</option>
                        ))}
                      </select>
                    </label>
                    {textField("目录路径", pack.rootPath, (rootPath) => patch({ rootPath }))}
                    <label>
                      分类（逗号分隔，* 表示全部）
                      <input
                        value={pack.categories.join(",")}
                        onChange={(e) => patch({ categories: e.target.value.split(",") })}
                      />
                    </label>
                    <label>
                      优先级
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        step={1}
                        value={Number.isNaN(pack.priority) ? "" : pack.priority}
                        onChange={(e) => patch({ priority: e.target.valueAsNumber })}
                      />
                    </label>
                    {textField("许可说明", pack.licenseNote, (licenseNote) =>
                      patch({ licenseNote: licenseNote || undefined }),
                    )}
                    {textField("说明", pack.notes, (notes) => patch({ notes }))}
                  </>
                ),
                {
                  label: "+ 挂载外部资产包",
                  create: () => ({
                    ...AssetPackPluginSchema.parse({
                      id: `pack-${Date.now()}`,
                      name: "新外部资产包",
                      source: "external_pack",
                      rootPath: ".",
                      categories: ["*"],
                      priority: 200,
                      enabled: false,
                    }),
                    rootPath: "",
                  }),
                },
              )}
            </>
          )}
        </fieldset>
        {error && (
          <div className="notice error" role="alert">
            {error}
          </div>
        )}
        <footer className="dialog-actions">
          <label className="checkbox-row plugin-save-target">
            <input
              type="checkbox"
              checked={saveToLocal}
              disabled={busy}
              onChange={(e) => setSaveToLocalOverride(e.target.checked)}
            />
            保存到本地覆盖文件 (videocreator.plugins.local.json)
          </label>
          <button type="button" className="button" disabled={busy} onClick={() => perform("probe")}>
            {pending === "probe" ? "探测中…" : "重新探测可用性"}
          </button>
          <button type="button" className="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => perform("save")}
          >
            {pending === "save" ? "保存中…" : "保存插件与资源配置"}
          </button>
        </footer>
      </div>
    </StudioDialog>
  );
}
