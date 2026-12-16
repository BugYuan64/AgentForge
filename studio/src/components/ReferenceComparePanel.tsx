import * as React from "react";
import type { DiffusionProviderKind } from "../../../video/contracts/plugins.js";
import type { ProjectState, Shot } from "../../../video/contracts/project.js";
import type {
  ReferenceArtifact,
  ReferenceDelegation,
  ReferenceRole,
  VisualComparisonReport,
  VisualTokenSummary,
} from "../../../video/contracts/reference.js";
import {
  type GenerateReferenceInput,
  type ImportReferenceInput,
  mediaUrl,
  type PluginRegistryDetail,
} from "../api.js";

type ReferenceComparePanelProps = {
  project?: ProjectState;
  shot?: Shot;
  plugins?: PluginRegistryDetail;
  delegation?: ReferenceDelegation;
  busy: boolean;
  onCompare: (shotId: string, refId: string) => void;
  onPromote: (id: string, input?: { assetId?: string; bindToShotProp: "auto" }) => void;
  onGenerate: (input: GenerateReferenceInput) => void;
  onImport: (input: ImportReferenceInput) => void;
};

const roles: Record<ReferenceRole, string> = {
  style_anchor: "风格锚点",
  motion_anchor: "动效锚点",
  backdrop_candidate: "背景候选",
};

const pathNames: Record<DiffusionProviderKind, string> = {
  external_brain_agent: "大脑内部生图模型",
  mcp_tool: "外部 MCP 工具",
  cli_agent: "外部 CLI 工具",
  agy_cli: "Antigravity 生图",
  codex_cli: "Codex CLI 生图",
  openai_compatible_image: "OpenAI 兼容生图接口",
  http_protocol: "外部 HTTP 接口",
  external_agent_import: "外部 Agent 导入",
};

function bindingOptions(data: FormData) {
  return data.has("promoteToAsset") ? { promoteToAsset: true, bindToShotProp: "auto" } : {};
}

function DelegationNotice({ delegation }: { delegation: ReferenceDelegation }) {
  return (
    <div className="notice" role="status">
      <strong>当前选择为大脑内部生图路径</strong>
      <p>
        请由外部大脑调用内置生图模型出图后，通过下方「导入」或 MCP{" "}
        <code>{delegation.nextTool}</code> 写入节点。 若要直接由外挂工具出图，请切换为已启用的{" "}
        <code>comfyui-mcp</code> 等外部 Provider。
      </p>
      <p style={{ whiteSpace: "pre-wrap" }}>{delegation.instruction}</p>
      <label>
        <code>nextTool: {delegation.nextTool}</code> · 选中复制参数
        <textarea
          className="mono"
          rows={5}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
          value={JSON.stringify(delegation.nextArgumentsTemplate, null, 2)}
        />
      </label>
    </div>
  );
}

function RoleSelect({ initialRole }: { initialRole?: unknown }) {
  return (
    <label>
      参考角色
      <select
        name="role"
        defaultValue={
          typeof initialRole === "string" && Object.hasOwn(roles, initialRole)
            ? initialRole
            : "style_anchor"
        }
      >
        {Object.entries(roles).map(([role, label]) => (
          <option key={role} value={role}>
            {label} · {role}
          </option>
        ))}
      </select>
    </label>
  );
}

