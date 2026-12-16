import { useState } from "react";
import { COMPONENT_CATALOG, type TemplatePreset } from "../../../video/contracts/index.js";
import { api, type BatchRenderSummary, errorMessage } from "../api.js";

const sampleCsv = `itemId,brandName,headline,metricValue,metricLabel,sellingPoints,ctaText
launch,VideoCreator,Ship your launch in a day,24h,Campaign turnaround,One brief|Reusable scenes|Verified export,Plan the launch
retarget,VideoCreator,Refresh your retargeting creative,12,Creative variants,Consistent brand|Fast revisions|Vertical video,Build variants
social,VideoCreator,Turn product updates into social clips,3x,More weekly output,Frame-accurate edits|Fast review|Batch delivery,Make a clip`;

function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closedQuote = false;
  function endField() {
    row.push(field);
    field = "";
    closedQuote = false;
  }
  function endRow() {
    endField();
    if (row.length > 1 || row[0]?.trim()) rows.push(row);
    row = [];
  }
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
        closedQuote = true;
      } else field += character;
    } else if (character === ",") endField();
    else if (character === "\r" || character === "\n") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      endRow();
    } else if (closedQuote) {
      if (character !== " " && character !== "\t")
        throw new Error("CSV 引号字段后需要分隔符或换行。");
    } else if (character === '"' && !field) quoted = true;
    else field += character;
  }
  if (quoted) throw new Error("CSV 包含未闭合的引号字段。");
  endRow();
  const [header, ...data] = rows;
  const keys = header?.map((key) => key.trim()) ?? [];
  if (keys.some((key) => !key) || keys.length !== new Set(keys).size)
    throw new Error("CSV 列名必须非空且唯一。");
  return data.map((record, index) => {
    if (record.length > keys.length) throw new Error(`CSV 第 ${index + 2} 行的字段数超过表头。`);
    return Object.fromEntries(keys.map((key, column) => [key, record[column] ?? ""]));
  });
}

function parseRows(text: string): Array<Record<string, unknown>> {
  const input = text.trim();
  if (!input) return [];
  if (!input.startsWith("[") && !input.startsWith("{")) return parseCsv(input);
  const data: unknown = JSON.parse(input);
  if (
    !Array.isArray(data) ||
    data.some((row) => row === null || typeof row !== "object" || Array.isArray(row))
  ) {
    throw new Error("JSON 输入须为对象数组，每个对象对应一条渲染记录。");
  }
  return data as Array<Record<string, unknown>>;
}

export function BatchPanel({
  templates,
  onFinished,
  onOpenProject,
}: {
  templates: TemplatePreset[];
  onFinished: () => void;
  onOpenProject: (id: string) => void;
}) {
  const [templateId, setTemplateId] = useState("tpl-marketing-batch");
  const [text, setText] = useState(sampleCsv);
  const [concurrency, setConcurrency] = useState(2);
  const [runQc, setRunQc] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<BatchRenderSummary>();
  const template = templates.find(({ id }) => id === templateId);
  const component = COMPONENT_CATALOG.find(({ id }) => id === template?.primaryComponent);

  return (
    <div className="tab-content batch-content">
      <header className="section-heading">
        <div>
          <h2>批量模板渲染</h2>
          <span className="secondary">Batch Render</span>
        </div>
        <span className="badge cyan">CSV / JSON</span>
      </header>
      <form
        className="batch-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          setError("");
          try {
            const rows = parseRows(text);
            if (!rows.length) throw new Error("至少输入一条渲染记录。");
            setBusy(true);
            setSummary(undefined);
            setSummary(await api.batchRender({ templateId, rows, concurrency, runQc }));
            onFinished();
          } catch (failure) {
            setError(errorMessage(failure));
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy}>
          <label>
            模板预设
            <select value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
              {templates.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          {component && (
            <p className="secondary">
              必填字段 <code>{component.requiredProps.join(", ")}</code>
            </p>
          )}
          <label>
            活动数据 · 每行一条 CSV 记录，或粘贴 JSON 对象数组
            <textarea
              rows={10}
              className="mono"
              spellCheck={false}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <div className="batch-controls">
            <label>
              并发数
              <input
                type="number"
                min={1}
                max={4}
                step={1}
                required
                value={Number.isFinite(concurrency) ? concurrency : ""}
                onChange={(event) => setConcurrency(event.target.valueAsNumber)}
              />
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={runQc}
                onChange={(event) => setRunQc(event.target.checked)}
              />
              渲染后运行机器 QC
            </label>
            <button className="button primary" type="submit" disabled={busy || !template}>
              {busy ? "正在渲染…" : "运行批量渲染"}
            </button>
          </div>
        </fieldset>
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
      </form>
      {busy && (
        <p className="notice" role="status">
          批量任务正在运行，完成后将显示逐行结果。
        </p>
      )}
      {summary && (
        <section className="evidence-section" aria-label="批量渲染结果">
          <div className="section-heading">
            <div>
              <h3>批次结果</h3>
              <span className="mono secondary">
                {summary.batchId} · {(summary.durationMs / 1000).toFixed(2)}s
              </span>
            </div>
            <div className="button-row">
              <span className="badge green">{summary.succeeded} 成功</span>
              <span className={`badge ${summary.failed ? "red" : ""}`}>{summary.failed} 失败</span>
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>行 / 活动</th>
                  <th>结果 / QC</th>
                  <th>视频 SHA256</th>
                </tr>
              </thead>
              <tbody>
                {summary.items.map((item) => (
                  <tr key={item.index}>
                    <th scope="row">
                      <span className="secondary mono">{item.index + 1} · </span>
                      {item.projectId ? (
                        <button
                          className="text-button"
                          type="button"
                          onClick={() => onOpenProject(item.projectId!)}
                        >
                          {item.itemId}
                        </button>
                      ) : (
                        item.itemId
                      )}
                    </th>
                    <td>
                      <span className={`badge ${item.status === "succeeded" ? "green" : "red"}`}>
                        {item.status}
                      </span>
                      {item.qcState && <div className="secondary">QC {item.qcState}</div>}
                      {item.errors.length > 0 && (
                        <ul className="batch-errors">
                          {item.errors.map((message, index) => (
                            <li key={index}>{message}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td>
                      <code className="hash-value">{item.videoSha256 ?? "—"}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
