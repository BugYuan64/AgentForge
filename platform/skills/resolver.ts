import fs from "node:fs";
import path from "node:path";
import { loadRootPluginRegistry } from "../config/registryKernel.js";
import { isSkillDisabled, ResourceDisabledError } from "../config/runtimeContext.js";
import type { PlatformExpertDomain } from "../contracts/expertSlots.js";
import type { RoleInstanceTarget } from "../contracts/roles.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import { defaultToolDriverRegistry, type ToolDriverRegistry } from "../plugins/toolDriver.js";
import { defaultDirectorProfileRegistry } from "../roles/director/profileRegistry.js";
import { type DomainSkillEntry, discoverDomainSkills } from "./loader.js";
import {
  formatSkillDesignationSection,
  type SkillCatalogEntryLike,
  type StagedSkillRecord,
  stageDesignatedSkills,
} from "./staging.js";

export interface MatchedStyleSkill {
  skillId: string;
  name: string;
  domain?: string;
  score: number;
  matchedKeywords: string[];
  description: string;
}

export interface MatchDomainStyleSkillsOptions {
  repoRoot: string;
  domain: string;
  taskText: string;
  skillSearchRoots?: readonly string[];
  skillCatalog?: readonly SkillCatalogEntryLike[];
  configPath?: string;
  maxMatches?: number;
}

export interface MatchDomainStyleSkillsResult {
  matchedStyleSkillIds: string[];
  matches: MatchedStyleSkill[];
  availableStyleSkillIds: string[];
  skippedDisabledStyleSkillIds: string[];
}

export interface ResolveRoleSkillsOptions {
  repoRoot: string;
  targetDir: string;
  domain?: string;
  role?: RoleInstanceTarget;
  taskMode?: string;
  /** Job content brief used for strictly on-demand style skill matching when `autoMatchStyles` is enabled. */
  taskBrief?: string;
  /** Optional explicit user style notes concatenated with `taskBrief` for on-demand style matching. */
  userStyleNotes?: string;
  /** Explicitly requested skills (throws ResourceDisabledError if any is disabled). */
  explicitSkills?: readonly string[];
  /** Mandatory role/domain skills that MUST stage unless explicitly disabled by governance. */
  requiredSkills?: readonly string[];
  /** Default/slot-level skills (disabled entries are rejected if explicit, or skipped if auto-discovered). */
  defaultSkills?: readonly string[];
  /** Style skills explicitly requested on demand. Passing an array (including `[]`) disables auto-matching. */
  styleSkills?: readonly string[];
  /** When true (and `styleSkills === undefined`), matches domain `styles/` skills strictly against `taskBrief`/`userStyleNotes`. */
  autoMatchStyles?: boolean;
  /** Maximum number of style skills auto-matched from job content (default: 2). */
  maxAutoMatchedStyles?: number;
  /** Active tool driver IDs whose `workerSkillRefs` should be auto-attached. */
  toolDriverIds?: readonly string[];
  toolDriverRegistry?: ToolDriverRegistry;
  skillSearchRoots?: readonly string[];
  skillCatalog?: readonly SkillCatalogEntryLike[];
  /** Optional plugins config path to read persisted disabled skills when RuntimeContext was not hydrated. */
  configPath?: string;
  /** Whether to auto-discover `always_for_role` and `auto_on_domain_task` skills from `skillSearchRoots`. Defaults to true when `role` is specified. */
  autoDiscoverByMetadata?: boolean;
}

export type SkillStyleMode =
  | "neutral_prompt_driven"
  | "explicit_style_skills"
  | "auto_matched_style_skills";

export interface ResolvedRoleSkillsResult {
  resolvedSkillIds: string[];
  autoMatchedSkillIds: string[];
  roleInstance?: string;
  styleMode: SkillStyleMode;
  matchedStyleSkillIds: string[];
  autoMatchedStyleSkillIds: string[];
  availableStyleSkillIds: string[];
  resolvedByTier: {
    role: string[];
    domain: string[];
    style: string[];
    platform: string[];
  };
  skippedDisabledSkills: string[];
  stagedSkills: StagedSkillRecord[];
  stagedSkillPaths: string[];
  driverReferenceHints: Array<{ toolId: string; skillId: string; referencePath?: string }>;
  skillSection: string;
}