function ReferenceForms({
  project,
  shot,
  plugins,
  delegation,
  busy,
  onGenerate,
  onImport,
}: Pick<
  ReferenceComparePanelProps,
  "project" | "shot" | "plugins" | "delegation" | "busy" | "onGenerate" | "onImport"
>) {
  const [prompt, setPrompt] = React.useState("");
  const [path, setPath] = React.useState("");
  const providers = plugins?.config.diffusionProviders.filter((provider) => provider.enabled) ?? [];
  const defaultProvider = providers.find((provider) => provider.isDefault) ?? providers[0];
  const importDefaults = delegation?.nextArgumentsTemplate;
  const disabled = busy || !project || !shot;
  return (
    <div className="ref-forms">
      <span className="badge cyan" style={{ overflowWrap: "anywhere" }}>
        默认生图路径：
        {defaultProvider
          ? `${pathNames[defaultProvider.kind]} (${defaultProvider.id})`
          : "暂无启用的 Provider"}
      </span>
      <details>
        <summary>调用生图节点生成</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (disabled || !shot || !prompt.trim() || !providers.length) return;
            const data = new FormData(event.currentTarget);
            const model = String(data.get("model") ?? "").trim();
            onGenerate({
              shotId: shot.id,
              providerId: String(data.get("providerId")),
              role: data.get("role") as ReferenceRole,
              prompt: prompt.trim(),
              ...(model && { model }),
              ...bindingOptions(data),
            });
          }}
        >
          <fieldset className="ref-fields" disabled={disabled || !providers.length}>
            <label>
              Provider
              <select
                name="providerId"
                key={defaultProvider?.id}
                defaultValue={defaultProvider?.id}
                required
              >
                {!providers.length && <option value="">暂无可用 Provider</option>}
                {providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider === defaultProvider && "(默认) "}
                    {provider.kind === "mcp_tool" && "[MCP] "}
                    {provider.id} · {provider.name}
                  </option>
                ))}
              </select>
            </label>
            <RoleSelect />
            <label>
              提示词
              <textarea
                rows={3}
                maxLength={2000}
                required
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="描述光线、色彩、主体与构图"
              />
            </label>
            <label>
              模型覆盖（可选）
              <input name="model" maxLength={120} placeholder="使用 Provider 默认模型" />
            </label>
            <label className="checkbox-row">
              <input type="checkbox" name="promoteToAsset" />
              生成后作为素材节点直接融入当前镜头
            </label>
            <button type="submit" className="button primary" disabled={!prompt.trim()}>
              生成扩散参考
            </button>
          </fieldset>
        </form>
      </details>
      {!providers.length && (
        <p className="secondary">
          未启用自动生成 Provider，可在「插件与资源管理」接入或直接导入本地参考图
        </p>
      )}
      {delegation && <DelegationNotice delegation={delegation} />}
      <details>
        <summary>导入外部生图产物</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (disabled || !shot || !path.trim()) return;
            const data = new FormData(event.currentTarget);
            const notes = String(data.get("notes") ?? "").trim();
            onImport({
              shotId: shot.id,
              sourcePath: path.trim(),
              role: data.get("role") as ReferenceRole,
              ...(delegation && { providerId: delegation.providerId }),
              ...(typeof importDefaults?.prompt === "string" && { prompt: importDefaults.prompt }),
              ...(notes && { notes }),
              ...bindingOptions(data),
            });
          }}
        >
          <fieldset className="ref-fields" disabled={disabled}>
            <label>
              本地路径（PNG/JPG/WebP/MP4）
              <input
                required
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="输入参考文件路径"
              />
            </label>
            <RoleSelect key={String(importDefaults?.role)} initialRole={importDefaults?.role} />
            <label>
              备注（可选）
              <input name="notes" maxLength={400} />
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                name="promoteToAsset"
                key={String(importDefaults?.promoteToAsset)}
                defaultChecked={importDefaults?.promoteToAsset === true}
              />
              导入后作为素材节点直接融入当前镜头
            </label>
            <button type="submit" className="button primary" disabled={!path.trim()}>
              导入参考
            </button>
          </fieldset>
        </form>
      </details>
    </div>
  );
}

const gridRegions = ["左上", "上中", "右上", "左中", "中心", "右中", "左下", "下中", "右下"];

function ReferenceTokens({ tokens }: { tokens: VisualTokenSummary }) {
  const motion = tokens.motionSummary;
  return (
    <>
      <div className="swatch-row">
        {tokens.dominantColors.map((hex) => (
          <span key={hex} className="swatch-chip" title={hex} style={{ backgroundColor: hex }} />
        ))}
      </div>
      <div className="swatch-row secondary">
        背景{" "}
        <span
          className="swatch-chip"
          title={tokens.suggestedBackgroundHex}
          style={{ backgroundColor: tokens.suggestedBackgroundHex }}
        />
        强调{" "}
        <span
          className="swatch-chip"
          title={tokens.suggestedAccentHex}
          style={{ backgroundColor: tokens.suggestedAccentHex }}
        />
      </div>
      <div className="ref-analysis">
        <div
          className="comp-grid-3x3"
          role="img"
          aria-label={`构图热图，焦点位于 ${tokens.focalRegion}`}
        >
          {tokens.compositionGrid3x3.map((value, index) => (
            <span
              key={gridRegions[index]}
              title={`${gridRegions[index]} · ${value.toFixed(1)}`}
              style={{ opacity: 0.1 + 0.009 * value }}
            />
          ))}
        </div>
        <div className="ref-metrics">
          <span>
            Luma <strong>{tokens.meanLuma.toFixed(1)}</strong>
          </span>
          <span>
            Contrast <strong>{tokens.contrastScore.toFixed(1)}</strong>
          </span>
          <span>
            Polarity <strong>{tokens.polarity}</strong>
          </span>
          <span>
            Focal Region <strong>{tokens.focalRegion}</strong>
          </span>
        </div>
      </div>
      {motion && (
        <p className="secondary">
          节奏 {motion.pacingHint} · 平均运动能量 {motion.averageMotionEnergy.toFixed(1)}
        </p>
      )}
    </>
  );
}

