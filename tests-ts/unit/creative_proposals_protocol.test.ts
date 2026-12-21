import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentsConfigSchema,
  type CreativeDomain,
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  type DirectorMode,
  ExecutorDefinitionSchema,
  type ProjectState,
} from "../../domains/media/src/shared/contracts/index.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import {
  buildRolePrompt,
  parseRoleOutput,
} from "../../domains/media/src/video-code/orchestration/executors/apiAdapter.js";
import { ClaudeCodeCliAdapter } from "../../domains/media/src/video-code/orchestration/executors/cliAdapters.js";
import type {
  IRoleExecutor,
  RoleExecutionRequest,
} from "../../domains/media/src/video-code/orchestration/executors/types.js";
import { prepareIsolatedWorkerBundle } from "../../domains/media/src/video-code/orchestration/injector.js";
import { PipelineOrchestrator } from "../../domains/media/src/video-code/orchestration/orchestrator.js";
import { QcVerifier } from "../../domains/media/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/media/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/media/src/video-code/report.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const tempDirs: string[] = [];
const brief = "Introduce a modular desk lamp to design-conscious makers.";
const projectId = "creative-proposals";

function makeWorkspace() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-proposals-"));
  tempDirs.push(dataRoot);
  const workspace = new VideoWorkspace(dataRoot);
  const project = workspace.createProject({
    id: projectId,
    name: "Modular Desk Lamp",
    templateId: "tpl-product-promo",
  });
  return { workspace, project };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function proposalBundle(domain: CreativeDomain = "video"): CreativeProposalBundle {
  return {
    schemaVersion: 1,
    domain,
    briefSummary: brief,
    proposals: [
      {
        id: "assembly",
        title: "Assembly Diagram",
        styleDirection: "Orthographic technical linework on a ruled grid",
        flowStructure: ["Present the parts as an inventory", "Assemble the lamp from the base up"],
        differentiators: ["Number each joint", "Reveal the cable path through an exploded view"],
        toolingAndAssets: ["Source CAD model and vector annotations"],
        tradeoffs: "Makes assembly clear but conveys little about the room atmosphere.",
      },
      {
        id: "night",
        title: "After Dark",
        styleDirection: "Low-key photography with amber pools of light",
        flowStructure: [
          "Open on a dark workspace",
          "Reveal successive lighting moods through the maker's evening",
        ],
        differentiators: [
          "Use shadows to guide attention",
          "Show the lamp at different brightness settings",
        ],
        toolingAndAssets: ["Desk set and dimmable practical light"],
        tradeoffs: "Communicates the lighting experience while leaving some details in shadow.",
      },
      {
        id: "workbench",
        title: "Workbench Challenge",
        styleDirection: "Bold cut-paper collage with stencil typography",
        flowStructure: [
          "Pose three workspace constraints",
          "Compare a lamp configuration for each constraint",
          "Reveal the most flexible setup",
        ],
        differentiators: ["Center the maker's decisions", "Use silhouettes to compare reach"],
        toolingAndAssets: ["Paper textures and configuration silhouettes"],
        tradeoffs: "Highlights flexibility but needs additional artwork for each setup.",
      },
    ],
    recommendedProposalId: "assembly",
    comparisonSummary:
      "Assembly emphasizes construction, After Dark emphasizes lighting, and Workbench Challenge emphasizes configuration decisions.",
    openQuestions: [
      {
        id: "priority",
        question: "Should the audience first understand assembly or experience the lighting?",
        whyItMatters:
          "The answer determines whether to lead with part relationships or room atmosphere.",
        options: ["Assembly", "Lighting"],
      },
    ],
  };
}

function prepareRequest(directorMode?: DirectorMode): RoleExecutionRequest {
  const { workspace, project } = makeWorkspace();
  const bundle = prepareIsolatedWorkerBundle({
    repoRoot: process.cwd(),
    dataRoot: workspace.dataRoot,
    runId: "proposal-test",
    role: "director",
    directorMode,
    projectId,
    project,
    skills: [],
    taskBrief: brief,
  });
  return {
    role: "director",
    directorMode,
    projectId,
    project,
    brief,
    bundle,
    timeoutSec: 10,
    round: 1,
  };
}

