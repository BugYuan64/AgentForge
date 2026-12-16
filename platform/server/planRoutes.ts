import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  ArtifactSchema,
  CheckResultSchema,
  CreationProjectSchema,
  DomainPatchOperationSchema,
  EntityIdSchema,
  PLATFORM_ADVISORY_BUDGETS,
  PLATFORM_ENFORCED_BUDGETS,
  PlanRevisionSchema,
  PlanSchema,
  PlanTaskInputSchema,
  PlanTemplateSchema,
} from "../contracts/index.js";
import { platformShortId } from "../core/hash.js";
import { PlatformNotFoundError, PlatformRevisionConflictError } from "../core/store.js";
import { PlanValidationError, type PlatformRuntime } from "../orchestration/index.js";

export interface PlatformRouteResult {
  handled: boolean;
}

const prefix = "/api/platform";
const jsonLimit = 4 * 1024 * 1024;
const positiveInteger = z.number().int().positive().safe();
const metadataSchema = PlanRevisionSchema.pick({ author: true, reason: true }).partial();
const revisionInputSchema = metadataSchema.extend({
  tasks: z.array(PlanTaskInputSchema),
  basedOnCheckIds: PlanRevisionSchema.shape.basedOnCheckIds.optional(),
});
const cancelInputSchema = metadataSchema.pick({ reason: true });
const createProjectSchema = CreationProjectSchema.pick({
  name: true,
  goal: true,
  deliverables: true,
}).extend({
  id: EntityIdSchema.optional(),
  workspaceKinds: CreationProjectSchema.shape.workspaceKinds.default(["custom"]),
});
const createPlanSchema = revisionInputSchema.omit({ basedOnCheckIds: true }).extend({
  id: EntityIdSchema.optional(),
  title: PlanSchema.shape.title,
  templateId: EntityIdSchema.optional(),
  activate: z.boolean().optional(),
});
const mutatePlanSchema = z.discriminatedUnion("action", [
  revisionInputSchema.extend({ action: z.literal("append_tasks") }),
  revisionInputSchema.extend({
    action: z.literal("replace_pending"),
    cancelRunningReplaced: z.boolean().optional(),
  }),
  metadataSchema.extend({ action: z.literal("cancel_task"), taskId: EntityIdSchema }),
  metadataSchema.extend({
    action: z.literal("retry_task"),
    taskId: EntityIdSchema,
    resetAttemptCount: z.boolean().optional(),
  }),
]);
const startPlanSchema = z.object({
  runUntilSettled: z.boolean().optional(),
  detach: z.boolean().optional(),
  timeoutMs: positiveInteger.max(2_147_483_647).optional(),
});
const retryTaskSchema = metadataSchema.extend({ autoStart: z.boolean().optional() });
const artifactDecisionSchema = z.object({
  decision: z.enum(["accept", "reject"]),
  deliverableId: EntityIdSchema.optional(),
  expectedPlanRevision: positiveInteger.optional(),
  note: ArtifactSchema.shape.decisionNote,
});
const creativeReviewSchema = CheckResultSchema.pick({
  planId: true,
  taskId: true,
  attemptId: true,
  artifactId: true,
  blocking: true,
  summary: true,
  metrics: true,
  evidence: true,
}).extend({
  reviewer: z.string().min(1).max(80),
  verdict: z.enum(["passed", "failed"]),
});
const patchSchema = z.object({ patch: DomainPatchOperationSchema });
const eventQuerySchema = z.object({
  afterSeq: z.string().regex(/^\d+$/).pipe(z.coerce.number().int().nonnegative().safe()).optional(),
  limit: z.string().regex(/^\d+$/).pipe(z.coerce.number().int().positive().safe()).optional(),
});
const saveTemplateSchema = PlanTemplateSchema.pick({
  id: true,
  name: true,
  description: true,
  tags: true,
}).extend({ id: EntityIdSchema.optional(), planId: EntityIdSchema });
const instantiateTemplateSchema = z.object({
  projectId: EntityIdSchema,
  title: PlanSchema.shape.title.optional(),
  parameterOverrides: z
    .record(z.string(), PlanTaskInputSchema.shape.parameters.removeDefault())
    .optional(),
  author: metadataSchema.shape.author,
});

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(body);
}

