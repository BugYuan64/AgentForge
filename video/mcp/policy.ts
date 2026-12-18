import {
  PLATFORM_CONTROL_TOOLS,
  PLATFORM_WORKER_TOOLS,
  type PlatformToolSet,
} from "../../platform/mcp/policy.js";
import type { AgentRole } from "../contracts/index.js";

export const CONTROL_BOOTSTRAP_TOOLS = [
  "read_skill",
  "get_server_info",
  "preflight_check",
] as const;

export const DIRECT_TOOLS = [
  "list_templates",
  "get_component_catalog",
  "get_animation_primitives",
  "get_plugin_registry",
  "configure_plugins",
  "read_skill",
  "get_server_info",
  "create_project",
  "get_project_state",
  "update_storyboard",
  "upsert_shot",
  "delete_shot",
  "validate_storyboard",
  "import_asset",
  "delete_asset",
  "prune_unused_assets",
  "clear_cache",
  "cleanup_project_build",
  "analyze_audio_track",
  "sync_audio_timeline",
  "capture_ui_page",
  "record_web_scene",
  "search_resource_library",
  "validate_resource_pack",
  "import_library_asset",
  "apply_shot_preset",
  "render_blender_preset",
  "render_image_template",
  "render_shader",
  "render_manim_scene",
  "set_shot_props",
  "write_custom_shot",
  "write_custom_shots_batch",
  "write_shared_module",
  "compile_prompt_blueprint",
  "generate_reference",
  "import_reference",
  "inspect_reference",
  "render_reference_sheet",
  "compare_with_reference",
  "promote_reference_to_asset",
  "render_shot_still",
  "render_storyboard_preview_sheet",
  "render_shot_preview",
  "render_final",
  "get_render_status",
  "cancel_render",
  "verify_qc",
  "show_qc",
  "get_keyframes",
  "submit_review",
  "build_report",
  "show_report",
  "batch_render",
  "detect_agents",
  "preflight_check",
  "worker_run",
  "dispatch_worker",
  "dispatch_workers",
  "dispatch_pipeline",
  "rerun_shot",
  "get_run_status",
] as const;

const allTools = [...DIRECT_TOOLS, ...PLATFORM_CONTROL_TOOLS, ...PLATFORM_WORKER_TOOLS] as const;

export type McpToolName = (typeof allTools)[number];

export const ROLE_TOOL_ALLOWLIST: Record<AgentRole, readonly McpToolName[]> = {
  external_brain: [...DIRECT_TOOLS, ...PLATFORM_CONTROL_TOOLS],
  director: [
    "list_templates",
    "get_component_catalog",
    "get_animation_primitives",
    "get_plugin_registry",
    "get_server_info",
    "get_project_state",
    "search_resource_library",
    "validate_storyboard",
    "compile_prompt_blueprint",
    "inspect_reference",
    "render_reference_sheet",
  ],
  template_filler: [
    "get_component_catalog",
    "get_project_state",
    "search_resource_library",
    "set_shot_props",
    "compile_prompt_blueprint",
    "inspect_reference",
    "render_reference_sheet",
  ],
  shot_coder: [
    "get_component_catalog",
    "get_animation_primitives",
    "get_project_state",
    "search_resource_library",
    "write_custom_shot",
    "render_shot_still",
    "render_shot_preview",
    "inspect_reference",
    "compare_with_reference",
  ],
  visual_reviewer: [
    "get_project_state",
    "show_qc",
    "get_keyframes",
    "inspect_reference",
    "render_reference_sheet",
    "compare_with_reference",
    "submit_review",
  ],
  task_worker: [...PLATFORM_WORKER_TOOLS],
};

export interface McpScopeContext {
  role: AgentRole;
  boundProjectId?: string;
  boundShotId?: string;
}

export class ScopeViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeViolationError";
  }
}

export function isToolAllowedForRole(role: AgentRole, tool: McpToolName): boolean {
  return ROLE_TOOL_ALLOWLIST[role].includes(tool);
}

export function getAllowedToolsForSession(
  role: AgentRole,
  toolset: PlatformToolSet = "full",
): readonly McpToolName[] {
  if (role === "task_worker" || toolset === "worker") {
    return PLATFORM_WORKER_TOOLS;
  }
  if (role === "external_brain") {
    if (toolset === "control") return [...PLATFORM_CONTROL_TOOLS, ...CONTROL_BOOTSTRAP_TOOLS];
    if (toolset === "direct") return DIRECT_TOOLS;
  }
  return ROLE_TOOL_ALLOWLIST[role];
}

export function isToolAllowedForSession(
  role: AgentRole,
  toolset: PlatformToolSet,
  tool: McpToolName,
): boolean {
  return getAllowedToolsForSession(role, toolset).includes(tool);
}

export function assertScopeAccess(ctx: McpScopeContext, projectId?: string, shotId?: string): void {
  if (ctx.boundProjectId !== undefined && projectId !== ctx.boundProjectId) {
    const target = projectId === undefined ? "an unspecified project" : `project '${projectId}'`;
    throw new ScopeViolationError(
      `Role '${ctx.role}' is bound to project '${ctx.boundProjectId}' and cannot access ${target}.`,
    );
  }
  if (ctx.boundShotId !== undefined && shotId !== ctx.boundShotId) {
    const target = shotId === undefined ? "a project-wide operation" : `shot '${shotId}'`;
    throw new ScopeViolationError(
      `Role '${ctx.role}' is bound to shot '${ctx.boundShotId}' and cannot access ${target}.`,
    );
  }
}