describe("CreativeProposalBundleSchema", () => {
  it.each<CreativeDomain>(["video", "image", "modeling", "game"])(
    "accepts a three-proposal %s bundle with an open question",
    (domain) => {
      const valid = proposalBundle(domain);
      expect(CreativeProposalBundleSchema.parse(valid)).toEqual(valid);
    },
  );

  const invalidCases: Array<{
    name: string;
    issuePath: Array<string | number>;
    mutate: (bundle: CreativeProposalBundle) => void;
  }> = [
    {
      name: "fewer than three proposals",
      issuePath: ["proposals"],
      mutate: (bundle) => {
        bundle.proposals.pop();
      },
    },
    {
      name: "duplicate id",
      issuePath: ["proposals", 1, "id"],
      mutate: (bundle) => {
        bundle.proposals[1]!.id = bundle.proposals[0]!.id.toUpperCase();
      },
    },
    {
      name: "duplicate style direction",
      issuePath: ["proposals", 1, "styleDirection"],
      mutate: (bundle) => {
        bundle.proposals[1]!.styleDirection =
          bundle.proposals[0]!.styleDirection.toUpperCase().replaceAll(" ", "  ");
      },
    },
    {
      name: "duplicate flow structure",
      issuePath: ["proposals", 1, "flowStructure"],
      mutate: (bundle) => {
        bundle.proposals[1]!.flowStructure = bundle.proposals[0]!.flowStructure.map((step) =>
          step.toUpperCase(),
        );
      },
    },
    {
      name: "unknown recommended id",
      issuePath: ["recommendedProposalId"],
      mutate: (bundle) => {
        bundle.recommendedProposalId = "unknown";
      },
    },
    {
      name: "more than three questions",
      issuePath: ["openQuestions"],
      mutate: (bundle) => {
        bundle.openQuestions = Array.from({ length: 4 }, (_, index) => ({
          ...bundle.openQuestions[0]!,
          id: `question-${index}`,
        }));
      },
    },
  ];

  it.each(invalidCases)("rejects $name", ({ issuePath, mutate }) => {
    const invalid = proposalBundle();
    mutate(invalid);
    const result = CreativeProposalBundleSchema.safeParse(invalid);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map(({ path }) => path)).toContainEqual(issuePath);
  });
});

describe("director execution protocol", () => {
  it("stages the ideation output contract and requires style and flow diversity", () => {
    const { bundle } = prepareRequest("ideation");
    const task = fs.readFileSync(path.join(bundle.workerDir, "TASK_BRIEF.md"), "utf8");
    expect(bundle.directorMode).toBe("ideation");
    expect(task).toContain("output/proposals.json");
    expect(task).toContain("at least 3");
    expect(task).toContain("distinct creative proposals");
    expect(task).toContain("both `styleDirection` and the overall `flowStructure`");
    expect(task).toContain("`openQuestions`");
    expect(task).not.toContain("output/storyboard.json");
  });

  it("defaults to the existing storyboard output contract", () => {
    const req = prepareRequest();
    expect(req.bundle.directorMode).toBe("storyboard");
    expect(fs.readFileSync(path.join(req.bundle.workerDir, "TASK_BRIEF.md"), "utf8")).toContain(
      "output/storyboard.json",
    );
    const result = parseRoleOutput({ storyboard: req.project.storyboard }, req, "executor", 1);
    expect(result.storyboard).toEqual(req.project.storyboard);
  });

  it("prompts for the proposal schema in inline and file-based executors", () => {
    const req = prepareRequest("ideation");
    const inline = buildRolePrompt(req);
    for (const text of [
      "CreativeProposalBundleSchema",
      "3 to 6 proposals",
      "styleDirection and flowStructure",
      "recommendedProposalId",
      "comparisonSummary",
      "0 to 3 concise openQuestions",
      '"proposals":{...}',
    ]) {
      expect(inline).toContain(text);
    }
    expect(buildRolePrompt(req, true)).toContain('"outputFile":"output/proposals.json"');
    expect(buildRolePrompt(req, true, true)).toContain('"proposals":{...}');
  });

  it("parses both an inline envelope and a bare bundle without a storyboard", () => {
    const req = prepareRequest("ideation");
    const proposals = proposalBundle("game");
    const inline = parseRoleOutput(
      JSON.stringify({ summary: "Three game concepts", proposals }),
      req,
      "executor",
      1,
    );
    const bare = parseRoleOutput(proposals, req, "executor", 1);
    expect(inline.summary).toBe("Three game concepts");
    for (const result of [inline, bare]) {
      expect(result.proposals).toEqual(proposals);
      expect(result.storyboard).toBeUndefined();
    }
  });

  it("rejects an ideation response with fewer than three proposals", () => {
    const req = prepareRequest("ideation");
    const proposals = proposalBundle();
    proposals.proposals.pop();
    expect(() => parseRoleOutput({ proposals }, req, "executor", 1)).toThrow(/at least 3/i);
  });
});

function runCliFixture(req: RoleExecutionRequest, reply: unknown, file?: string) {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    queueMicrotask(() => {
      if (file) {
        fs.writeFileSync(path.join(req.bundle.workerDir, file), JSON.stringify(proposalBundle()));
      }
      child.stdout.end(JSON.stringify({ result: reply }));
      child.emit("close", 0, null);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  return new ClaudeCodeCliAdapter(
    "cli-fixture",
    ExecutorDefinitionSchema.parse({ kind: "claude_cli", binary: process.execPath }),
  ).execute(req);
}

describe("CLI proposal delivery", () => {
  it.each([
    { file: "output/proposals.json", reply: { summary: "File ready" } },
    {
      file: "output/alternate.json",
      reply: { summary: "File ready", outputFile: "output/alternate.json" },
    },
  ])("loads $file and records the output path", async ({ file, reply }) => {
    const req = prepareRequest("ideation");
    const result = await runCliFixture(req, reply, file);
    expect(result).toMatchObject({ ok: true, summary: "File ready", proposals: proposalBundle() });
    expect(result.outputFilePath).toBe(path.join(req.bundle.workerDir, file));
  });

  it("accepts inline proposals from a CLI", async () => {
    const req = prepareRequest("ideation");
    const result = await runCliFixture(req, { proposals: proposalBundle() });
    expect(result).toMatchObject({ ok: true, proposals: proposalBundle() });
    expect(result.outputFilePath).toBeUndefined();
  });

  it("rejects an outputFile outside the worker output directory", async () => {
    const req = prepareRequest("ideation");
    const result = await runCliFixture(req, { outputFile: "TASK_BRIEF.md" });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("inside the worker output directory"),
    });
  });
});

