import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ArtifactSchema,
  ArtifactStatusSchema,
  CheckResultSchema,
  CreationProjectSchema,
  CreationProjectStatusSchema,
  DeliverableSpecSchema,
  DomainPatchOperationSchema,
  EntityIdSchema,
  PLATFORM_ADVISORY_BUDGETS,
  PLATFORM_ENFORCED_BUDGETS,
  PlanRevisionSchema,
  PlanSchema,
  PlanTaskInputSchema,
  PlanTemplateSchema,
  Sha256Schema,
  WorkspaceKindSchema,
} from "../contracts/index.js";
import { platformShortId } from "../core/hash.js";
import { PlatformNotFoundError, PlatformRevisionConflictError } from "../core/store.js";
import type { PlatformRuntime } from "../orchestration/index.js";
import { buildMcpErrorResult } from "./errorEnvelope.js";
import { PLATFORM_CONTROL_TOOLS, type PlatformControlToolName } from "./policy.js";

const optionalId = EntityIdSchema.optional();
const positiveInteger = z.number().int().positive().safe();
const objectRecord = z.record(z.string(), z.unknown());

function required<T>(value: T | undefined, field: string): T {
  if (value === undefined) throw new Error(`'${field}' is required for this action`);
  return value;
}

async function respond(
  toolName: PlatformControlToolName,
  action: () => unknown,
): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await action(), null, 2) }] };
  } catch (error) {
    return buildMcpErrorResult(error, toolName);
  }
}

