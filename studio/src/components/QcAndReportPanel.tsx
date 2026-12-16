import { useState } from "react";
import type { ProjectDetail } from "../api.js";
import { mediaUrl } from "../api.js";

function ContactSheet({ src }: { src: string }) {
  const [unavailable, setUnavailable] = useState(false);
  return unavailable ? (
    <p className="empty-inline">关键帧拼图无法加载。</p>
  ) : (
    <a
      className="sheet-link"
      href={src}
      target="_blank"
      rel="noreferrer"
      aria-label="打开完整的 QC 关键帧拼图"
    >
      <img src={src} alt="机器 QC 关键帧拼图" loading="lazy" onError={() => setUnavailable(true)} />
    </a>
  );
}

const statusTone = { passed: "green", failed: "red", stale: "amber", unverified: "", error: "red" };

export function QcAndReportPanel({ detail }: { detail?: ProjectDetail }) {
  if (!detail) return <p className="empty-inline">选择项目以查看 QC 与报告。</p>;
  const { project, qc, report, reviews } = detail;
  const qcState = qc?.effectiveState ?? "unverified";
  const evidence = qc?.report;
  const final = project.latestFinalRender;
  const video = final ? mediaUrl(project.id, final.relativePath, final.sha256) : undefined;
  const sheet =
    evidence && !/^0+$/.test(evidence.contactSheetSha256)
      ? mediaUrl(project.id, evidence.contactSheetRelativePath, evidence.contactSheetSha256)
      : undefined;
  const unverified = Array.from(
    new Set([
      ...(evidence?.unverifiedItems ?? ["当前项目尚无机器 QC 记录。"]),
      ...(report.unverifiedItems ?? []),
      ...(qc && !qc.validForCurrentProject ? ["已记录的机器 QC 无法验证当前项目。"] : []),
      ...(project.latestReportId && !report.validForCurrentProject
        ? ["已生成的报告无法验证当前项目。"]
        : []),
    ]),
  );

  return (
    <div className="tab-content qc-content">
      <header className="section-heading">
        <div>
          <h2>机器 QC</h2>
          <span className="secondary">ffprobe / FFmpeg</span>
        </div>
        <span className={`badge ${statusTone[qcState]}`}>{qcState}</span>
      </header>
      {qc && !qc.validForCurrentProject && (
        <div className="notice warning" role="alert">
          <strong>QC 证据已失效</strong>
          <p>此记录无法验证当前项目。{qc.staleReason && ` ${qc.staleReason}`}</p>
        </div>
      )}
      {evidence ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>检查</th>
                <th>预期</th>
                <th>实测</th>
                <th>结果</th>
              </tr>
            </thead>
            <tbody>
              {evidence.checks.map((check) => (
                <tr key={check.id}>
                  <th scope="row" title={check.message}>
                    {check.name}
                  </th>
                  <td>{check.expected}</td>
                  <td>{check.actual}</td>
                  <td>
                    <span
                      className={`badge ${check.passed ? "green" : check.severity === "warning" ? "amber" : "red"}`}
                    >
                      {check.passed ? "通过" : check.severity === "warning" ? "警告" : "失败"}
                    </span>
                  </td>
                </tr>
              ))}
              {!evidence.checks.some(({ id }) => id === "audio_present") && (
                <tr>
                  <th scope="row">Audio stream</th>
                  <td>可选</td>
                  <td>
                    {evidence.probe.videoCodec === "unknown"
                      ? "无法探测"
                      : evidence.probe.hasAudio
                        ? "Present"
                        : "Missing"}
                  </td>
                  <td>
                    <span className="badge">探测结果</span>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="empty-inline">渲染成片后可运行机器 QC。</p>
      )}
      <div className="evidence-grid">
        <section>
          <h3>
            关键帧拼图 <span className="secondary">Contact Sheet</span>
          </h3>
          {sheet ? (
            <ContactSheet key={sheet} src={sheet} />
          ) : (
            <p className="empty-inline">暂无关键帧拼图。</p>
          )}
        </section>
        <section>
          <h3>
            成片 <span className="secondary">MP4</span>
          </h3>
          {video ? (
            <video key={video} className="qc-video" controls preload="none" src={video} />
          ) : (
            <p className="empty-inline">暂无成片。</p>
          )}
        </section>
      </div>
      <section className="evidence-section">
        <div className="section-heading">
          <h3>
            视觉评审 <span className="secondary">Visual Reviews</span>
          </h3>
          <span className="badge">{reviews.length}</span>
        </div>
        {reviews.length ? (
          reviews.map((review) => (
            <article className="review-item" key={review.reviewId}>
              <div className="section-heading">
                <strong>
                  第 {review.round} 轮 · {review.reviewerExecutor}
                </strong>
                <span
                  className={`badge ${review.contentHash !== project.contentHash ? "amber" : review.verdict === "approve" ? "green" : "amber"}`}
                >
                  {review.verdict}
                  {review.contentHash !== project.contentHash && " · 旧版本"}
                </span>
              </div>
              <p>{review.summary}</p>
              {review.issues.length > 0 && (
                <ul>
                  {review.issues.map((issue, index) => (
                    <li key={`${issue.shotId}-${index}`}>
                      <strong className="mono">
                        {issue.shotId} · {issue.severity} · {issue.category}
                      </strong>
                      <div>{issue.message}</div>
                      <div className="secondary">建议 · {issue.suggestedFix}</div>
                    </li>
                  ))}
                </ul>
              )}
            </article>
          ))
        ) : (
          <p className="empty-inline">暂无视觉评审记录。</p>
        )}
      </section>
      <section className="evidence-section">
        <div className="section-heading">
          <h3>
            审阅报告 <span className="secondary">Review Report</span>
          </h3>
          <span className={`badge ${statusTone[report.effectiveState]}`}>
            {report.effectiveState}
          </span>
        </div>
        {project.latestReportId ? (
          <>
            <p className="mono secondary">
              {report.reportId} · REV {report.projectRevision}
            </p>
            {report.staleOrTamperReason && (
              <p className="warning-text">{report.staleOrTamperReason}</p>
            )}
            {report.qcSummary && (
              <p className="secondary">
                {report.qcSummary.checksPassed} / {report.qcSummary.checksTotal} 项机器检查通过 ·{" "}
                {report.qcSummary.blockingFailures.length} 项阻断失败
              </p>
            )}
            {report.changes.length > 0 && (
              <details>
                <summary>变更清单</summary>
                <ul className="hash-list">
                  {report.changes.map((change) => (
                    <li key={change.path}>
                      <strong>{change.path}</strong>
                      <code>{change.sha256}</code>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {report.artifacts.length > 0 && (
              <details>
                <summary>制品摘要与 SHA256</summary>
                <ul className="hash-list">
                  {report.artifacts.map((artifact) => (
                    <li key={artifact.relativePath}>
                      <strong>{artifact.name}</strong>
                      <code>{artifact.sha256}</code>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        ) : (
          <p className="empty-inline">暂无已生成的审阅报告。</p>
        )}
      </section>
      <section className="notice warning">
        <h3>未验证事项（Unverified Items）</h3>
        {unverified.length > 0 ? (
          <ul>
            {unverified.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        ) : (
          <p>当前证据未列出未验证事项。</p>
        )}
      </section>
    </div>
  );
}