function makeOrchestrator() {
  const { workspace, project } = makeWorkspace();
  const proposals = proposalBundle("modeling");
  const execute = vi.fn<IRoleExecutor["execute"]>(async () => ({
    ok: true,
    executorId: "mock-director",
    durationMs: 1,
    summary: "Three modeling proposals",
    proposals,
    storyboard: { ...project.storyboard, title: "Unapproved storyboard" },
  }));
  const binding = { primary: "mock-director" };
  const orchestrator = new PipelineOrchestrator({
    workspace,
    repoRoot: process.cwd(),
    renderer: new VideoRenderer(workspace, { repoRoot: process.cwd() }),
    qcVerifier: new QcVerifier(workspace),
    reportBuilder: new ReportBuilder(workspace),
    config: AgentsConfigSchema.parse({
      executors: { "mock-director": { kind: "deterministic_local" } },
      workers: {
        director: binding,
        template_filler: binding,
        shot_coder: binding,
        visual_reviewer: binding,
      },
    }),
    executorOverrides: {
      "mock-director": {
        id: "mock-director",
        kind: "deterministic_local",
        isAvailable: () => true,
        execute,
      },
    },
  });
  return { workspace, project, execute, orchestrator, proposals };
}

const dispatchOptions = {
  projectId,
  triggeredBy: "external_brain",
  role: "director",
  directorMode: "ideation",
  brief,
  autoApply: true,
} as const;

function expectProjectUntouched(workspace: VideoWorkspace, original: ProjectState) {
  const current = workspace.loadProject(projectId);
  expect(current.storyboard).toEqual(original.storyboard);
  expect(current.revision).toBe(original.revision);
  expect(current.contentHash).toBe(original.contentHash);
}

describe("director ideation orchestration", () => {
  it("stages an ideation dry run and returns proposals without applying a storyboard", async () => {
    const { workspace, project, execute, orchestrator, proposals } = makeOrchestrator();
    const dryRun = await orchestrator.dispatchWorker({ ...dispatchOptions, dryRun: true });
    expect(dryRun.applied).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dryRun.isolatedWorkDir, "TASK_BRIEF.md"), "utf8")).toContain(
      "output/proposals.json",
    );

    const result = await orchestrator.dispatchWorker(dispatchOptions);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        directorMode: "ideation",
        bundle: expect.objectContaining({ directorMode: "ideation" }),
      }),
    );
    expect(result).toMatchObject({ proposals, applied: false, attempt: { status: "succeeded" } });
    expectProjectUntouched(workspace, project);
  });

  it("rejects a malformed bundle returned by a successful executor", async () => {
    const { workspace, project, execute, orchestrator, proposals } = makeOrchestrator();
    execute.mockResolvedValueOnce({
      ok: true,
      executorId: "mock-director",
      durationMs: 1,
      summary: "Incomplete",
      proposals: { ...proposals, proposals: proposals.proposals.slice(0, 2) },
    });
    await expect(orchestrator.dispatchWorker(dispatchOptions)).rejects.toThrow(
      /director failed.*|at least 3/i,
    );
    expectProjectUntouched(workspace, project);
  });

  it("forwards proposals through synchronous fan-out and records async proposal metadata", async () => {
    const { workspace, project, orchestrator, proposals } = makeOrchestrator();
    const { projectId, triggeredBy, ...task } = dispatchOptions;
    const batchOptions = { projectId, triggeredBy, tasks: [task] };
    const dispatched = await orchestrator.dispatchWorkers(batchOptions);
    expect(dispatched.results).toMatchObject([{ ok: true, applied: false, proposals }]);

    const single = orchestrator.startWorkerJob(dispatchOptions);
    const batch = orchestrator.startWorkerBatch(batchOptions);
    const completed = await orchestrator.waitForWorkerJobs([single.jobId, batch.jobs[0]!.jobId]);
    expect(completed.completed).toBe(true);
    expect(completed.jobs).toHaveLength(2);
    for (const job of completed.jobs) {
      expect(job).toMatchObject({
        status: "succeeded",
        applied: false,
        outputMeta: {
          proposalCount: 3,
          recommendedProposalId: "assembly",
          questionCount: 1,
          proposals,
        },
      });
    }
    expectProjectUntouched(workspace, project);
  });
});
