import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadRootPluginRegistry, PluginRegistryError } from "../config/registryKernel.js";
import { isToolDisabled, ResourceDisabledError } from "../config/runtimeContext.js";
import {
  type AdapterEnvironmentProbe,
  ArtifactSchema,
  ArtifactStatusSchema,
  CheckResultSchema,
  CreationModeSchema,
  CreationProjectSchema,
  CreationProjectStatusSchema,
  DeliverableSpecSchema,
  DirectorModeSchema,
  DomainPatchOperationSchema,
  ENGINE_SELECTION_POLICY,
  EntityIdSchema,
  PLATFORM_ADVISORY_BUDGETS,
  PLATFORM_ENFORCED_BUDGETS,
  PlanDraftSchema,
  PlanRevisionSchema,
  PlanSchema,
  PlanTaskInputSchema,
  PlanTemplateSchema,
  PlatformExpertDomainSchema,
  PlatformSlotRoleSchema,
  PlatformVisualEvidenceBundleSchema,
  PromptEntryModeSchema,
  RoleModelSwitchScopeSchema,
  Sha256Schema,
  TaskControlGateSchema,
  TaskExecutorPolicySchema,
  WorkerAllocationSlotSchema,
  WorkflowNodeDefinitionSchema,
  WorkflowNodeDomainSchema,
  WorkflowNodeEnableApprovalError,
  WorkflowNodeOverrideEntrySchema,
  WorkflowNodeStageSchema,
  type WorkspaceKind,
  WorkspaceKindSchema,
} from "../contracts/index.js";
import { platformShortId } from "../core/hash.js";
import { resolveUserProjectDir } from "../core/projectRoots.js";
import { PlatformNotFoundError, PlatformRevisionConflictError } from "../core/store.js";
import type { PlatformRuntime } from "../orchestration/index.js";
import { listComputeBackends, switchResourceCompute } from "../resources/computeSession.js";
import { ComputeMountBindingSchema } from "../resources/contracts.js";
import {
  buildResourceCardsFromConfig,
  type ConfigResourceCardOptions,
  describeResourceFromConfig,
  type ResourceCardProbeSummary,
} from "../resources/resourceCard.js";
import {
  defaultBrainGatePort,
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
} from "../roles/index.js";
import {
  listRoleModelCatalog,
  loadPlatformExpertSlotConfig,
  loadPlatformRoleSlotConfig,
  switchRoleModel,
} from "../roles/shared/index.js";
import { collectWorkerSlotIds } from "../roles/worker/index.js";
import { buildMcpErrorResult } from "./errorEnvelope.js";
import { PLATFORM_CONTROL_TOOLS, type PlatformControlToolName } from "./policy.js";

const optionalId = EntityIdSchema.optional();
const positiveInteger = z.number().int().positive().safe();
const objectRecord = z.record(z.string(), z.unknown());

function required<T>(value: T | undefined, field: string): T {
  if (value === undefined) throw new Error(`'${field}' is required for this action`);
  return value;
}

function collectPlatformResourceProbes(probeSnapshot: readonly AdapterEnvironmentProbe[]) {
  const probesByKey = new Map<string, ResourceCardProbeSummary>();
  for (const adapter of probeSnapshot) {
    for (const tool of adapter.tools) {
      const disabled =
        isToolDisabled(tool.toolId) ||
        (!tool.available && /(?:^disabled\b|\bis disabled\b)/i.test(tool.detail));
      probesByKey.set(tool.toolId, {
        available: tool.available && !disabled,
        status: disabled ? "disabled" : tool.available ? "ready" : "blocked",
        resolvedPath: tool.resolvedPath?.slice(0, 500),
        detail: tool.detail.slice(0, 400),
      });
    }
  }
  return probesByKey;
}

async function respond(
  toolName: PlatformControlToolName,
  action: () => unknown,
): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await action(), null, 2) }] };
  } catch (error) {
    if (
      error instanceof WorkflowNodeEnableApprovalError ||
      error instanceof ResourceDisabledError
    ) {
      const details =
        error instanceof WorkflowNodeEnableApprovalError
          ? { pendingApproval: error.pendingApproval }
          : { category: error.category, resourceId: error.resourceId };
      const envelope = {
        ok: false,
        code: error.code,
        tool: toolName,
        message: error.message,
        details,
      };
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }],
      };
    }
    return buildMcpErrorResult(error, toolName);
  }
}