function collectDisabledSkillSet(options: {
  repoRoot: string;
  configPath?: string;
  skillCatalog?: readonly SkillCatalogEntryLike[];
}): Set<string> {
  const disabled = new Set<string>();
  for (const entry of options.skillCatalog ?? []) {
    if (entry.enabled === false) disabled.add(entry.id);
  }
  const rootPath = path.resolve(options.repoRoot, options.configPath ?? "agentforge.plugins.json");
  if (fs.statSync(rootPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const loaded = loadRootPluginRegistry(options.repoRoot, {
        configPath: rootPath,
        hydrateContext: false,
      });
      for (const skill of loaded.config.skills) {
        if (skill.enabled === false) disabled.add(skill.id);
      }
    } catch {
      // Allow isolated temp fixtures without valid root registry.
    }
  }
  return disabled;
}

function matchesDomain(entry: DomainSkillEntry, domain: string | undefined): boolean {
  if (!domain) return false;
  const normDomain = domain.trim().toLowerCase();
  const aliasSet = new Set<string>([normDomain]);
  if (normDomain === "media") aliasSet.add("video");
  if (normDomain === "video") aliasSet.add("media");
  const entryDomains = new Set<string>(
    [entry.domain, ...(entry.domains ?? [])]
      .filter((d): d is string => Boolean(d))
      .map((d) => d.trim().toLowerCase()),
  );
  if (entryDomains.size === 0) return false;
  for (const d of aliasSet) {
    if (entryDomains.has(d)) return true;
  }
  return false;
}

function parseRoleTarget(role: string): {
  baseRole: string;
  instance?: string;
  normalized: string;
} {
  const normalized = role.trim().toLowerCase();
  const colonIdx = normalized.indexOf(":");
  if (colonIdx > 0) {
    return {
      baseRole: normalized.slice(0, colonIdx),
      instance: normalized.slice(colonIdx + 1) || undefined,
      normalized,
    };
  }
  return { baseRole: normalized, normalized };
}

function matchesRole(entry: DomainSkillEntry, role: string | undefined): boolean {
  if (!role || !entry.targetRoles?.length) return false;
  const parsed = parseRoleTarget(role);
  return entry.targetRoles.some((target) => {
    const t = target.trim().toLowerCase();
    return t === parsed.normalized || t === parsed.baseRole;
  });
}

function matchesTaskMode(entry: DomainSkillEntry, taskMode: string | undefined): boolean {
  if (!entry.taskModes?.length) return true;
  if (!taskMode) return true;
  const norm = taskMode.trim().toLowerCase();
  return entry.taskModes.some((mode) => mode.trim().toLowerCase() === norm);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultSearchRootsForDomain(domain: string): string[] {
  const norm = domain.trim().toLowerCase();
  const profile =
    defaultDirectorProfileRegistry.get(norm as PlatformExpertDomain) ??
    (norm === "video" ? defaultDirectorProfileRegistry.get("media") : undefined);
  return profile?.defaultSkillSearchRoots?.() ?? [];
}

function resolveContainedSkillRoots(
  repoRoot: string,
  skillSearchRoots: readonly string[],
): string[] {
  const absRoots: string[] = [];
  for (const rawRoot of skillSearchRoots) {
    try {
      const resolved = path.isAbsolute(rawRoot)
        ? path.resolve(rawRoot)
        : resolveContainedPlatformPath(repoRoot, rawRoot);
      const rel = path.relative(repoRoot, resolved);
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        absRoots.push(resolved);
      }
    } catch {
      // Ignore out-of-tree roots.
    }
  }
  return absRoots;
}

