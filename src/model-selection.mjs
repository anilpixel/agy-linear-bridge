const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const MODEL_ID_SAFE_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Friendly shorthands mapped to exact `agy models` IDs and family templates.
 */
const FIXED_MODEL_ALIASES = new Map([
  ["opus", "claude-opus-5-5-high"],
  ["claude-opus", "claude-opus-5-5-high"],
  ["opus-5.5", "claude-opus-5-5-high"],
  ["opus-low", "claude-opus-5-5-low"],
  ["opus-medium", "claude-opus-5-5-medium"],
  ["opus-high", "claude-opus-5-5-high"],
  ["sonnet", "claude-sonnet-5-5-high"],
  ["claude-sonnet", "claude-sonnet-5-5-high"],
  ["sonnet-5.5", "claude-sonnet-5-5-high"],
  ["sonnet-low", "claude-sonnet-5-5-low"],
  ["sonnet-medium", "claude-sonnet-5-5-medium"],
  ["sonnet-high", "claude-sonnet-5-5-high"],
  ["hydrogen", "gemini-4-hydrogen-high"],
  ["gemini-hydrogen", "gemini-4-hydrogen-high"],
  ["hydrogen-low", "gemini-4-hydrogen-low"],
  ["hydrogen-medium", "gemini-4-hydrogen-medium"],
  ["hydrogen-high", "gemini-4-hydrogen-high"],
  ["hydrogen-xhigh", "gemini-4-hydrogen-xhigh"],
  ["carbon", "gemini-4-carbon-high"],
  ["gemini-carbon", "gemini-4-carbon-high"],
  ["carbon-low", "gemini-4-carbon-low"],
  ["carbon-medium", "gemini-4-carbon-medium"],
  ["carbon-high", "gemini-4-carbon-high"],
  ["neon", "gemini-4-neon-high"],
  ["gemini-neon", "gemini-4-neon-high"],
  ["neon-low", "gemini-4-neon-low"],
  ["neon-medium", "gemini-4-neon-medium"],
  ["neon-high", "gemini-4-neon-high"],
  ["neon-xhigh", "gemini-4-neon-xhigh"],
  ["orchestrator", "gemini-pro-orchestrator"],
  ["orchestrator-carbon", "gemini-pro-orchestrator"],
  ["orchestrator-neon", "gemini-pro-orchestrator-neon"],
  ["orchestrator-argon", "gemini-pro-orchestrator-argon"],
]);

