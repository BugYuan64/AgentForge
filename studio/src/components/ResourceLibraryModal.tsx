import { useEffect, useState } from "react";
import {
  api,
  errorMessage,
  type PresetCatalogsResponse,
  type PresetSearchItem,
  type PresetSearchResponse,
  type PresetSource,
} from "../api.js";
import { StudioDialog } from "./StudioDialog.js";

type ImportInput = Parameters<typeof api.importLibraryAsset>[1];
type ImportResult = Awaited<ReturnType<typeof api.importLibraryAsset>>;
type LibrarySearchResult = Awaited<ReturnType<typeof api.searchLibrary>>;
type TabId = "library" | PresetSource;

interface ResourceLibraryModalProps {
  projectId?: string;
  importDisabled?: boolean;
  onClose: () => void;
  onImported: (result: ImportResult) => void;
}

const tabs: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: "library", label: "精选工程 Top 40" },
  { id: "models", label: "3D 模型" },
  { id: "materials", label: "PBR 材质" },
  { id: "hdri", label: "HDRI 灯光" },
  { id: "blender-rigs", label: "Blender 棚拍" },
  { id: "image-templates", label: "图片模板" },
  { id: "style-anchors", label: "风格锚点" },
  { id: "shots", label: "TSX 镜头" },
  { id: "shaders", label: "GLSL 着色器" },
  { id: "vectors", label: "矢量蓝图" },
  { id: "audio", label: "音效与配乐" },
  { id: "fonts", label: "开源字体" },
  { id: "luts", label: "电影 LUT" },
  { id: "manim", label: "Manim 动画" },
  { id: "workflows", label: "ComfyUI 工作流" },
];

const libraryCategories = [
  { id: "all", label: "全部分类" },
  { id: "3d-modeling", label: "3D 建模" },
  { id: "video-motion", label: "视频与动效" },
  { id: "image-gen-templates", label: "图像生成模板" },
  { id: "web-games-interactive", label: "网页游戏与交互" },
  { id: "creative-ui-showcase", label: "创意 UI 展示" },
];

function recipeHint(source: PresetSource, id: string): string {
  switch (source) {
    case "blender-rigs":
      return `search_resource_library({ source: "blender-rigs", itemId: "${id}", includeSource: true })`;
    case "image-templates":
      return `render_image_template({ projectId, presetId: "${id}", props: { ... } })`;
    case "shots":
      return `apply_shot_preset({ projectId, shotId: "custom-01", presetId: "${id}" })`;
    case "shaders":
      return `render_shader({ projectId, presetId: "${id}", output: "video" })`;
    case "luts":
      return `render_final({ projectId, lutId: "${id}" })`;
    case "manim":
      return `render_manim_scene({ projectId, presetId: "${id}", quality: "preview" })`;
    case "workflows":
      return `search_resource_library({ source: "workflows", itemId: "${id}", includeSource: true })`;
    default:
      return `import_library_asset({ projectId, source: "${source}", itemId: "${id}" })`;
  }
}