function matchesStyleKeyword(normalizedText: string, keyword: string): boolean {
  const normKw = keyword.trim().toLowerCase();
  if (normKw.length < 2) return false;
  const isAsciiOnly = /^[\x20-\x7e]+$/.test(normKw);
  if (!isAsciiOnly) {
    return normalizedText.includes(normKw);
  }
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(normKw)}(?:$|[^a-z0-9])`, "i");
  return pattern.test(normalizedText);
}

/**
 * Matches a domain's expandable `skills/styles/` catalog strictly against job content.
 * Returns zero matches for style-neutral briefs, guaranteeing domain-level neutrality while
 * automatically supporting newly dropped style skills with zero code changes.
 */
export function matchDomainStyleSkills(
  options: MatchDomainStyleSkillsOptions,
): MatchDomainStyleSkillsResult {
  const repoRoot = path.resolve(options.repoRoot);
  const searchRoots = options.skillSearchRoots?.length
    ? options.skillSearchRoots
    : defaultSearchRootsForDomain(options.domain);
  const absRoots = resolveContainedSkillRoots(repoRoot, searchRoots);
  const discovered = discoverDomainSkills(absRoots).filter(
    (entry) =>
      (entry.tier === "style" || entry.kind === "style") && matchesDomain(entry, options.domain),
  );

  const disabledSet = collectDisabledSkillSet({
    repoRoot,
    configPath: options.configPath,
    skillCatalog: options.skillCatalog,
  });
  const isDisabled = (skillId: string) => isSkillDisabled(skillId) || disabledSet.has(skillId);

  const availableStyleSkillIds: string[] = [];
  const skippedDisabledStyleSkillIds: string[] = [];
  const enabledStyles: DomainSkillEntry[] = [];
  for (const entry of discovered) {
    if (isDisabled(entry.id)) {
      skippedDisabledStyleSkillIds.push(entry.id);
      continue;
    }
    availableStyleSkillIds.push(entry.id);
    enabledStyles.push(entry);
  }

  const normalizedText = options.taskText.trim().toLowerCase();
  if (!normalizedText) {
    return {
      matchedStyleSkillIds: [],
      matches: [],
      availableStyleSkillIds,
      skippedDisabledStyleSkillIds,
    };
  }

  const maxMatches = Math.max(1, options.maxMatches ?? 2);
  const scored: MatchedStyleSkill[] = [];
  for (const entry of enabledStyles) {
    let score = 0;
    const matchedKeywords: string[] = [];

    const idVariants = [entry.id, entry.id.replace(/^style-/, "")].filter(
      (candidate) => candidate.length >= 4,
    );
    for (const variant of [...new Set(idVariants)]) {
      if (matchesStyleKeyword(normalizedText, variant)) {
        score += 10;
        matchedKeywords.push(variant);
        break;
      }
    }

    for (const kw of entry.styleKeywords ?? []) {
      if (matchesStyleKeyword(normalizedText, kw)) {
        const cleanKw = kw.trim();
        if (!matchedKeywords.includes(cleanKw)) {
          score += 3 + Math.min(4, Math.floor(cleanKw.length / 4));
          matchedKeywords.push(cleanKw);
        }
      }
    }

    if (score > 0) {
      scored.push({
        skillId: entry.id,
        name: entry.name,
        domain: entry.domain,
        score,
        matchedKeywords,
        description: entry.description,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.skillId.localeCompare(b.skillId));
  const top = scored.slice(0, maxMatches);
  return {
    matchedStyleSkillIds: top.map((m) => m.skillId),
    matches: top,
    availableStyleSkillIds,
    skippedDisabledStyleSkillIds,
  };
}

/**
 * Unified kernel SkillResolver shared by Director, Visual Reviewer, and Worker pools:
 * 1. Resolves universal role-core skills (`always_for_role`, style-neutral)
 * 2. Resolves domain × role workflow skills (`auto_on_domain_task`, strictly style-neutral)
 * 3. Loads domain `styles/` skills ONLY on demand (explicit `styleSkills` OR job-content match when `autoMatchStyles` is true)
 * 4. Merges explicit workflow and active ToolDriver `workerSkillRefs`
 * 5. Strictly enforces disabled-skill governance across both RuntimeContext and root registry
 * 6. Stages authorized skills into the isolated task directory.
 */
export function resolveRoleTaskSkills(options: ResolveRoleSkillsOptions): ResolvedRoleSkillsResult {
  const repoRoot = path.resolve(options.repoRoot);
  const disabledSet = collectDisabledSkillSet({
    repoRoot,
    configPath: options.configPath,
    skillCatalog: options.skillCatalog,
  });
  const isDisabled = (skillId: string) => isSkillDisabled(skillId) || disabledSet.has(skillId);

  const driverRefs = options.toolDriverIds?.length
    ? (options.toolDriverRegistry ?? defaultToolDriverRegistry).collectWorkerSkillRefs(
        options.toolDriverIds,
      )
    : { skillIds: [], referenceHints: [] };

  const explicitStyleIds = [...new Set(options.styleSkills ?? [])];
  const explicitIds = [
    ...new Set([...(options.explicitSkills ?? []), ...explicitStyleIds, ...driverRefs.skillIds]),
  ];
  for (const id of explicitIds) {
    if (isDisabled(id)) {
      throw new ResourceDisabledError("skills", id);
    }
  }

  const absRoots = options.skillSearchRoots?.length
    ? resolveContainedSkillRoots(repoRoot, options.skillSearchRoots)
    : [];
  const discovered = absRoots.length ? discoverDomainSkills(absRoots) : [];
  const discoveredById = new Map(discovered.map((entry) => [entry.id, entry] as const));

  const autoMatchedSkillIds: string[] = [];
  const skippedDisabledSkills: string[] = [];
  const shouldAutoDiscover =
    options.autoDiscoverByMetadata ?? (options.role !== undefined && absRoots.length > 0);

  if (shouldAutoDiscover && discovered.length > 0) {
    for (const entry of discovered) {
      // Never auto-load style skills through role/domain default discovery.
      if (entry.tier === "style" || entry.kind === "style") continue;
      const isRoleCore = entry.loadPolicy === "always_for_role" && matchesRole(entry, options.role);
      const isDomainWorkflow =
        entry.loadPolicy === "auto_on_domain_task" &&
        matchesDomain(entry, options.domain) &&
        matchesRole(entry, options.role) &&
        matchesTaskMode(entry, options.taskMode);
      if (!isRoleCore && !isDomainWorkflow) continue;
      if (isDisabled(entry.id)) {
        skippedDisabledSkills.push(entry.id);
        continue;
      }
      autoMatchedSkillIds.push(entry.id);
    }
  }

  const autoMatchedStyleSkillIds: string[] = [];
  let availableStyleSkillIds: string[] = [];
  if (options.domain && absRoots.length > 0) {
    const jobText = [options.taskBrief, options.userStyleNotes].filter(Boolean).join("\n").trim();
    const shouldMatchStyles =
      options.autoMatchStyles === true && options.styleSkills === undefined && jobText.length > 0;
    const styleLookup = matchDomainStyleSkills({
      repoRoot,
      domain: options.domain,
      taskText: shouldMatchStyles ? jobText : "",
      skillSearchRoots: options.skillSearchRoots,
      skillCatalog: options.skillCatalog,
      configPath: options.configPath,
      maxMatches: options.maxAutoMatchedStyles,
    });
    availableStyleSkillIds = styleLookup.availableStyleSkillIds;
    if (shouldMatchStyles) {
      autoMatchedStyleSkillIds.push(...styleLookup.matchedStyleSkillIds);
    }
  }

  const matchedStyleSkillIds = [...new Set([...explicitStyleIds, ...autoMatchedStyleSkillIds])];
  const styleMode: SkillStyleMode =
    matchedStyleSkillIds.length === 0
      ? "neutral_prompt_driven"
      : explicitStyleIds.length > 0
        ? "explicit_style_skills"
        : "auto_matched_style_skills";

  const defaultAllowedIds: string[] = [];
  for (const id of options.defaultSkills ?? []) {
    if (isDisabled(id)) {
      skippedDisabledSkills.push(id);
      continue;
    }
    defaultAllowedIds.push(id);
  }

  const activeRequiredIds: string[] = [];
  for (const id of options.requiredSkills ?? []) {
    if (isDisabled(id)) {
      skippedDisabledSkills.push(id);
      continue;
    }
    activeRequiredIds.push(id);
  }

  const resolvedSkillIds = [
    ...new Set([
      ...activeRequiredIds,
      ...autoMatchedSkillIds,
      ...defaultAllowedIds,
      ...explicitIds,
      ...autoMatchedStyleSkillIds,
    ]),
  ];

  const resolvedByTier = {
    role: [] as string[],
    domain: [] as string[],
    style: [] as string[],
    platform: [] as string[],
  };
  for (const skillId of resolvedSkillIds) {
    const entry = discoveredById.get(skillId);
    if (entry) {
      resolvedByTier[entry.tier].push(skillId);
    } else if (matchedStyleSkillIds.includes(skillId)) {
      resolvedByTier.style.push(skillId);
    } else {
      resolvedByTier.platform.push(skillId);
    }
  }

  const stagedSkills = resolvedSkillIds.length
    ? stageDesignatedSkills({
        repoRoot,
        targetDir: options.targetDir,
        skills: resolvedSkillIds,
        skillCatalog: options.skillCatalog,
        skillSearchRoots: options.skillSearchRoots,
      })
    : [];
  if (activeRequiredIds.length > 0) {
    const stagedNames = new Set(stagedSkills.map((item) => item.name));
    const missingRequired = activeRequiredIds.filter((id) => !stagedNames.has(id));
    if (missingRequired.length > 0) {
      throw new Error(
        `Required role/domain skill(s) failed to stage: ${missingRequired.join(", ")} (roots: ${(options.skillSearchRoots ?? []).join(", ") || "none"})`,
      );
    }
  }
  const stagedSkillPaths = stagedSkills.map((item) => item.stagedSkillPath);

  const driverHintsSection = driverRefs.referenceHints.length
    ? [
        "## Selected Tool Driver Compatibility Guides",
        ...driverRefs.referenceHints.map((hint) =>
          hint.referencePath
            ? `- \`${hint.toolId}\`: read \`skills/${hint.skillId}/${hint.referencePath}\``
            : `- \`${hint.toolId}\`: read \`skills/${hint.skillId}/SKILL.md\``,
        ),
      ].join("\n")
    : "";
  const stylePolicySection =
    styleMode === "neutral_prompt_driven"
      ? [
          "## Default Style Policy (Style-Neutral · Prompt-Driven)",
          "- No domain style skill is loaded (`styleMode: neutral_prompt_driven`). Keep domain defaults strictly style-neutral with zero preset aesthetic, palette, or theme bias.",
          "- Follow the user's concrete prompt content and staged specifications faithfully end-to-end through this domain's standard workflow.",
        ].join("\n")
      : [
          "## Active On-Demand Style Policy (User Prompt Precedence)",
          `- Active on-demand style skill(s) (\`styleMode: ${styleMode}\`): ${matchedStyleSkillIds.map((id) => `\`${id}\``).join(", ")}.`,
          "- Apply their craft discipline within this domain's workflow, while giving explicit user prompt directives strict precedence on any conflict.",
        ].join("\n");

  const skillSection = [
    formatSkillDesignationSection(stagedSkills),
    stylePolicySection,
    driverHintsSection,
  ]
    .filter(Boolean)
    .join("\n\n");

  const parsedRole = options.role ? parseRoleTarget(options.role) : undefined;
  return {
    resolvedSkillIds,
    autoMatchedSkillIds,
    ...(parsedRole?.instance ? { roleInstance: parsedRole.instance } : {}),
    styleMode,
    matchedStyleSkillIds,
    autoMatchedStyleSkillIds,
    availableStyleSkillIds,
    resolvedByTier,
    skippedDisabledSkills: [...new Set(skippedDisabledSkills)],
    stagedSkills,
    stagedSkillPaths,
    driverReferenceHints: driverRefs.referenceHints,
    skillSection,
  };
}