const FAMILY_EFFORT_BASES = new Map([
  ["opus", { base: "claude-opus-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["claude-opus", { base: "claude-opus-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["opus-5.5", { base: "claude-opus-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["sonnet", { base: "claude-sonnet-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["claude-sonnet", { base: "claude-sonnet-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["sonnet-5.5", { base: "claude-sonnet-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["hydrogen", { base: "gemini-4-hydrogen", efforts: new Set(["low", "medium", "high", "xhigh"]) }],
  ["gemini-hydrogen", { base: "gemini-4-hydrogen", efforts: new Set(["low", "medium", "high", "xhigh"]) }],
  ["carbon", { base: "gemini-4-carbon", efforts: new Set(["low", "medium", "high"]) }],
  ["gemini-carbon", { base: "gemini-4-carbon", efforts: new Set(["low", "medium", "high"]) }],
  ["neon", { base: "gemini-4-neon", efforts: new Set(["low", "medium", "high", "xhigh"]) }],
  ["gemini-neon", { base: "gemini-4-neon", efforts: new Set(["low", "medium", "high", "xhigh"]) }],
]);

/**
 * Strip fenced markdown code blocks so usage examples inside issue bodies do not hijack routing.
 */
function stripFencedCode(raw) {
  return String(raw || "").replace(/```[\s\S]*?```/g, " ");
}

/**
 * Normalize an effort value into one of `low|medium|high|xhigh|max`, or `""` if invalid.
 */
export function normalizeEffort(raw) {
  const val = String(raw || "")
    .trim()
    .toLowerCase();
  return VALID_EFFORTS.has(val) ? val : "";
}

/**
 * Resolve a model shorthand alias or full model ID, applying `effort` to family shorthands when compatible.
 */
export function normalizeModelSpec(rawModel, rawEffort = "") {
  const effort = normalizeEffort(rawEffort);
  const spec = String(rawModel || "").trim();
  if (!spec) {
    return { model: "", effort };
  }

  const lowered = spec.toLowerCase();
  const family = FAMILY_EFFORT_BASES.get(lowered);
  if (family) {
    if (effort && family.efforts.has(effort)) {
      return { model: `${family.base}-${effort}`, effort };
    }
    if (effort && effort === "max" && family.efforts.has("xhigh")) {
      return { model: `${family.base}-xhigh`, effort };
    }
    return {
      model: `${family.base}-high`,
      effort: effort || "high",
    };
  }

  const fixed = FIXED_MODEL_ALIASES.get(lowered);
  if (fixed) {
    const suffixMatch = fixed.match(/-(low|medium|high|xhigh)$/);
    return {
      model: fixed,
      effort: effort || (suffixMatch ? suffixMatch[1] : ""),
    };
  }

  if (!MODEL_ID_SAFE_RE.test(spec)) {
    return { model: "", effort };
  }

  return { model: spec, effort };
}

function parseSingleTextDirective(text) {
  const cleaned = stripFencedCode(text);
  if (!cleaned.trim()) {
    return { model: "", effort: "" };
  }

  let rawModel = "";
  let rawEffort = "";

  // Match bracketed directives: [model: opus], [model: hydrogen, effort: xhigh], [model=carbon]
  const bracketRe = /\[([^\]]{2,120})\]/g;
  for (const match of cleaned.matchAll(bracketRe)) {
    const inside = match[1];
    const modelPair = inside.match(/\bmodel\s*[:=]\s*([A-Za-z0-9._-]+)/i);
    const effortPair = inside.match(/\beffort\s*[:=]\s*(low|medium|high|xhigh|max)\b/i);
    if (modelPair?.[1]) {
      rawModel = modelPair[1];
      if (effortPair?.[1]) {
        rawEffort = effortPair[1];
      }
      break;
    }
    if (!rawEffort && effortPair?.[1]) {
      rawEffort = effortPair[1];
    }
  }

  // Fallback to CLI-style flags in comment text: `--model opus --effort medium`
  if (!rawModel) {
    const flagModel = cleaned.match(/(?:^|\s)--model(?:=|\s+)([A-Za-z0-9._-]+)/i);
    if (flagModel?.[1]) {
      rawModel = flagModel[1];
    }
  }
  if (!rawEffort) {
    const flagEffort = cleaned.match(
      /(?:^|\s)--effort(?:=|\s+)(low|medium|high|xhigh|max)\b/i
    );
    if (flagEffort?.[1]) {
      rawEffort = flagEffort[1];
    }
  }

  return normalizeModelSpec(rawModel, rawEffort);
}

/**
 * Extract model and reasoning effort overrides from text blocks and Linear issue labels.
 */
export function parseModelDirective({ texts = [], labels = [] } = {}) {
  let pickedModel = "";
  let pickedEffort = "";
  let source = null;

  for (const text of texts) {
    const parsed = parseSingleTextDirective(text);
    if (parsed.model && !pickedModel) {
      pickedModel = parsed.model;
      if (parsed.effort && !pickedEffort) {
        pickedEffort = parsed.effort;
      }
      source = "directive";
      break;
    }
    if (parsed.effort && !pickedEffort) {
      pickedEffort = parsed.effort;
      source = source || "directive";
    }
  }

  if (!pickedModel || !pickedEffort) {
    const normalizedLabels = (Array.isArray(labels) ? labels : [])
      .map((l) => (typeof l === "string" ? l : l?.name || ""))
      .map((s) => s.trim())
      .filter(Boolean);

    let labelModelRaw = "";
    let labelEffortRaw = "";
    for (const label of normalizedLabels) {
      const mMatch = label.match(/^model\s*[:=]\s*([A-Za-z0-9._-]+)$/i);
      if (mMatch?.[1] && !labelModelRaw) {
        labelModelRaw = mMatch[1];
      }
      const eMatch = label.match(/^effort\s*[:=]\s*(low|medium|high|xhigh|max)$/i);
      if (eMatch?.[1] && !labelEffortRaw) {
        labelEffortRaw = eMatch[1];
      }
    }

    if (labelModelRaw && !pickedModel) {
      const norm = normalizeModelSpec(labelModelRaw, pickedEffort || labelEffortRaw);
      pickedModel = norm.model;
      if (norm.effort && !pickedEffort) {
        pickedEffort = norm.effort;
      }
      source = "label";
    } else if (labelEffortRaw && !pickedEffort) {
      pickedEffort = normalizeEffort(labelEffortRaw);
      source = source || "label";
    }
  }

  return {
    model: pickedModel,
    effort: pickedEffort,
    source,
  };
}

/**
 * Resolve effective `--model` and `--effort` across inline directives, WORKFLOW.md, projects.json, and env defaults.
 */
export function resolveModelSelection({
  commentText = "",
  issueTitle = "",
  issueDescription = "",
  issueLabels = [],
  workflowFrontmatter = {},
  project = null,
  projectsConfig = null,
  launcherConfig = null,
  existingSession = null,
  isResume = false,
} = {}) {
  const commentDirective = parseModelDirective({ texts: [commentText] });
  if (commentDirective.model) {
    return {
      model: commentDirective.model,
      effort: commentDirective.effort,
      source: "comment",
    };
  }

  if (isResume) {
    const prevModel = String(existingSession?.resolvedModel || "").trim();
    const prevEffort = normalizeEffort(existingSession?.resolvedEffort);
    const resumeEffort = commentDirective.effort || prevEffort || normalizeEffort(launcherConfig?.defaultEffort);
    if (prevModel) {
      const norm = normalizeModelSpec(prevModel, resumeEffort);
      return {
        model: norm.model,
        effort: norm.effort,
        source: commentDirective.effort ? "comment-effort+session" : "session",
      };
    }
    if (launcherConfig?.defaultModel) {
      const norm = normalizeModelSpec(launcherConfig.defaultModel, resumeEffort);
      return {
        model: norm.model,
        effort: norm.effort,
        source: "default",
      };
    }
    return { model: "", effort: resumeEffort, source: resumeEffort ? "effort-only" : null };
  }

  const issueDirective = parseModelDirective({
    texts: [issueTitle, issueDescription],
    labels: issueLabels,
  });

  const fmModelRaw =
    typeof workflowFrontmatter?.model === "string" ? workflowFrontmatter.model.trim() : "";
  const fmEffortRaw =
    typeof workflowFrontmatter?.effort === "string" ? workflowFrontmatter.effort.trim() : "";

  const projModelRaw = typeof project?.model === "string" ? project.model.trim() : "";
  const projEffortRaw = typeof project?.effort === "string" ? project.effort.trim() : "";

  const cfgDefaultModelRaw =
    typeof projectsConfig?.defaultModel === "string" ? projectsConfig.defaultModel.trim() : "";
  const cfgDefaultEffortRaw =
    typeof projectsConfig?.defaultEffort === "string" ? projectsConfig.defaultEffort.trim() : "";

  const envDefaultModelRaw =
    typeof launcherConfig?.defaultModel === "string" ? launcherConfig.defaultModel.trim() : "";
  const envDefaultEffortRaw =
    typeof launcherConfig?.defaultEffort === "string" ? launcherConfig.defaultEffort.trim() : "";

  const chosenEffort =
    commentDirective.effort ||
    issueDirective.effort ||
    normalizeEffort(fmEffortRaw) ||
    normalizeEffort(projEffortRaw) ||
    normalizeEffort(cfgDefaultEffortRaw) ||
    normalizeEffort(envDefaultEffortRaw);

  const candidates = [
    { raw: issueDirective.model, source: issueDirective.source || "issue" },
    { raw: fmModelRaw, source: "workflow" },
    { raw: projModelRaw, source: "project" },
    { raw: cfgDefaultModelRaw, source: "projects-default" },
    { raw: envDefaultModelRaw, source: "env-default" },
  ];

  for (const cand of candidates) {
    if (cand.raw) {
      const norm = normalizeModelSpec(cand.raw, chosenEffort);
      if (norm.model) {
        return {
          model: norm.model,
          effort: norm.effort,
          source: cand.source,
        };
      }
    }
  }

  return {
    model: "",
    effort: chosenEffort,
    source: chosenEffort ? "effort-only" : null,
  };
}

export const DEFAULT_FALLBACK_CLAUDE_MODEL = "claude-opus-5-5-high";
export const DEFAULT_FALLBACK_GEMINI_MODEL = "gemini-4-neon-high";

function inferModelQuotaGroup(modelSpec = "") {
  const lower = String(modelSpec || "").trim().toLowerCase();
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet")) {
    return "claude";
  }
  return "gemini";
}

/**
 * When the resolved model's quota group is exhausted on the target account and the alternate group
 * still has quota available, automatically switch to the alternate group's fallback model.
 * Explicit per-comment `[model: ...]` overrides (`source === "comment"`) are preserved as-is.
 */
export async function resolveQuotaFallbackModel({
  modelChoice,
  account = null,
  accountPool = null,
  launcherConfig = null,
  logger = console,
} = {}) {
  const choice =
    modelChoice && typeof modelChoice === "object"
      ? modelChoice
      : { model: "", effort: "", source: null };

  if (choice.source === "comment") {
    return choice;
  }
  if (!accountPool || typeof accountPool.probeAccountQuota !== "function") {
    return choice;
  }

  const rawFlag = launcherConfig?.quotaModelFallback;
  if (rawFlag === false) {
    return choice;
  }

  const targetAccount =
    account ||
    (rawFlag === true
      ? { id: "default", email: "", agyBin: launcherConfig?.agyBin || "" }
      : null);
  if (!targetAccount) {
    return choice;
  }

  const currentGroup = inferModelQuotaGroup(choice.model || launcherConfig?.defaultModel || "");
  const alternateGroup = currentGroup === "gemini" ? "claude" : "gemini";

  let currentQuota;
  try {
    currentQuota = await accountPool.probeAccountQuota(targetAccount, currentGroup);
  } catch {
    return choice;
  }
  if (!currentQuota?.available || !currentQuota.exhausted) {
    return choice;
  }

  let alternateQuota;
  try {
    alternateQuota = await accountPool.probeAccountQuota(targetAccount, alternateGroup);
  } catch {
    return choice;
  }
  if (!alternateQuota?.available || alternateQuota.exhausted) {
    return choice;
  }

  const configuredDefault = String(launcherConfig?.defaultModel || "").trim();
  const rawFallback =
    (configuredDefault && inferModelQuotaGroup(configuredDefault) === alternateGroup
      ? configuredDefault
      : "") ||
    (alternateGroup === "claude"
      ? String(launcherConfig?.fallbackClaudeModel || DEFAULT_FALLBACK_CLAUDE_MODEL).trim()
      : String(launcherConfig?.fallbackGeminiModel || DEFAULT_FALLBACK_GEMINI_MODEL).trim());

  const suffixMatch = rawFallback.match(/-(low|medium|high|xhigh)$/);
  const baseEffort = choice.effort || launcherConfig?.defaultEffort || "";
  const clampedEffort =
    alternateGroup === "claude" && (baseEffort === "xhigh" || baseEffort === "max")
      ? "high"
      : baseEffort;
  const norm = normalizeModelSpec(rawFallback, suffixMatch ? suffixMatch[1] : clampedEffort);
  if (!norm.model) {
    return choice;
  }

  logger?.warn?.(
    `[model] Quota exhausted for group=${currentGroup} on account=${targetAccount.id || "default"}; falling back model ${choice.model || "default"} -> ${norm.model} (altGroup=${alternateGroup})`
  );
  return {
    model: norm.model,
    effort: norm.effort,
    source: "quota-fallback",
    fallbackFrom: choice.model || null,
  };
}