export function ResourceLibraryModal({
  projectId,
  importDisabled,
  onClose,
  onImported,
}: ResourceLibraryModalProps) {
  const [tab, setTab] = useState<TabId>("library");
  const [category, setCategory] = useState("all");
  const [search, setSearch] = useState("");
  const [commercialSafeOnly, setCommercialSafeOnly] = useState(false);
  const [hasGlb, setHasGlb] = useState(false);
  const [libraryResults, setLibraryResults] = useState<LibrarySearchResult>();
  const [presetResults, setPresetResults] = useState<PresetSearchResponse>();
  const [inventory, setInventory] = useState<PresetCatalogsResponse["inventory"]>();
  const [materials, setMaterials] = useState<PresetSearchItem[]>([]);
  const [selectedMaterial, setSelectedMaterial] = useState<Record<string, string>>({});
  const [hiddenPreviews, setHiddenPreviews] = useState<Record<string, boolean>>({});
  const [loadError, setLoadError] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const [imported, setImported] = useState("");
  const isLibrary = tab === "library";

  useEffect(() => {
    let active = true;
    void api.presets().then(
      (result) => {
        if (active) setInventory(result.inventory);
      },
      () => undefined,
    );
    void api.searchPresets({ source: "materials", limit: 40 }).then(
      (result) => {
        if (active) setMaterials(result.items);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoadError("");
    if (isLibrary) setLibraryResults(undefined);
    else setPresetResults(undefined);

    const timer = setTimeout(async () => {
      try {
        if (isLibrary) {
          const result = await api.searchLibrary(
            {
              category: category === "all" ? undefined : category,
              q: search.trim() || undefined,
              commercialSafeOnly: commercialSafeOnly || undefined,
              hasGlb: hasGlb || undefined,
              limit: 40,
            },
            controller.signal,
          );
          if (active) setLibraryResults(result);
        } else {
          const result = await api.searchPresets(
            {
              source: tab,
              query: search.trim() || undefined,
              commercialSafeOnly: commercialSafeOnly || undefined,
              limit: 40,
            },
            controller.signal,
          );
          if (active) setPresetResults(result);
        }
      } catch (error) {
        if (active && !controller.signal.aborted) {
          setLoadError(errorMessage(error));
        }
      }
    }, 180);

    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [tab, isLibrary, category, search, commercialSafeOnly, hasGlb]);

  async function importAsset(input: ImportInput) {
    if (!projectId || importDisabled || importing) return;
    setImporting(true);
    setImportError("");
    setImported("");
    try {
      const result = await api.importLibraryAsset(projectId, input);
      onImported(result);
      setImported(result.asset.id);
    } catch (error) {
      setImportError(errorMessage(error));
    } finally {
      setImporting(false);
    }
  }

  function importButton(label: string, input: ImportInput) {
    if (!projectId) return null;
    return (
      <button
        className="button"
        type="button"
        disabled={importing || importDisabled}
        onClick={() => void importAsset(input)}
      >
        {label}
      </button>
    );
  }

  const countBySource = new Map((inventory ?? []).map((entry) => [entry.source, entry.count]));
  const loading = !loadError && (isLibrary ? !libraryResults : !presetResults);
  const count = isLibrary ? libraryResults?.items.length : presetResults?.items.length;

  function renderPresetCard(item: PresetSearchItem) {
    const source = item.source as PresetSource;
    const previewKey = `${source}:${item.id}`;
    const showPreview =
      (source === "style-anchors" || source === "materials") && !hiddenPreviews[previewKey];
    const metaParts = [
      item.category,
      item.kind,
      item.width && item.height ? `${item.width}×${item.height}` : undefined,
      item.durationSec !== undefined ? `${item.durationSec}s` : undefined,
      item.loopable ? "可循环" : undefined,
    ].filter(Boolean);

    const modelMaterialId = selectedMaterial[item.id] ?? "";

    return (
      <article className="ref-card" key={previewKey}>
        {showPreview && (
          <img
            className="ref-thumb"
            src={`/api/preset-preview/${encodeURIComponent(source)}/${encodeURIComponent(item.id)}`}
            alt={`${item.name ?? item.id} 预览`}
            loading="lazy"
            onError={() =>
              setHiddenPreviews((prev) => ({
                ...prev,
                [previewKey]: true,
              }))
            }
          />
        )}
        <div className="section-heading">
          <h3>{item.name || item.id}</h3>
          <code className="secondary">{item.id}</code>
        </div>
        <div className="button-row">
          <span className={`badge ${item.commercialSafe ? "green" : "amber"}`}>
            {item.license}
            {!item.commercialSafe && " · 需核验条款"}
          </span>
          {item.packName && <span className="badge">{item.packName}</span>}
          {metaParts.length > 0 && <span className="secondary">{metaParts.join(" · ")}</span>}
        </div>
        {item.useCases.length > 0 && <p className="secondary">{item.useCases.join(" · ")}</p>}
        {source === "models" && (
          <div className="button-row">
            {materials.length > 0 && (
              <label>
                PBR 材质
                <select
                  value={modelMaterialId}
                  onChange={(e) =>
                    setSelectedMaterial((prev) => ({ ...prev, [item.id]: e.target.value }))
                  }
                >
                  <option value="">无贴图（原白模）</option>
                  {materials.map((mat) => (
                    <option key={mat.id} value={mat.id}>
                      {mat.name || mat.id}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {importButton("导入 3D 模型", {
              source: "models",
              itemId: item.id,
              ...(modelMaterialId ? { materialId: modelMaterialId } : {}),
            })}
          </div>
        )}
        {source === "materials" && (
          <div className="button-row">
            {importButton("导入 BaseColor", {
              source: "materials",
              itemId: item.id,
              map: "baseColor",
            })}
            {importButton("导入 ORM", {
              source: "materials",
              itemId: item.id,
              map: "orm",
            })}
          </div>
        )}
        {source === "hdri" && (
          <div className="button-row">
            {importButton("导入 HDRI", { source: "hdri", itemId: item.id })}
          </div>
        )}
        {source === "audio" && (
          <div className="button-row">
            {importButton("导入音频", { source: "audio", itemId: item.id })}
          </div>
        )}
        {source === "fonts" && (
          <div className="button-row">
            {importButton("导入字体", { source: "fonts", itemId: item.id })}
          </div>
        )}
        {source === "vectors" && (
          <div className="button-row">
            {importButton("导入矢量 SVG", { source: "vectors", itemId: item.id })}
          </div>
        )}
        {source === "style-anchors" && (
          <div className="button-row">
            {importButton("导入风格图", { source: "style-anchors", itemId: item.id })}
          </div>
        )}
        {(source === "blender-rigs" ||
          source === "image-templates" ||
          source === "shots" ||
          source === "shaders" ||
          source === "luts" ||
          source === "manim" ||
          source === "workflows") && (
          <div className="recipe-hint">
            <small className="secondary">{item.action}</small>
            <code className="mono">{recipeHint(source, item.id)}</code>
          </div>
        )}
      </article>
    );
  }

  return (
    <StudioDialog title="资源库 · 15 类可拔插资产" onClose={onClose} busy={importing} wide>
      <div className="dialog-body">
        <nav className="tabs library-tabs" aria-label="资源类型">
          {tabs.map(({ id, label }) => {
            const tabCount =
              id === "library" ? libraryResults?.totalProjects : countBySource.get(id);
            return (
              <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
                {label}
                {tabCount !== undefined ? ` (${tabCount})` : ""}
              </button>
            );
          })}
        </nav>

        <div className="field-grid">
          {isLibrary && (
            <label>
              分类
              <select value={category} onChange={(event) => setCategory(event.target.value)}>
                {libraryCategories.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            搜索资源
            <input
              type="search"
              placeholder="ID、名称、用途或关键词"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
        </div>

        <div className="button-row">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={commercialSafeOnly}
              onChange={(event) => setCommercialSafeOnly(event.target.checked)}
            />
            仅可商用 (MIT/Apache/CC0/OFL)
          </label>
          {isLibrary && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={hasGlb}
                onChange={(event) => setHasGlb(event.target.checked)}
              />
              仅含 3D (.glb)
            </label>
          )}
        </div>

        {isLibrary && libraryResults && (
          <p className="secondary" role="status">
            {libraryResults.matchedCount} 项匹配 · 共 {libraryResults.totalProjects} 项
          </p>
        )}
        {!isLibrary && presetResults && (
          <p className="secondary" role="status">
            {presetResults.matchedCount} 项匹配
            {presetResults.nextOffset !== undefined ? "（当前展示前 40 项）" : ""}
          </p>
        )}

        {!projectId && <p className="secondary">打开项目后即可直接导入二进制素材。</p>}
        {projectId && importDisabled && <p className="secondary">项目已锁定，解锁后可导入素材。</p>}
        {importing && (
          <p role="status" className="notice">
            正在导入素材…
          </p>
        )}
        {imported && (
          <p role="status" className="notice success">
            已导入素材 {imported}
          </p>
        )}
        {importError && (
          <p role="alert" className="notice error">
            导入失败 · {importError}
          </p>
        )}
        {loading && (
          <p role="status" className="empty-inline">
            正在加载资源…
          </p>
        )}
        {loadError && (
          <p role="alert" className="notice error">
            加载失败 · {loadError}
          </p>
        )}
        {count === 0 && (
          <p className="empty-inline">未找到匹配资源（可检查插件设置中对应资产包是否已启用）。</p>
        )}
        {!!count && (
          <div className="plugin-list">
            <div className="preset-grid">
              {isLibrary
                ? libraryResults?.items.map((item) => {
                    const glbFile = item.glbFiles[0];
                    const previewPath = item.previewImage
                      ?.split(/[\\/]/)
                      .map(encodeURIComponent)
                      .join("/");
                    const notInstalled = item.installed === false;
                    return (
                      <article className="ref-card" key={item.id}>
                        {previewPath && !notInstalled && (
                          <img
                            className="ref-thumb"
                            src={`/api/library-preview/${previewPath}`}
                            alt={`${item.title} 预览`}
                            loading="lazy"
                          />
                        )}
                        <h3>{item.title}</h3>
                        <div className="button-row">
                          <span className={`badge ${item.commercialSafe ? "green" : "amber"}`}>
                            {item.license}
                            {!item.commercialSafe && " · 仅学习参考"}
                          </span>
                          {notInstalled && <span className="badge amber">未安装本地源码</span>}
                          {item.packName && <span className="badge">{item.packName}</span>}
                          <span className="secondary">{item.creator}</span>
                        </div>
                        {item.recommendedUse && <p className="secondary">{item.recommendedUse}</p>}
                        {projectId && !notInstalled && (glbFile || previewPath) && (
                          <div className="button-row">
                            {glbFile &&
                              importButton("导入 3D (.glb)", {
                                source: "library",
                                itemId: item.id,
                                relativeFile: glbFile,
                              })}
                            {previewPath &&
                              importButton("导入预览图", {
                                source: "library",
                                itemId: item.id,
                                relativeFile: "preview/preview.png",
                              })}
                          </div>
                        )}
                      </article>
                    );
                  })
                : presetResults?.items.map(renderPresetCard)}
            </div>
          </div>
        )}
      </div>
    </StudioDialog>
  );
}