export function registerPlatformControlTools(
  server: McpServer,
  runtime: PlatformRuntime,
  options?: {
    repoRoot?: string;
    pluginsConfigPath?: string;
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
    workflowNodes,
    workspaces,
  } = runtime;

  const loadResourceRegistry = () =>
    loadRootPluginRegistry(runtime.repoRoot, {
      configPath: options?.pluginsConfigPath,
      hydrateContext: false,
    });

  function listResourceCards(
    filters: Omit<ConfigResourceCardOptions, "probesByKey" | "unified">,
    probeSnapshot?: readonly AdapterEnvironmentProbe[],
  ) {
    const { config, unified } = loadResourceRegistry();
    const probes =
      probeSnapshot ??
      (filters.domain
        ? adapters
            .listAdapters()
            .filter(
              (a) =>
                a.workspaceKind === filters.domain ||
                (filters.domain === "video" && a.workspaceKind === "image"),
            )
            .map((a) => a.probe())
        : adapters.probeAll());
    return buildResourceCardsFromConfig(config, {
      ...filters,
      unified,
      probesByKey: collectPlatformResourceProbes(probes),
    });
  }

  function inspectResourceCards(
    workspaceKind?: WorkspaceKind,
    probeSnapshot?: readonly AdapterEnvironmentProbe[],
  ) {
    try {
      return listResourceCards({ domain: workspaceKind }, probeSnapshot);
    } catch (error) {
      if (
        error instanceof PluginRegistryError &&
        error.message.startsWith("Root plugin registry file not found:")
      ) {
        return [];
      }
      throw error;
    }
  }

  function capabilities(workspaceKind?: WorkspaceKind, includeWorkflowNodes = false) {
    const probeSnapshot = adapters.probeAll();
    const matches = (entry: { workspaceKind?: WorkspaceKind }) =>
      !workspaceKind || entry.workspaceKind === workspaceKind;
    return {
      adapters: probeSnapshot.filter(matches),
      capabilities: adapters.listCapabilities().filter(matches),
      resourceSets: resourceSets.describe(probeSnapshot).filter(matches),
      resourceCards: inspectResourceCards(workspaceKind, probeSnapshot),
      checkers: checks.listRegisteredCheckers(),
      workspaceKinds: workspaces
        .listRegisteredKinds()
        .filter((kind) => !workspaceKind || kind === workspaceKind),
      creationModes: CreationModeSchema.options,
      engineSelectionPolicy: ENGINE_SELECTION_POLICY,
      expertSlots: {
        director: {
          ...loadPlatformExpertSlotConfig({ repoRoot: runtime.repoRoot, role: "director" }),
          modes: DirectorModeSchema.options,
        },
        visual_reviewer: loadPlatformExpertSlotConfig({
          repoRoot: runtime.repoRoot,
          role: "visual_reviewer",
        }),
      },
      roles: {
        director: loadPlatformExpertSlotConfig({ repoRoot: runtime.repoRoot, role: "director" }),
        visualReviewer: loadPlatformExpertSlotConfig({
          repoRoot: runtime.repoRoot,
          role: "visual_reviewer",
        }),
        workers: (() => {
          let configSlots: Record<string, unknown> | undefined;
          try {
            const loaded = loadRootPluginRegistry(runtime.repoRoot, { hydrateContext: false });
            configSlots = loaded.config.roles?.workers?.slots;
          } catch {
            // Optional registry file in isolated temp-dir tests.
          }
          const ids = collectWorkerSlotIds(configSlots);
          return Object.fromEntries(
            ids.map((roleId) => [
              roleId,
              loadPlatformRoleSlotConfig({ repoRoot: runtime.repoRoot, role: roleId }),
            ]),
          );
        })(),
      },
      gameEngines: !workspaceKind || workspaceKind === "game" ? runtime.listGameEngines() : [],
      ...(includeWorkflowNodes && {
        workflowNodes: workflowNodes
          .list()
          .filter(
            (node) =>
              !workspaceKind ||
              node.domain === workspaceKind ||
              node.domain === "cross_domain" ||
              (workspaceKind === "video" && node.domain === "image"),
          ),
      }),
      budgets: {
        enforced: [...PLATFORM_ENFORCED_BUDGETS],
        advisory: [...PLATFORM_ADVISORY_BUDGETS],
      },
    };
  }

  function workflowCatalog(filter?: Parameters<typeof workflowNodes.list>[0]) {
    return {
      nodes: workflowNodes.list(filter),
      localOverridePath: workflowNodes.resolveLocalOverridePath(),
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
      pendingDecisionGates: view.tasks.flatMap((task) => {
        const gate = task.controlGate;
        if (task.status !== "queued" || !gate?.controllable || gate.status !== "pending") return [];
        return [
          {
            ...gate,
            taskId: task.id,
            nodeTypeId: task.nodeTypeId ?? gate.nodeTypeId,
            title: task.title,
            readiness: task.readiness,
          },
        ];
      }),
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
      [
        "platform-capabilities",
        "videocreator://platform-capabilities",
        () => capabilities(undefined, true),
      ],
      [
        "control-resource-cards",
        "videocreator://resource-cards",
        () => ({ schemaVersion: 1, domain: "control", cards: inspectResourceCards() }),
      ],
      ["workflow-nodes", "videocreator://workflow-nodes", workflowCatalog],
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
    "Inspect workspace capabilities and adapter probes, list or describe resources, or manage role and executor models.",
    {
      action: z
        .enum([
          "inspect",
          "list_models",
          "switch_model",
          "list_resources",
          "describe_resource",
          "list_compute",
          "switch_compute",
        ])
        .optional()
        .describe(
          "Default 'inspect'. List or describe resources, list model or compute backends, or probe and persist a model or compute selection.",
        ),
      workspaceKind: WorkspaceKindSchema.optional().describe("Filter by workspace kind."),
      resourceId: z.string().min(1).max(80).optional(),
      computeTarget: z.string().trim().min(1).max(80).optional(),
      mounts: z.record(z.string(), ComputeMountBindingSchema).optional(),
      category: z.string().min(1).max(64).optional(),
      onlyEnabled: z.boolean().optional(),
      includeExecutors: z.boolean().optional(),
      includeTemplates: z.boolean().optional().describe("Include reusable plan templates."),
      includeWorkflowNodes: z
        .boolean()
        .optional()
        .describe("Include workflow nodes for the selected domain."),
      scope: RoleModelSwitchScopeSchema.optional(),
      role: PlatformSlotRoleSchema.optional(),
      candidateId: z.string().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
      setAsLastUsed: z.boolean().optional(),
      allocationSet: z.array(WorkerAllocationSlotSchema).min(1).optional(),
      target: z.enum(["auto", "local", "base"]).optional(),
      note: z.string().optional(),
      probeMode: z.enum(["fast", "live"]).optional(),
    },
    async ({
      action,
      workspaceKind,
      resourceId,
      computeTarget,
      mounts,
      category,
      onlyEnabled,
      includeExecutors,
      includeTemplates,
      includeWorkflowNodes,
      scope,
      role,
      candidateId,
      executorId,
      model,
      effort,
      setAsLastUsed,
      allocationSet,
      target,
      note,
      probeMode,
    }) => {
      if (action === "list_resources") {
        const cards = listResourceCards({
          domain: workspaceKind,
          category,
          onlyEnabled,
          includeExecutors,
        });
        return { count: cards.length, cards };
      }
      if (action === "describe_resource") {
        const id = required(resourceId?.trim() || undefined, "resourceId");
        const { config, unified } = loadResourceRegistry();
        const probesByKey = collectPlatformResourceProbes(
          adapters.probeAll({ requiredTools: [id] }),
        );
        const card = describeResourceFromConfig(config, id, probesByKey, unified);
        if (!card) throw new PlatformNotFoundError(`Resource '${id}' was not found`);
        return card;
      }
      if (action === "list_compute") {
        return listComputeBackends({
          repoRoot: runtime.repoRoot,
          configPath: options?.pluginsConfigPath,
          resourceId: resourceId?.trim() || undefined,
          probeMode: probeMode ?? "fast",
        });
      }
      if (action === "switch_compute") {
        return switchResourceCompute({
          repoRoot: runtime.repoRoot,
          configPath: options?.pluginsConfigPath,
          resourceId: required(resourceId?.trim() || undefined, "resourceId"),
          backendId: required(computeTarget, "computeTarget"),
          mounts,
          note,
          probeMode,
        });
      }
      if (action === "list_models") {
        return listRoleModelCatalog({
          repoRoot: runtime.repoRoot,
          configPath: options?.pluginsConfigPath,
          probeContext: {
            probeMode: probeMode ?? "fast",
            probeAgyCatalog: probeMode === "live",
          },
        });
      }
      if (action === "switch_model") {
        const effectiveScope =
          scope ?? (allocationSet ? "worker_allocation_set" : role ? "role_candidate" : "executor");
        return switchRoleModel({
          repoRoot: runtime.repoRoot,
          configPath: options?.pluginsConfigPath,
          target,
          request: {
            scope: effectiveScope,
            role,
            candidateId,
            executorId,
            ...(effectiveScope === "worker_allocation_set"
              ? { allocationSet }
              : { model: required(model, "model") }),
            effort,
            setAsLastUsed,
            note,
          },
          probeContext: {
            probeMode: "live",
            probeAgyCatalog: true,
            forceRefresh: true,
          },
        });
      }
      return {
        ...capabilities(workspaceKind, includeWorkflowNodes),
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
      creationMode: CreationModeSchema.optional(),
      projectDir: CreationProjectSchema.shape.projectDir.describe(
        "Absolute path to the user's project working directory so build artifacts and outputs stay in the user's directory.",
      ),
      gameEngine: optionalId.describe("Engine ID for the game workspace."),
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
            const resolvedProjectDir = input.projectDir
              ? resolveUserProjectDir(input.projectDir, {
                  repoRoot: options?.repoRoot ?? process.cwd(),
                  forbidRepoRoot: true,
                })
              : undefined;
            const now = new Date().toISOString();
            let project = workspaces.ensureProjectWorkspaces(
              CreationProjectSchema.parse({
                id,
                name: required(name, "name"),
                goal: required(goal, "goal"),
                workspaceKinds: workspaceKinds ?? ["custom"],
                creationMode: input.creationMode,
                projectDir: resolvedProjectDir,
                deliverables,
                status,
                createdAt: now,
                updatedAt: now,
              }),
            );
            const game = project.workspaceRefs.find((ref) => ref.kind === "game");
            if (input.gameEngine && game) {
              game.metadata.engine = input.gameEngine;
              project = store.saveCreationProject(project, project.revision);
            }
            store.appendPlatformEvent({
              projectId: id,
              type: "project.created",
              payload: {
                name: project.name,
                workspaceKinds: project.workspaceKinds,
                ...(resolvedProjectDir ? { projectDir: resolvedProjectDir } : {}),
              },
            });
            const modeGate = defaultBrainGatePort.evaluateCreationMode({
              creationMode: input.creationMode,
            });
            return modeGate.advisory
              ? { project, creationModeAdvisory: modeGate.advisory }
              : { project };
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
    "Manage workflow nodes, plans, task revisions and reusable templates. Resolve pending decision gates.",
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
          "resolve_gate",
          "list_workflow_nodes",
          "configure_workflow_nodes",
          "dispatch_director",
          "import_plan_draft",
        ])
        .describe("Plan, task, template, or single-instance director operation."),
      projectId: optionalId.describe("Project scope. Required to create or instantiate a plan."),
      planId: optionalId.describe("Plan ID. Generated on create when omitted."),
      title: PlanSchema.shape.title.optional().describe("Plan title required on create."),
      creationMode: CreationModeSchema.optional().describe(
        "Override the project creation mode for this plan.",
      ),
      tasks: z
        .array(
          PlanTaskInputSchema.extend({ controlGate: TaskControlGateSchema.partial().optional() }),
        )
        .optional()
        .describe("Tasks to create, append, or replace."),
      taskId: optionalId.describe("Task to cancel, retry or resolve."),
      selectedOptionIds: z.array(z.string().min(1)).min(1).optional(),
      patchParameters: objectRecord.optional(),
      patchExecutorPolicy: TaskExecutorPolicySchema.partial().optional(),
      userNotes: TaskControlGateSchema.shape.userNotes,
      domain: WorkflowNodeDomainSchema.optional(),
      stage: WorkflowNodeStageSchema.optional(),
      enabledOnly: z.boolean().optional(),
      controllableOnly: z.boolean().optional(),
      workflowNodes: z.array(WorkflowNodeDefinitionSchema).optional(),
      workflowNodeOverrides: z.array(WorkflowNodeOverrideEntrySchema).optional(),
      userApprovedEnableToggle: z
        .boolean()
        .optional()
        .describe("Set true only after explicit user approval for enable changes."),
      approvalNote: z.string().optional(),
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
      directorMode: DirectorModeSchema.optional(),
      expertDomain: PlatformExpertDomainSchema.optional(),
      brief: z.string().optional(),
      entryMode: PromptEntryModeSchema.optional(),
      userStyleNotes: z.string().optional(),
      candidateId: z.string().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      skills: z.array(z.string()).optional(),
      dryRun: z.boolean().optional(),
      planDraft: objectRecord.optional(),
    },
    async (input) => {
      const { action, projectId, title, author, reason, basedOnCheckIds, templateId, activate } =
        input;
      const change = { author, reason, basedOnCheckIds };
      switch (action) {
        case "list_workflow_nodes":
          return workflowCatalog({
            domain: input.domain,
            stage: input.stage,
            enabledOnly: input.enabledOnly,
            controllableOnly: input.controllableOnly,
          });
        case "configure_workflow_nodes":
          return workflowNodes.patchLocalOverrides({
            nodes: input.workflowNodes,
            overrides: input.workflowNodeOverrides,
            userApprovedEnableToggle: input.userApprovedEnableToggle,
            approvalNote: input.approvalNote,
          });
        case "dispatch_director": {
          const targetProjectId = projectId ?? "control-default";
          return defaultDirectorRolePort.dispatch({
            repoRoot: runtime.repoRoot,
            dataRoot: runtime.dataRoot,
            configPath: options?.pluginsConfigPath,
            projectId: targetProjectId,
            domain: input.expertDomain ?? "cross_domain",
            mode: input.directorMode ?? "plan",
            brief: required(input.brief, "brief"),
            entryMode: input.entryMode,
            userStyleNotes: input.userStyleNotes,
            capabilitiesSnapshot: capabilities(),
            candidateId: input.candidateId,
            executorId: input.executorId,
            model: input.model,
            effort: input.effort,
            skills: input.skills,
            dryRun: input.dryRun,
          });
        }
        case "import_plan_draft": {
          const targetProjectId = required(projectId, "projectId");
          const draft = PlanDraftSchema.parse(required(input.planDraft, "planDraft"));
          const mappedTasks = draft.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            capability: t.capability,
            objective: t.objective,
            workspaceKind: t.workspaceKind ?? ("custom" as const),
            dependsOn: t.dependsOn,
            parameters: {
              ...t.parameters,
              ...(t.skills.length ? { skills: t.skills } : {}),
              ...(t.highMotionRisk ? { highMotionRisk: true } : {}),
            },
            outputSpec: {
              ...t.outputSpec,
              kind:
                typeof t.outputSpec.kind === "string" && t.outputSpec.kind.trim()
                  ? t.outputSpec.kind.trim()
                  : "other",
            },
            checks: t.checks.map((checkerId) => ({ checkerId, required: true, params: {} })),
          }));
          const created = planService.createPlan({
            ...change,
            id: input.planId,
            projectId: targetProjectId,
            title: title ?? draft.title,
            creationMode: input.creationMode,
            tasks: mappedTasks,
            activate: activate === true,
          });
          return { ...created, importedDraft: draft };
        }
        case "create": {
          const create = {
            ...change,
            id: input.planId,
            projectId: required(projectId, "projectId"),
            title: required(title, "title"),
            creationMode: input.creationMode,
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
              creationMode: input.creationMode,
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
        case "resolve_gate":
          return planService.resolveControlGate(id, required(input.taskId, "taskId"), {
            selectedOptionIds: required(input.selectedOptionIds, "selectedOptionIds"),
            patchParameters: input.patchParameters,
            patchExecutorPolicy: input.patchExecutorPolicy,
            userNotes: input.userNotes,
            resolvedBy: author,
          });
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
          "dispatch_visual_review",
        ])
        .describe("Execution or single-instance visual review operation."),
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
      evidence: objectRecord.optional(),
      brief: z.string().optional(),
      candidateId: z.string().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      dryRun: z.boolean().optional(),
    },
    async ({
      action,
      planId,
      projectId,
      taskId,
      reason,
      detach,
      timeoutMs,
      afterSeq,
      limit,
      evidence,
      brief,
      candidateId,
      executorId,
      model,
      effort,
      dryRun,
    }) => {
      if (action === "dispatch_visual_review") {
        const parsedEvidence = PlatformVisualEvidenceBundleSchema.parse({
          ...(evidence ?? {}),
          ...(projectId && !evidence?.projectId ? { projectId } : {}),
        });
        return defaultVisualReviewerRolePort.review({
          repoRoot: runtime.repoRoot,
          dataRoot: runtime.dataRoot,
          configPath: options?.pluginsConfigPath,
          evidence: parsedEvidence,
          brief,
          candidateId,
          executorId,
          model,
          effort,
          dryRun,
        });
      }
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