export function registerPlatformControlTools(
  server: McpServer,
  runtime: PlatformRuntime,
  options?: {
    registerResources?: boolean;
    onToolRegistered?: (name: PlatformControlToolName) => void;
  },
): PlatformControlToolName[] {
  const {
    adapters,
    artifacts,
    checks,
    claims,
    coordinator,
    planService,
    resourceSets,
    store,
    workspaces,
  } = runtime;

  function capabilities() {
    const probeSnapshot = adapters.probeAll();
    return {
      adapters: probeSnapshot,
      capabilities: adapters.listCapabilities(),
      resourceSets: resourceSets.describe(probeSnapshot),
      checkers: checks.listRegisteredCheckers(),
      workspaceKinds: workspaces.listRegisteredKinds(),
      budgets: {
        enforced: [...PLATFORM_ENFORCED_BUDGETS],
        advisory: [...PLATFORM_ADVISORY_BUDGETS],
      },
    };
  }

  function events(filter: Parameters<typeof store.listPlatformEvents>[0] = {}) {
    const { afterSeq, limit = 100, ...scope } = filter;
    if (afterSeq !== undefined) return store.listPlatformEvents({ ...scope, afterSeq, limit });
    return store.listPlatformEvents({ ...scope, limit, order: "desc" }).reverse();
  }

  function planForProject(planId: string, projectId?: string) {
    const plan = store.getPlan(planId);
    if (!plan || (projectId !== undefined && plan.projectId !== projectId)) {
      throw new PlatformNotFoundError(`Plan '${planId}' was not found in the requested scope`);
    }
    return plan;
  }

  function runStatus(planId: string, afterSeq?: number, limit?: number) {
    const view = planService.getPlanView(planId);
    const projectId = view.plan.projectId;
    const attempts = store.listAttempts({ planId });
    const attemptIds = new Set(attempts.map(({ attemptId }) => attemptId));
    return {
      ...view,
      attempts,
      claims: claims
        .listActiveClaims(projectId)
        .filter(({ attemptId }) => attemptIds.has(attemptId)),
      executorLeases: claims
        .listActiveExecutorLeases()
        .filter(({ attemptId }) => attemptIds.has(attemptId)),
      coordinatorLease: store.getCoordinatorLease() ?? null,
      events: events({ projectId, planId, afterSeq, limit }),
    };
  }

  function artifactInProject(artifactId: string, projectId?: string) {
    const artifact = artifacts.getArtifact(artifactId);
    if (!artifact || (projectId !== undefined && artifact.projectId !== projectId)) {
      throw new PlatformNotFoundError(
        `Artifact '${artifactId}' was not found in the requested scope`,
      );
    }
    return artifact;
  }

  const registered: PlatformControlToolName[] = [];
  function register<Shape extends z.ZodRawShape>(
    name: PlatformControlToolName,
    description: string,
    inputSchema: Shape,
    action: (input: z.output<z.ZodObject<Shape>>) => unknown,
  ) {
    server.registerTool(name, { description, inputSchema: z.object(inputSchema) }, (input) =>
      respond(name, () => action(input)),
    );
    registered.push(name);
    options?.onToolRegistered?.(name);
  }

  if (options?.registerResources !== false) {
    const resources = [
      ["platform-capabilities", "videocreator://platform-capabilities", capabilities],
      [
        "plan-templates",
        "videocreator://plan-templates",
        () => ({ templates: store.listPlanTemplates() }),
      ],
    ] as const;
    for (const [name, address, read] of resources) {
      server.registerResource(name, address, { mimeType: "application/json" }, (uri) => ({
        contents: [
          { uri: uri.href, mimeType: "application/json", text: JSON.stringify(read(), null, 2) },
        ],
      }));
    }
  }

  register(
    PLATFORM_CONTROL_TOOLS[0],
    "Inspect supported workspace capabilities, adapter probes and active execution leases.",
    {
      workspaceKind: WorkspaceKindSchema.optional().describe("Filter by workspace kind."),
      includeTemplates: z.boolean().optional().describe("Include reusable plan templates."),
    },
    ({ workspaceKind, includeTemplates }) => {
      const snapshot = capabilities();
      return {
        adapters: snapshot.adapters.filter(
          (entry) => !workspaceKind || entry.workspaceKind === workspaceKind,
        ),
        capabilities: snapshot.capabilities.filter(
          (entry) => !workspaceKind || entry.workspaceKind === workspaceKind,
        ),
        resourceSets: snapshot.resourceSets.filter(
          (entry) => !workspaceKind || entry.workspaceKind === workspaceKind,
        ),
        checkers: snapshot.checkers,
        budgets: snapshot.budgets,
        workspaceKinds: snapshot.workspaceKinds.filter(
          (kind) => !workspaceKind || kind === workspaceKind,
        ),
        claims: claims.listActiveClaims(),
        executorLeases: claims.listActiveExecutorLeases(),
        ...(includeTemplates && {
          templates: store
            .listPlanTemplates()
            .filter(
              (template) => !workspaceKind || template.workspaceKinds.includes(workspaceKind),
            ),
        }),
      };
    },
  );

  register(
    PLATFORM_CONTROL_TOOLS[1],
    "Create or retrieve a creation project and manage its deliverables.",
    {
      action: z
        .enum(["create", "get", "list", "update_deliverables"])
        .describe("Project operation."),
      projectId: optionalId.describe("Project ID. Generated on create when omitted."),
      name: CreationProjectSchema.shape.name
        .optional()
        .describe("Project name required on create."),
      goal: CreationProjectSchema.shape.goal
        .optional()
        .describe("Project goal required on create."),
      workspaceKinds: CreationProjectSchema.shape.workspaceKinds
        .optional()
        .describe("Workspace kinds to initialize on create."),
      deliverables: z
        .array(DeliverableSpecSchema)
        .optional()
        .describe("Complete deliverable list."),
      status: CreationProjectStatusSchema.optional(),
    },
    (input) => {
      const { action, projectId, name, goal, workspaceKinds, deliverables, status } = input;
      switch (action) {
        case "create":
          return store.transaction(() => {
            const id = projectId ?? platformShortId("project");
            if (store.getCreationProject(id)) {
              throw new PlatformRevisionConflictError(`Project '${id}' already exists`);
            }
            const now = new Date().toISOString();
            const project = workspaces.ensureProjectWorkspaces(
              CreationProjectSchema.parse({
                id,
                name: required(name, "name"),
                goal: required(goal, "goal"),
                workspaceKinds: workspaceKinds ?? ["custom"],
                deliverables,
                status,
                createdAt: now,
                updatedAt: now,
              }),
            );
            store.appendPlatformEvent({
              projectId: id,
              type: "project.created",
              payload: { name: project.name, workspaceKinds: project.workspaceKinds },
            });
            return { project };
          });
        case "get": {
          const id = required(projectId, "projectId");
          const project = store.requireCreationProject(id);
          const projectArtifacts = artifacts.listArtifacts({ projectId: id });
          const byStatus = {
            staged: 0,
            candidate: 0,
            verified: 0,
            recorded: 0,
            accepted: 0,
            rejected: 0,
            superseded: 0,
            conflict: 0,
          };
          for (const artifact of projectArtifacts) byStatus[artifact.status] += 1;
          return {
            project,
            plans: store.listPlans(id),
            artifactSummary: { total: projectArtifacts.length, byStatus },
            events: events({ projectId: id }),
          };
        }
        case "list":
          return { projects: store.listCreationProjects() };
        case "update_deliverables": {
          const nextDeliverables = required(deliverables, "deliverables");
          const project = store.bumpCreationProjectRevision(
            required(projectId, "projectId"),
            (current) => ({
              ...current,
              deliverables: nextDeliverables,
            }),
          );
          return { project };
        }
      }
    },
  );

  register(
    PLATFORM_CONTROL_TOOLS[2],
    "Manage plans, task revisions and reusable plan templates.",
    {
      action: z
        .enum([
          "create",
          "get",
          "list",
          "append_tasks",
          "replace_pending",
          "cancel_task",
          "retry_task",
          "save_template",
          "instantiate_template",
        ])
        .describe("Plan, task, or template operation."),
      projectId: optionalId.describe("Project scope. Required to create or instantiate a plan."),
      planId: optionalId.describe("Plan ID. Generated on create when omitted."),
      title: PlanSchema.shape.title.optional().describe("Plan title required on create."),
      tasks: z
        .array(PlanTaskInputSchema)
        .optional()
        .describe("Tasks to create, append, or replace."),
      taskId: optionalId.describe("Task to cancel or retry."),
      author: PlanRevisionSchema.shape.author.optional(),
      reason: PlanRevisionSchema.shape.reason.optional(),
      basedOnCheckIds: PlanRevisionSchema.shape.basedOnCheckIds.optional(),
      cancelRunningReplaced: z.boolean().optional(),
      templateId: optionalId.describe("Template to use or ID of the new template."),
      templateName: PlanTemplateSchema.shape.name
        .optional()
        .describe("Name required when saving a template."),
      description: PlanTemplateSchema.shape.description.optional(),
      tags: PlanTemplateSchema.shape.tags.optional(),
      parameterOverrides: z
        .record(z.string(), objectRecord)
        .optional()
        .describe("Task parameters to override when instantiating a template, keyed by task ID."),
      activate: z.boolean().optional().describe("Activate the created or instantiated plan."),
    },
    async (input) => {
      const { action, projectId, title, author, reason, basedOnCheckIds, templateId, activate } =
        input;
      const change = { author, reason, basedOnCheckIds };
      switch (action) {
        case "create": {
          const create = {
            ...change,
            id: input.planId,
            projectId: required(projectId, "projectId"),
            title: required(title, "title"),
            tasks: input.tasks ?? [],
            templateId,
            activate,
          };
          return planService.createPlan(create);
        }
        case "list":
          if (projectId !== undefined) store.requireCreationProject(projectId);
          return { plans: store.listPlans(projectId) };
        case "instantiate_template": {
          const id = required(templateId, "templateId");
          const targetProjectId = required(projectId, "projectId");
          return store.transaction(() => {
            const instantiated = planService.instantiateTemplate(id, {
              projectId: targetProjectId,
              title,
              parameterOverrides: input.parameterOverrides,
              author,
            });
            return activate
              ? { ...instantiated, plan: coordinator.activateDraftPlan(instantiated.plan.id) }
              : instantiated;
          });
        }
      }

      const { id } = planForProject(required(input.planId, "planId"), projectId);
      switch (action) {
        case "get":
          return planService.getPlanView(id);
        case "append_tasks":
          return planService.appendTasks(id, { ...change, tasks: required(input.tasks, "tasks") });
        case "replace_pending": {
          const result = planService.replacePendingPlan(id, {
            ...change,
            tasks: required(input.tasks, "tasks"),
            cancelRunningReplaced: input.cancelRunningReplaced,
          });
          coordinator.notifyReplacedTasks(id, result.cancelledRunningTaskIds);
          return result;
        }
        case "cancel_task": {
          const taskId = required(input.taskId, "taskId");
          const result = planService.cancelTask(id, taskId, { author, reason });
          if (!result.wasRunning) return result;
          return { ...result, ...(await coordinator.cancelTask(id, taskId, reason)) };
        }
        case "retry_task":
          return {
            task: planService.retryTask(id, required(input.taskId, "taskId"), { author, reason }),
          };
        case "save_template":
          return {
            template: planService.savePlanAsTemplate(id, {
              id: templateId,
              name: required(input.templateName, "templateName"),
              description: input.description,
              tags: input.tags,
            }),
          };
      }
    },
  );

  register(
    PLATFORM_CONTROL_TOOLS[3],
    "Start, advance, inspect, cancel or recover platform execution.",
    {
      action: z
        .enum([
          "start",
          "tick",
          "run_until_settled",
          "status",
          "cancel_plan",
          "cancel_task",
          "recover",
        ])
        .describe("Execution operation."),
      planId: optionalId.describe("Plan to operate on."),
      projectId: optionalId.describe("Project scope. Uses its active plan if planId is omitted."),
      taskId: optionalId.describe("Task to cancel."),
      reason: PlanRevisionSchema.shape.reason.optional().describe("Reason for cancellation."),
      detach: z
        .boolean()
        .optional()
        .describe("Start a detached coordinator when starting the plan."),
      timeoutMs: positiveInteger
        .max(2_147_483_647)
        .optional()
        .describe("Wait limit for run_until_settled in milliseconds."),
      afterSeq: z
        .number()
        .int()
        .nonnegative()
        .safe()
        .optional()
        .describe("Return events after this sequence number."),
      limit: positiveInteger.optional().describe("Maximum number of events to return."),
    },
    async ({ action, planId, projectId, taskId, reason, detach, timeoutMs, afterSeq, limit }) => {
      if (action === "recover") return coordinator.recoverOrphanedState();
      if (action === "tick" && planId === undefined && projectId === undefined)
        return coordinator.tick();
      const requestedPlanId =
        planId ??
        (projectId === undefined
          ? undefined
          : store.requireCreationProject(projectId).activePlanId);
      const { id } = planForProject(required(requestedPlanId, "planId"), projectId);
      switch (action) {
        case "start": {
          const useDetach = detach ?? coordinator.hasDaemonScript();
          coordinator.activateDraftPlan(id);
          const background = await coordinator.ensureBackgroundCoordinator({ detach: useDetach });
          const tick =
            !useDetach &&
            (background.mode === "in_process_loop" || background.ownerId === coordinator.ownerId)
              ? coordinator.tick(id)
              : undefined;
          return {
            ...runStatus(id, afterSeq, limit),
            ...tick,
            background,
            launchedAttemptIds: tick?.launchedAttemptIds ?? [],
          };
        }
        case "tick":
          return coordinator.tick(id);
        case "run_until_settled":
          coordinator.activateDraftPlan(id);
          return coordinator.runPlanUntilSettled(id, { timeoutMs });
        case "status":
          return runStatus(id, afterSeq, limit);
        case "cancel_plan":
          return coordinator.cancelPlan(id, reason);
        case "cancel_task":
          return coordinator.cancelTask(id, required(taskId, "taskId"), reason);
      }
    },
  );

  register(
    PLATFORM_CONTROL_TOOLS[4],
    "Inspect or decide on artifacts, record reviews, and register direct deliverables.",
    {
      action: z
        .enum(["list", "get", "inspect", "accept", "reject", "record_review", "register_direct"])
        .describe("Artifact or review operation."),
      projectId: optionalId.describe("Project scope. Required for direct registration."),
      artifactId: optionalId.describe("Artifact to retrieve, inspect, review, or decide on."),
      kind: ArtifactSchema.shape.kind.optional().describe("Artifact kind to filter or register."),
      status: ArtifactStatusSchema.optional().describe("Filter listed artifacts by status."),
      expectedPlanRevision: positiveInteger
        .optional()
        .describe("Plan revision required for acceptance, if supplied."),
      expectedInputHashes: z
        .record(EntityIdSchema, Sha256Schema)
        .optional()
        .describe("Expected SHA-256 digests by input artifact ID when accepting."),
      deliverableId: optionalId.describe("Deliverable to associate with the accepted artifact."),
      note: ArtifactSchema.shape.decisionNote,
      reviewer: z.string().min(1).max(80).optional(),
      verdict: z.enum(["passed", "failed"]).optional().describe("Result of the recorded review."),
      summary: CheckResultSchema.shape.summary
        .optional()
        .describe("Summary of the recorded review."),
      blocking: z.boolean().optional(),
      planId: optionalId,
      taskId: optionalId,
      attemptId: optionalId,
      metrics: objectRecord.optional(),
      sourcePath: z
        .string()
        .min(1)
        .optional()
        .describe("Local file to register as a direct artifact."),
      filename: ArtifactSchema.shape.filename
        .optional()
        .describe("Artifact filename. Defaults to the source basename."),
      metadata: objectRecord.optional(),
    },
    (input) => {
      const { action, artifactId, projectId, kind, status, reviewer, note } = input;
      switch (action) {
        case "list":
          if (projectId !== undefined) store.requireCreationProject(projectId);
          return { artifacts: artifacts.listArtifacts({ projectId, kind, status }) };
        case "register_direct": {
          const sourcePath = required(input.sourcePath, "sourcePath");
          return artifacts.registerDirectArtifact({
            projectId: required(projectId, "projectId"),
            kind: required(kind, "kind"),
            sourcePath,
            filename: input.filename ?? path.basename(sourcePath),
            metadata: input.metadata,
          });
        }
        case "record_review": {
          const artifact =
            artifactId === undefined ? undefined : artifactInProject(artifactId, projectId);
          const id = projectId ?? required(artifact, "projectId").projectId;
          store.requireCreationProject(id);
          return {
            check: checks.recordCreativeReview({
              projectId: id,
              artifactId,
              reviewer: required(reviewer, "reviewer"),
              verdict: required(input.verdict, "verdict"),
              summary: required(input.summary, "summary"),
              blocking: input.blocking,
              planId: input.planId ?? artifact?.planId,
              taskId: input.taskId ?? artifact?.producerTaskId,
              attemptId: input.attemptId ?? artifact?.producerAttemptId,
              metrics: input.metrics,
            }),
          };
        }
      }

      const artifact = artifactInProject(required(artifactId, "artifactId"), projectId);
      switch (action) {
        case "get":
          return { artifact };
        case "inspect":
          return {
            artifact,
            checks: checks.listChecks({ projectId: artifact.projectId, artifactId: artifact.id }),
          };
        case "accept":
          return artifacts.acceptArtifact(artifact.id, {
            expectedPlanRevision: input.expectedPlanRevision,
            expectedInputHashes: input.expectedInputHashes,
            deliverableId: input.deliverableId,
            acceptedBy: reviewer,
            note,
          });
        case "reject":
          return { artifact: artifacts.rejectArtifact(artifact.id, note ?? "") };
      }
    },
  );

  register(
    PLATFORM_CONTROL_TOOLS[5],
    "Apply an optimistic-lock domain patch to a project workspace.",
    {
      projectId: EntityIdSchema.describe("Project that owns the target workspace."),
      patch: DomainPatchOperationSchema.describe(
        "Domain patch with the workspace ID and base revision.",
      ),
    },
    async ({ projectId, patch }) => {
      const result = await workspaces.applyDomainPatch(projectId, patch);
      return result.ok
        ? { ok: true, newRevision: result.newRevision, summary: result.summary }
        : { ok: false, conflict: result.conflict };
    },
  );

  return registered;
}