async function readJson<Schema extends z.ZodTypeAny>(
  request: IncomingMessage,
  schema: Schema,
): Promise<z.output<Schema>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += buffer.length;
    if (bytes > jsonLimit) {
      request.resume();
      throw new PlanValidationError("JSON request body exceeds 4 MiB");
    }
    chunks.push(buffer);
  }
  let data: unknown = {};
  if (bytes > 0) {
    try {
      data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new PlanValidationError("Invalid JSON request body");
    }
  }
  return schema.parse(data);
}

function readId(value: string | undefined): string {
  return value === undefined ? "" : EntityIdSchema.parse(decodeURIComponent(value));
}

function errorStatus(error: unknown): number {
  if (error instanceof PlatformNotFoundError) return 404;
  if (error instanceof PlatformRevisionConflictError) return 409;
  if (
    error instanceof PlanValidationError ||
    error instanceof z.ZodError ||
    error instanceof URIError
  ) {
    return 400;
  }
  return 500;
}

type RouteResponse = [status: number, data: unknown];
type Route = [
  method: "GET" | "POST",
  path: RegExp,
  handle: (
    request: IncomingMessage,
    id: string,
    taskId: string,
    url: URL,
  ) => RouteResponse | Promise<RouteResponse>,
];

export function createPlatformRouteHandler(
  runtime: PlatformRuntime,
): (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<boolean> {
  const { store, adapters, artifacts, checks, workspaces, claims, planService, coordinator } =
    runtime;

  function planView(planId: string) {
    return { ...planService.getPlanView(planId), attempts: store.listAttempts({ planId }) };
  }

  function projectPlans(projectId: string) {
    return store.listPlans(projectId).map(({ id }) => planView(id));
  }

  const routes: Route[] = [
    [
      "GET",
      /^\/capabilities$/,
      () => [
        200,
        {
          adapters: adapters.probeAll(),
          capabilities: adapters.listCapabilities(),
          checkers: checks.listRegisteredCheckers(),
          workspaceKinds: workspaces.listRegisteredKinds(),
          claims: claims.listActiveClaims(),
          executorLeases: claims.listActiveExecutorLeases(),
          coordinatorLease: store.getCoordinatorLease(),
          budgets: {
            enforced: [...PLATFORM_ENFORCED_BUDGETS],
            advisory: [...PLATFORM_ADVISORY_BUDGETS],
          },
        },
      ],
    ],
    ["GET", /^\/projects$/, () => [200, { projects: store.listCreationProjects() }]],
    [
      "POST",
      /^\/projects$/,
      async (request) => {
        const body = await readJson(request, createProjectSchema);
        const id = body.id ?? platformShortId("project");
        const now = new Date().toISOString();
        const project = store.transaction(() => {
          if (store.getCreationProject(id)) {
            throw new PlatformRevisionConflictError(`Project '${id}' already exists`);
          }
          const saved = workspaces.ensureProjectWorkspaces(
            CreationProjectSchema.parse({ ...body, id, createdAt: now, updatedAt: now }),
          );
          store.appendPlatformEvent({
            projectId: id,
            type: "project.created",
            payload: { name: saved.name, workspaceKinds: saved.workspaceKinds },
          });
          return saved;
        });
        return [201, { project }];
      },
    ],
    [
      "GET",
      /^\/projects\/([^/]+)$/,
      (_request, projectId) => [
        200,
        {
          project: store.requireCreationProject(projectId),
          plans: projectPlans(projectId),
          artifacts: artifacts.listArtifacts({ projectId }),
          checks: checks.listChecks({ projectId }),
          claims: claims.listActiveClaims(projectId),
          events: store.listPlatformEvents({ projectId }),
        },
      ],
    ],
    [
      "GET",
      /^\/projects\/([^/]+)\/plans$/,
      (_request, projectId) => {
        store.requireCreationProject(projectId);
        return [200, { plans: projectPlans(projectId) }];
      },
    ],
    [
      "POST",
      /^\/projects\/([^/]+)\/plans$/,
      async (request, projectId) => {
        const body = await readJson(request, createPlanSchema);
        return [201, planService.createPlan({ ...body, projectId })];
      },
    ],
    [
      "GET",
      /^\/plans\/([^/]+)$/,
      (_request, planId) => {
        const view = planView(planId);
        const { projectId } = view.plan;
        const attemptIds = new Set(view.attempts.map(({ attemptId }) => attemptId));
        return [
          200,
          {
            ...view,
            checks: checks.listChecks({ planId }),
            artifacts: artifacts
              .listArtifacts({ projectId })
              .filter((artifact) => artifact.planId === planId),
            claims: claims
              .listActiveClaims(projectId)
              .filter(({ attemptId }) => attemptIds.has(attemptId)),
          },
        ];
      },
    ],
    [
      "POST",
      /^\/plans\/([^/]+)\/mutate$/,
      async (request, planId) => {
        const body = await readJson(request, mutatePlanSchema);
        switch (body.action) {
          case "append_tasks":
            return [200, planService.appendTasks(planId, body)];
          case "replace_pending": {
            const result = planService.replacePendingPlan(planId, body);
            coordinator.notifyReplacedTasks(planId, result.cancelledRunningTaskIds);
            return [200, result];
          }
          case "cancel_task": {
            const { taskId, author, reason } = body;
            const result = planService.cancelTask(planId, taskId, { author, reason });
            if (result.wasRunning) {
              return [
                200,
                { ...result, ...(await coordinator.cancelTask(planId, taskId, reason)) },
              ];
            }
            return [200, result];
          }
          case "retry_task": {
            const { taskId, author, reason } = body;
            return [
              200,
              {
                task: planService.retryTask(planId, taskId, {
                  author,
                  reason,
                  resetAttemptCount: body.resetAttemptCount,
                }),
              },
            ];
          }
        }
      },
    ],
    [
      "POST",
      /^\/plans\/([^/]+)\/start$/,
      async (request, planId) => {
        const { runUntilSettled, detach, timeoutMs } = await readJson(request, startPlanSchema);
        if (runUntilSettled === true) {
          return [200, await coordinator.runPlanUntilSettled(planId, { timeoutMs })];
        }
        coordinator.activateDraftPlan(planId);
        const background = await coordinator.ensureBackgroundCoordinator({
          detach: detach === true,
        });
        if (detach === true)
          return [200, { plan: planService.getPlanView(planId).plan, background }];
        const tick =
          background.ownerId === coordinator.ownerId ? coordinator.tick(planId) : undefined;
        return [200, { plan: planService.getPlanView(planId).plan, tick, background }];
      },
    ],
    [
      "POST",
      /^\/plans\/([^/]+)\/cancel$/,
      async (request, planId) => {
        const { reason } = await readJson(request, cancelInputSchema);
        return [200, { plan: await coordinator.cancelPlan(planId, reason) }];
      },
    ],
    [
      "POST",
      /^\/plans\/([^/]+)\/tasks\/([^/]+)\/cancel$/,
      async (request, planId, taskId) => {
        const { reason } = await readJson(request, cancelInputSchema);
        return [200, await coordinator.cancelTask(planId, taskId, reason)];
      },
    ],
    [
      "POST",
      /^\/plans\/([^/]+)\/tasks\/([^/]+)\/retry$/,
      async (request, planId, taskId) => {
        const { author = "studio", reason, autoStart } = await readJson(request, retryTaskSchema);
        const task = planService.retryTask(planId, taskId, { author, reason });
        const tick = autoStart === false ? undefined : coordinator.tick(planId);
        return [200, { task, tick }];
      },
    ],
    [
      "GET",
      /^\/projects\/([^/]+)\/artifacts$/,
      (_request, projectId) => {
        store.requireCreationProject(projectId);
        return [
          200,
          {
            artifacts: artifacts.listArtifacts({ projectId }),
            checks: checks.listChecks({ projectId }),
          },
        ];
      },
    ],
    [
      "POST",
      /^\/artifacts\/([^/]+)\/decision$/,
      async (request, artifactId) => {
        const { decision, deliverableId, expectedPlanRevision, note } = await readJson(
          request,
          artifactDecisionSchema,
        );
        if (decision === "reject") {
          return [200, { artifact: artifacts.rejectArtifact(artifactId, note ?? "") }];
        }
        try {
          return [
            200,
            artifacts.acceptArtifact(artifactId, { deliverableId, expectedPlanRevision, note }),
          ];
        } catch (error) {
          // The registry reports digest and input-hash mismatches as plain errors.
          if (
            error instanceof Error &&
            /^(Artifact integrity check failed for|Input artifact '.+' hash changed)/.test(
              error.message,
            )
          ) {
            throw new PlatformRevisionConflictError(error.message);
          }
          if (
            error instanceof Error &&
            /^Cannot accept (superseded|rejected) artifact /.test(error.message)
          ) {
            throw new PlanValidationError(error.message);
          }
          throw error;
        }
      },
    ],
    [
      "POST",
      /^\/projects\/([^/]+)\/reviews$/,
      async (request, projectId) => {
        const body = await readJson(request, creativeReviewSchema);
        store.requireCreationProject(projectId);
        return [201, { check: checks.recordCreativeReview({ ...body, projectId }) }];
      },
    ],
    [
      "POST",
      /^\/projects\/([^/]+)\/patches$/,
      async (request, projectId) => {
        const { patch } = await readJson(request, patchSchema);
        const result = await workspaces.applyDomainPatch(projectId, patch);
        return [result.ok ? 200 : 409, result];
      },
    ],
    [
      "GET",
      /^\/projects\/([^/]+)\/events$/,
      (_request, projectId, _taskId, url) => {
        const query = eventQuerySchema.parse({
          afterSeq: url.searchParams.get("afterSeq") ?? undefined,
          limit: url.searchParams.get("limit") ?? undefined,
        });
        store.requireCreationProject(projectId);
        return [200, { events: store.listPlatformEvents({ ...query, projectId }) }];
      },
    ],
    ["GET", /^\/templates$/, () => [200, { templates: store.listPlanTemplates() }]],
    [
      "POST",
      /^\/templates$/,
      async (request) => {
        const { planId, ...body } = await readJson(request, saveTemplateSchema);
        return [201, { template: planService.savePlanAsTemplate(planId, body) }];
      },
    ],
    [
      "POST",
      /^\/templates\/([^/]+)\/instantiate$/,
      async (request, templateId) => {
        const body = await readJson(request, instantiateTemplateSchema);
        return [201, planService.instantiateTemplate(templateId, body)];
      },
    ],
  ];

  return async (request, response, url) => {
    if (!url.pathname.startsWith(prefix)) return false;

    const path = url.pathname.slice(prefix.length);
    try {
      for (const [method, pattern, handle] of routes) {
        if (method !== request.method) continue;
        const match = pattern.exec(path);
        if (!match) continue;
        const [status, data] = await handle(request, readId(match[1]), readId(match[2]), url);
        sendJson(response, status, data);
        return true;
      }
      sendJson(response, 404, { error: "Platform route not found" });
    } catch (error) {
      sendJson(response, errorStatus(error), {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  };
}