function ReferenceCard({
  projectId,
  reference,
  busy,
  onCompare,
  onPromote,
}: Pick<ReferenceComparePanelProps, "busy" | "onCompare" | "onPromote"> & {
  projectId: string;
  reference: ReferenceArtifact;
}) {
  return (
    <article className="ref-card">
      <img
        className="ref-thumb"
        loading="lazy"
        src={mediaUrl(projectId, reference.previewImageRelativePath, reference.sha256)}
        alt={`${reference.shotId} 参考 ${reference.id}`}
      />
      <p className="secondary mono">
        {reference.shotId} · {reference.id}
      </p>
      <div className="button-row">
        <span className="badge">{reference.providerId}</span>
        <span className="badge cyan" title={reference.role}>
          {roles[reference.role]}
        </span>
        <span className="badge">{reference.mediaKind}</span>
      </div>
      <ReferenceTokens tokens={reference.visualTokens} />
      <div className="button-row">
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => onCompare(reference.shotId, reference.id)}
        >
          渲染当前帧并排对照
        </button>
        {reference.promotedAssetId ? (
          <span className="badge green">已入库: {reference.promotedAssetId}</span>
        ) : (
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={() => onPromote(reference.id)}
          >
            提升为镜头素材
          </button>
        )}
        {reference.boundShotProp ? (
          <span className="badge cyan">已绑定镜头: {reference.boundShotProp}</span>
        ) : (
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={() =>
              onPromote(reference.id, {
                assetId: reference.promotedAssetId,
                bindToShotProp: "auto",
              })
            }
          >
            {reference.promotedAssetId ? "绑定镜头" : "入库并绑定镜头"}
          </button>
        )}
      </div>
    </article>
  );
}

function LatestComparison({ report }: { report: VisualComparisonReport }) {
  const { metrics } = report;
  const url = mediaUrl(report.projectId, report.comparisonImageRelativePath, report.comparisonId);
  return (
    <section className="ref-comparison">
      <h3>最近对照 · 第 {report.frame} 帧</h3>
      <p className="secondary">{report.referenceId} · 左 REFERENCE / 右 CODE RENDER</p>
      <a href={url} target="_blank" rel="noopener noreferrer" title="在新标签页查看原图">
        <img
          className="compare-image"
          src={url}
          alt="左侧为参考图，右侧为代码渲染帧，点击查看原图"
        />
      </a>
      <div className="ref-metrics">
        <span>
          色彩贴合 <strong>{metrics.colorHarmonyScore.toFixed(1)}</strong>
        </span>
        <span>
          构图对齐 <strong>{metrics.layoutSimilarity.toFixed(1)}</strong>
        </span>
        <span>
          亮度差 <strong>{metrics.lumaDelta.toFixed(1)}</strong>
        </span>
        <span>
          综合提示 <strong>{metrics.overallAlignmentHint}</strong>
        </span>
      </div>
      <p className="secondary">{metrics.advisoryNote}</p>
    </section>
  );
}

/** Optional visual guidance stays scoped to the selected shot, even when browsing all references. */
export function ReferenceComparePanel(props: ReferenceComparePanelProps) {
  const { project, shot, busy, onCompare, onPromote } = props;
  const [showAll, setShowAll] = React.useState(false);
  const references = project?.references ?? [];
  const shotReferences = references.filter((item) => item.shotId === shot?.id);
  const visible = showAll ? references : shotReferences;
  const comparisons = (project?.comparisons ?? []).filter((report) => report.shotId === shot?.id);
  const latest = comparisons.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return (
    <section className="panel ref-panel">
      <header className="panel-heading">
        <div>
          <span className="surface-label">VISUAL REFERENCE · OPTIONAL</span>
          <h2>扩散视觉对照</h2>
          <p>可选增强 · 不阻塞代码视频主线</p>
        </div>
      </header>
      <div className="ref-body">
        <span className="badge optional">无内置大脑 · 由外部 Agent 经 MCP 操控</span>
        {project && shot ? (
          <div className="ref-context">
            <strong>
              {shot.id} · {shot.title}
            </strong>
            <p className="secondary">
              当前镜头 · {shotReferences.length} 个参考 · {comparisons.length} 次对照
            </p>
          </div>
        ) : (
          <p className="empty-inline">请先选择项目和镜头。</p>
        )}
        <ReferenceForms key={`${project?.id}:${shot?.id}`} {...props} />
        {latest && <LatestComparison report={latest} />}
        <div className="section-heading">
          <h3>
            {showAll ? "项目参考" : "镜头参考"} · {visible.length}
          </h3>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={showAll}
              disabled={!project}
              onChange={(event) => setShowAll(event.target.checked)}
            />
            显示全部
          </label>
        </div>
        {project && !visible.length && (
          <p className="secondary">暂无参考，可生成或导入本地文件。</p>
        )}
        {project &&
          visible.map((reference) => (
            <ReferenceCard
              key={reference.id}
              projectId={project.id}
              reference={reference}
              busy={busy}
              onCompare={onCompare}
              onPromote={onPromote}
            />
          ))}
      </div>
    </section>
  );
}
