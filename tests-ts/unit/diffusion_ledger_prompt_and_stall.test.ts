import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduceDiffusionQueryHandlers } from "../../domains/video/src/mcp/handlers/produce/diffusionQueryHandlers.js";
import type { MediaProduceHandlerContext } from "../../domains/video/src/mcp/handlers/produce/shared.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { ensureDiffusionJobRecordFromStart } from "../../domains/video/src/video-diffusion/diffusionService.js";
import {
  DiffusionJobLedger,
  type DiffusionJobRecord,
} from "../../domains/video/src/video-diffusion/jobLedger.js";
import {
  type VideoGenJobResult,
  VideoGenProviderRegistry,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import { PluginRegistryConfigSchema } from "../../platform/contracts/pluginRegistry.js";

const timestamp = "2026-12-22T12:00:00.000Z";
const prompt = "  A slow dolly past a secret garden.\n雪 falls at dusk.  ";
const negativePrompt = "Watermarks, text, and sudden camera movement.";
const legacyRecord: DiffusionJobRecord = {
  jobId: "local-job",
  providerId: "ledger-test-video",
  providerJobId: "remote-job",
  mode: "t2v",
  stage: "draft",
  promptHash: "prompt-hash",
  negativePromptHash: "negative-prompt-hash",
  refHashes: {},
  cacheKey: "cache-key",
  status: "queued",
  createdAt: timestamp,
  updatedAt: timestamp,
};

describe("diffusion ledger prompts and poll metadata", () => {
  let projectDir: string;
  let ledger: DiffusionJobLedger;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-diffusion-ledger-"));
    ledger = new DiffusionJobLedger(path.join(projectDir, "diffusion"));
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it("persists positive and negative prompt text exactly", () => {
    ledger.upsert({ ...legacyRecord, prompt, negativePrompt });

    expect(new DiffusionJobLedger(ledger.diffusionDir).get(legacyRecord.jobId)).toMatchObject({
      prompt,
      negativePrompt,
    });
  });

  it("reads legacy jobs that only have prompt hashes", () => {
    fs.mkdirSync(ledger.diffusionDir, { recursive: true });
    fs.writeFileSync(
      ledger.filePath,
      JSON.stringify({ schemaVersion: 1, revision: 0, updatedAt: timestamp, jobs: [legacyRecord] }),
    );

    const record = ledger.get(legacyRecord.jobId);
    expect(record).toMatchObject(legacyRecord);
    expect(record).not.toHaveProperty("prompt");
    expect(record).not.toHaveProperty("negativePrompt");
  });

  it("stores the submitted prompts when starting a diffusion job", () => {
    const job = ensureDiffusionJobRecordFromStart(ledger, {
      jobId: "started-job",
      providerId: legacyRecord.providerId,
      mode: "t2v",
      stage: "draft",
      prompt,
      negativePrompt,
      refHashes: {},
      cacheKey: "started-cache-key",
      now: timestamp,
    });

    expect(ledger.get(job.jobId)).toMatchObject({ prompt, negativePrompt, status: "running" });
  });

  it("persists the latest poll metrics and sample metadata for non-polling status", async () => {
    ledger.upsert({
      ...legacyRecord,
      sampleInfo: { width: 864, serverIgnoredFirstFrame: true },
    });
    const provider = {
      id: legacyRecord.providerId,
      name: "Ledger test provider",
      kind: "http_api",
      enabled: true,
      modes: ["t2v"],
    } as const;
    const config = PluginRegistryConfigSchema.parse({ videoProviders: [provider] });
    const providerRegistry = new VideoGenProviderRegistry();
    const pollStatus = vi.fn<() => Promise<VideoGenJobResult & { progress?: number }>>();
    providerRegistry.register({
      id: provider.id,
      kind: provider.kind,
      probe: () => ({ available: true, status: "ready", detail: "Test provider" }),
      generate: () => {
        throw new Error("This test only polls status.");
      },
      pollStatus,
    });
    pollStatus
      .mockResolvedValueOnce({
        providerId: provider.id,
        status: "queued",
        progress: 0,
        queueElapsedSec: 12,
        sampleInfo: { height: 480, serverIgnoredFirstFrame: false },
      })
      .mockResolvedValueOnce({ providerId: provider.id, status: "running", progress: 42 });
    const dataRoot = path.join(projectDir, "data");
    const handlers = createProduceDiffusionQueryHandlers({
      repoRoot: process.cwd(),
      dataRoot,
      workspace: new VideoWorkspace(dataRoot),
      providerRegistry,
      readLegacyConfig: () => config,
      activeDiffusionControllers: new Map(),
    } as MediaProduceHandlerContext);
    const args = { projectDir, jobId: legacyRecord.jobId };
    const sampleInfo = {
      width: 864,
      height: 480,
      serverIgnoredFirstFrame: true,
      queueElapsedSec: 12,
    };

    const queued = await handlers.diffusion_status!("", { ...args, poll: true });
    expect(queued.data).toMatchObject({ job: { sampleInfo: { ...sampleInfo, progress: 0 } } });

    await handlers.diffusion_status!("", { ...args, poll: true });
    const saved = await handlers.diffusion_status!("", args);
    const expected = { status: "running", sampleInfo: { ...sampleInfo, progress: 42 } };
    expect(saved.data).toMatchObject({ job: expected });
    expect(new DiffusionJobLedger(ledger.diffusionDir).get(legacyRecord.jobId)).toMatchObject(
      expected,
    );
    expect(pollStatus).toHaveBeenCalledTimes(2);
  });
});
