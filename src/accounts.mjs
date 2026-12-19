import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const LINUX_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

const QUOTA_OR_AUTH_FAILURE_RE =
  /(rate\s*limit|quota|exhausted|too\s+many\s+requests|\b429\b|weekly\s+limit|5h\s+limit|please\s+sign\s+in|not\s+signed\s+in|unauthenticated|authentication\s+required|token\s+expired)/i;

function expandHomeDir(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function stripFencedCode(raw) {
  return String(raw || "").replace(/```[\s\S]*?```/g, " ");
}

function normalizePositiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function normalizeNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Normalize an account entry from `config/accounts.json`.
 */
export function normalizeAccountEntry(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const id = String(raw.id || "").trim();
  if (!id || !ACCOUNT_ID_RE.test(id)) {
    throw new Error(`Invalid account id in accounts config: "${id}"`);
  }
  const linuxUser = String(raw.linuxUser || "").trim();
  if (linuxUser && !LINUX_USER_RE.test(linuxUser)) {
    throw new Error(`Invalid linuxUser "${linuxUser}" for account "${id}"`);
  }
  const projects = Array.isArray(raw.projects)
    ? raw.projects.map((p) => String(p || "").trim()).filter(Boolean)
    : [];
  return {
    id,
    email: String(raw.email || "").trim().toLowerCase(),
    label: String(raw.label || id).trim() || id,
    enabled: raw.enabled !== false,
    homeDir: expandHomeDir(raw.homeDir || ""),
    agyBin: expandHomeDir(raw.agyBin || ""),
    linuxUser,
    weight: normalizePositiveNumber(raw.weight, 1),
    maxConcurrent: normalizeNonNegativeInt(raw.maxConcurrent, 0) || null,
    projects,
  };
}

export const DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS = 48;
export const DEFAULT_WEEKLY_EXPIRY_MAX_BONUS = 120;
export const DEFAULT_WEEKLY_EXPIRY_EXPONENT = 0.5;
export const DEFAULT_WEEKLY_EXPIRY_QUOTA_POWER = 0.4;
export const DEFAULT_WEEKLY_EXPIRY_5H_FLOOR_PCT = 20;
export const DEFAULT_WEEKLY_EXPIRY_MIN_WEEKLY_PCT = 3;
export const DEFAULT_ACTIVE_COUNT_PENALTY = 10;
export const DEFAULT_RECENT_30M_PENALTY = 5;
export const DEFAULT_LRU_BONUS = 4;

const MIN_VALID_RESET_TIME_MS = Date.UTC(2020, 0, 1);

/**
 * Load and normalize `config/accounts.json`.
 * Returns an empty inactive pool when the file does not exist (100% single-account backward compatibility).
 */
export function loadAccountsConfig(accountsFile, env = process.env) {
  const empty = {
    version: 1,
    defaultAccount: "",
    strategy: "quota-balanced",
    quotaCacheTtlMs: normalizeNonNegativeInt(env?.ACCOUNT_QUOTA_CACHE_TTL_MS, 60_000),
    weeklyExpiryWindowHours: normalizeNonNegativeInt(
      env?.ACCOUNT_WEEKLY_EXPIRY_WINDOW_HOURS,
      DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS
    ),
    weeklyExpiryMaxBonus: normalizeNonNegativeInt(
      env?.ACCOUNT_WEEKLY_EXPIRY_MAX_BONUS,
      DEFAULT_WEEKLY_EXPIRY_MAX_BONUS
    ),
    quotasApiUrl: String(env?.MODEL_QUOTAS_API_URL || "").trim(),
    quotasFile: String(env?.MODEL_QUOTAS_FILE || "").trim(),
    accounts: [],
  };

  if (!accountsFile || !fs.existsSync(accountsFile)) {
    return empty;
  }

  const parsed = JSON.parse(fs.readFileSync(accountsFile, "utf8"));
  const rawAccounts = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
  const seenIds = new Set();
  const accounts = [];
  for (const raw of rawAccounts) {
    const norm = normalizeAccountEntry(raw);
    if (!norm) continue;
    if (seenIds.has(norm.id)) {
      throw new Error(`Duplicate account id "${norm.id}" in ${accountsFile}`);
    }
    seenIds.add(norm.id);
    accounts.push(norm);
  }

  const explicitDefault = String(parsed?.defaultAccount || "").trim();
  const firstEnabled = accounts.find((a) => a.enabled)?.id || accounts[0]?.id || "";
  const defaultAccount =
    explicitDefault && seenIds.has(explicitDefault) ? explicitDefault : firstEnabled;

  const rawStrategy = String(parsed?.strategy || "quota-balanced").trim().toLowerCase();
  const strategy = rawStrategy === "round-robin" ? "round-robin" : "quota-balanced";

  return {
    version: Number(parsed?.version || 1),
    defaultAccount,
    strategy,
    quotaCacheTtlMs: normalizeNonNegativeInt(
      parsed?.quotaCacheTtlMs ?? env?.ACCOUNT_QUOTA_CACHE_TTL_MS,
      60_000
    ),
    weeklyExpiryWindowHours: normalizeNonNegativeInt(
      parsed?.weeklyExpiryWindowHours ?? env?.ACCOUNT_WEEKLY_EXPIRY_WINDOW_HOURS,
      DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS
    ),
    weeklyExpiryMaxBonus: normalizeNonNegativeInt(
      parsed?.weeklyExpiryMaxBonus ?? env?.ACCOUNT_WEEKLY_EXPIRY_MAX_BONUS,
      DEFAULT_WEEKLY_EXPIRY_MAX_BONUS
    ),
    quotasApiUrl: String(parsed?.quotasApiUrl || env?.MODEL_QUOTAS_API_URL || "").trim(),
    quotasFile: expandHomeDir(parsed?.quotasFile || env?.MODEL_QUOTAS_FILE || ""),
    accounts,
  };
}

/**
 * Hot-reload `config/accounts.json` from disk so account edits take effect without restarting the runner.
 */
export function getAccountsConfig(config, env = process.env) {
  const accountsFile = config?.paths?.accountsFile;
  if (accountsFile && fs.existsSync(accountsFile)) {
    return loadAccountsConfig(accountsFile, env);
  }
  return (
    config?.accountsConfig || {
      version: 1,
      defaultAccount: "",
      strategy: "quota-balanced",
      quotaCacheTtlMs: 60_000,
      weeklyExpiryWindowHours: DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS,
      weeklyExpiryMaxBonus: DEFAULT_WEEKLY_EXPIRY_MAX_BONUS,
      quotasApiUrl: "",
      quotasFile: "",
      accounts: [],
    }
  );
}

/**
 * Infer quota model group ("claude" or "gemini") from a model identifier or alias.
 */
export function inferModelGroup(modelSpec = "") {
  const lower = String(modelSpec || "").trim().toLowerCase();
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet")) {
    return "claude";
  }
  return "gemini";
}

/**
 * Extract an explicit account override from comment/issue text or Linear labels:
 * - `[account: acc3]`, `[account=lina]`
 * - `--account acc3`, `--account=acc3`
 * - label `account:acc3` / `account=acc3`
 */
export function parseAccountDirective({ texts = [], labels = [] } = {}) {
  for (const rawText of texts) {
    const cleaned = stripFencedCode(rawText);
    if (!cleaned.trim()) continue;

    const bracketRe = /\[([^\]]{2,120})\]/g;
    for (const match of cleaned.matchAll(bracketRe)) {
      const pair = match[1].match(/\baccount\s*[:=]\s*([A-Za-z0-9._-]+)/i);
      if (pair?.[1] && ACCOUNT_ID_RE.test(pair[1])) {
        return { accountId: pair[1].trim(), source: "directive" };
      }
    }

    const flagMatch = cleaned.match(/(?:^|\s)--account(?:=|\s+)([A-Za-z0-9._-]+)/i);
    if (flagMatch?.[1] && ACCOUNT_ID_RE.test(flagMatch[1])) {
      return { accountId: flagMatch[1].trim(), source: "directive" };
    }
  }

  const normalizedLabels = (Array.isArray(labels) ? labels : [])
    .map((l) => (typeof l === "string" ? l : l?.name || ""))
    .map((s) => s.trim())
    .filter(Boolean);

  for (const label of normalizedLabels) {
    const m = label.match(/^account\s*[:=]\s*([A-Za-z0-9._-]+)$/i);
    if (m?.[1] && ACCOUNT_ID_RE.test(m[1])) {
      return { accountId: m[1].trim(), source: "label" };
    }
  }

  return { accountId: "", source: null };
}

/**
 * Resolve the Antigravity Remote Project UUID for a given `(project, accountId)` pair.
 */
export function resolveRemoteProjectForAccount(
  project,
  accountId,
  { projectsConfig = null, defaultAccountId = "" } = {}
) {
  const cleanAcc = String(accountId || "").trim();
  const cleanDefault = String(defaultAccountId || "").trim();
  const remoteMap =
    project?.remoteProjects && typeof project.remoteProjects === "object"
      ? project.remoteProjects
      : null;

  if (cleanAcc && remoteMap && typeof remoteMap[cleanAcc] === "string" && remoteMap[cleanAcc].trim()) {
    return remoteMap[cleanAcc].trim();
  }

  const defaultMap =
    projectsConfig?.defaultRemoteProjects && typeof projectsConfig.defaultRemoteProjects === "object"
      ? projectsConfig.defaultRemoteProjects
      : null;

  if (cleanAcc && defaultMap && typeof defaultMap[cleanAcc] === "string" && defaultMap[cleanAcc].trim()) {
    return defaultMap[cleanAcc].trim();
  }

  // Legacy single-string `remoteProject` applies to the default account (or when no pool accountId is specified).
  if (!cleanAcc || !cleanDefault || cleanAcc === cleanDefault) {
    const legacy = String(project?.remoteProject || projectsConfig?.defaultRemoteProject || "").trim();
    if (legacy) {
      return legacy;
    }
  }

  return "";
}

/**
 * Return true if the project has at least one configured Remote Project UUID (single or multi-account).
 */
export function hasAnyRemoteProject(project, projectsConfig = null) {
  if (String(project?.remoteProject || "").trim()) {
    return true;
  }
  if (project?.remoteProjects && typeof project.remoteProjects === "object") {
    if (Object.values(project.remoteProjects).some((v) => String(v || "").trim())) {
      return true;
    }
  }
  if (String(projectsConfig?.defaultRemoteProject || "").trim()) {
    return true;
  }
  if (
    projectsConfig?.defaultRemoteProjects &&
    typeof projectsConfig.defaultRemoteProjects === "object"
  ) {
    if (Object.values(projectsConfig.defaultRemoteProjects).some((v) => String(v || "").trim())) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the effective `agy` binary path for an account, avoiding `/usr/local/bin/agy`
 * `$HOME/.local/bin/agy` wrapper failures when `HOME` is overridden to an isolated directory.
 */
export function resolveAccountAgyBin(
  account,
  defaultAgyBin = "agy",
  { baseEnv = process.env, existsSyncImpl = fs.existsSync } = {}
) {
  const fallback = String(defaultAgyBin || "agy").trim() || "agy";
  if (!account) {
    return fallback;
  }
  if (account.agyBin) {
    return account.agyBin;
  }
  const needsHomeFallback = Boolean(account.homeDir) && fallback === "agy";
  if (!needsHomeFallback) {
    return fallback;
  }
  const accountLocalBin = path.join(account.homeDir, ".local", "bin", "agy");
  if (existsSyncImpl(accountLocalBin)) {
    return accountLocalBin;
  }
  const runnerHome = String(baseEnv?.HOME || os.homedir() || "").trim();
  if (runnerHome) {
    const runnerLocalBin = path.join(runnerHome, ".local", "bin", "agy");
    if (existsSyncImpl(runnerLocalBin)) {
      return runnerLocalBin;
    }
  }
  return fallback;
}

/**
 * Build isolated subprocess execution parameters (`command`, `args`, `env`, `agyBin`) for an account.
 * When `account` is null/undefined, returns pass-through values identical to single-account mode.
 */
export function buildAccountSpawnSpec({
  account = null,
  command,
  args = [],
  defaultAgyBin = "agy",
  baseEnv = process.env,
  currentUser = "",
  existsSyncImpl = fs.existsSync,
}) {
  const agyBin = resolveAccountAgyBin(account, defaultAgyBin, { baseEnv, existsSyncImpl });
  if (!account) {
    return {
      command,
      args: [...args],
      env: undefined,
      agyBin,
      isolated: false,
    };
  }

  const resolvedCurrentUser =
    currentUser ||
    (() => {
      try {
        return os.userInfo().username;
      } catch {
        return String(baseEnv?.USER || "").trim();
      }
    })();

  const envOverrides = {};
  if (account.homeDir) {
    envOverrides.HOME = account.homeDir;
    envOverrides.XDG_CONFIG_HOME = path.join(account.homeDir, ".config");
    envOverrides.XDG_DATA_HOME = path.join(account.homeDir, ".local", "share");
    envOverrides.XDG_CACHE_HOME = path.join(account.homeDir, ".cache");
    envOverrides.XDG_STATE_HOME = path.join(account.homeDir, ".local", "state");
  }
  envOverrides.AGY_CLI_DISABLE_AUTO_UPDATE = String(
    baseEnv?.AGY_CLI_DISABLE_AUTO_UPDATE || "1"
  );

  const switchLinuxUser = Boolean(
    account.linuxUser && resolvedCurrentUser && account.linuxUser !== resolvedCurrentUser
  );

  if (switchLinuxUser) {
    const envPairs = Object.entries(envOverrides).map(([k, v]) => `${k}=${v}`);
    const sudoArgs = ["-n", "-u", account.linuxUser, "--"];
    if (envPairs.length > 0) {
      sudoArgs.push("env", ...envPairs);
    }
    sudoArgs.push(command, ...args);
    return {
      command: "sudo",
      args: sudoArgs,
      env: { ...baseEnv },
      agyBin,
      isolated: true,
    };
  }

  return {
    command,
    args: [...args],
    env: { ...baseEnv, ...envOverrides },
    agyBin,
    isolated: Boolean(account.homeDir),
  };
}

const THIRD_PARTY_GROUP_RE = /(?:^|[^a-z0-9])3p(?:$|[^a-z0-9])/i;

function inferQuotaGroupFromText(text) {
  const lower = String(text || "").trim().toLowerCase();
  if (lower.includes("claude") || THIRD_PARTY_GROUP_RE.test(lower)) return "claude";
  if (lower.includes("gemini")) return "gemini";
  return "";
}

function normalizeResetTimestamp(rawTs) {
  if (rawTs === undefined || rawTs === null || rawTs === "") return null;
  const ms = typeof rawTs === "number" ? rawTs : Date.parse(String(rawTs));
  if (!Number.isFinite(ms) || ms < MIN_VALID_RESET_TIME_MS) {
    return null;
  }
  return rawTs;
}

/**
 * Parse quota percentages for a model group from either:
 * 1. `agy usage --json` output (`command.data.groups[].buckets[]`)
 * 2. VibLab Dash `model-quotas.json` account entry (`buckets[]`)
 */
export function parseQuotaSnapshot(raw, modelGroup = "gemini") {
  const group =
    inferQuotaGroupFromText(modelGroup) || String(modelGroup || "gemini").trim().toLowerCase();
  const buckets = [];

  if (Array.isArray(raw?.buckets)) {
    for (const b of raw.buckets) {
      const key = String(b?.key || b?.id || "").toLowerCase();
      const rawGroup = String(b?.group || "").trim().toLowerCase();
      buckets.push({
        key,
        group: inferQuotaGroupFromText(rawGroup) || rawGroup || inferQuotaGroupFromText(key),
        window: String(b?.window || "").toLowerCase(),
        pct: extractRemainingPct(b),
        resetTime: b?.resetTime || b?.reset_time || null,
      });
    }
  }

  const cliGroups = raw?.command?.data?.groups;
  if (Array.isArray(cliGroups)) {
    for (const g of cliGroups) {
      const gName = String(g?.name || "").toLowerCase();
      for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
        const key = String(b?.id || b?.key || "").toLowerCase();
        buckets.push({
          key,
          group: inferQuotaGroupFromText(gName) || inferQuotaGroupFromText(key),
          window: String(b?.window || "").toLowerCase(),
          pct: extractRemainingPct(b),
          resetTime: b?.reset_time || b?.resetTime || null,
        });
      }
    }
  }

  const matching = buckets.filter((b) => {
    if (b.pct === null) return false;
    if (b.group) return b.group === group;
    return b.key.includes(group);
  });

  if (matching.length === 0) {
    return {
      available: false,
      pct5h: null,
      pctWeekly: null,
      exhausted: false,
      resetTime: null,
      weeklyResetTime: null,
      resetTime5h: null,
    };
  }

  let pct5h = null;
  let pctWeekly = null;
  let resetTime = null;
  let weeklyResetTime = null;
  let resetTime5h = null;

  const pickEarlierTimestamp = (prev, next) => {
    const validNext = normalizeResetTimestamp(next);
    if (!validNext) return prev;
    const validPrev = normalizeResetTimestamp(prev);
    if (!validPrev) return validNext;
    const prevMs = typeof validPrev === "number" ? validPrev : Date.parse(String(validPrev));
    const nextMs = typeof validNext === "number" ? validNext : Date.parse(String(validNext));
    if (nextMs < prevMs) {
      return validNext;
    }
    return validPrev;
  };

  for (const b of matching) {
    const validResetTime = normalizeResetTimestamp(b.resetTime);
    const isWeekly = b.window.includes("week") || b.key.includes("week");
    const is5h = b.window.includes("5h") || b.key.includes("5h") || b.window.includes("hour");
    if (isWeekly) {
      pctWeekly = pctWeekly === null ? b.pct : Math.min(pctWeekly, b.pct);
      if (validResetTime) {
        weeklyResetTime = pickEarlierTimestamp(weeklyResetTime, validResetTime);
      }
      if (b.pct <= 0 && validResetTime) resetTime = validResetTime;
    } else if (is5h) {
      pct5h = pct5h === null ? b.pct : Math.min(pct5h, b.pct);
      if (validResetTime) {
        resetTime5h = pickEarlierTimestamp(resetTime5h, validResetTime);
      }
      if (b.pct <= 0 && validResetTime && !resetTime) resetTime = validResetTime;
    } else {
      pct5h = pct5h === null ? b.pct : Math.min(pct5h, b.pct);
      if (validResetTime) {
        resetTime5h = pickEarlierTimestamp(resetTime5h, validResetTime);
      }
    }
    if (!resetTime && validResetTime) {
      resetTime = validResetTime;
    }
  }

  // When weekly quota hits 0%, `agy usage --json` often omits the 5h bucket completely.
  // Never invent 100% for the missing bucket when the sibling bucket is exhausted.
  if (pctWeekly === 0 && pct5h === null) {
    pct5h = 0;
  }
  if (pct5h === 0 && pctWeekly === null) {
    pctWeekly = 0;
  }

  const eff5h = pct5h ?? pctWeekly ?? 0;
  const effWeekly = pctWeekly ?? pct5h ?? 0;
  const exhausted = eff5h <= 0 || effWeekly <= 0;

  return {
    available: true,
    pct5h: Math.round(eff5h * 10) / 10,
    pctWeekly: Math.round(effWeekly * 10) / 10,
    exhausted,
    resetTime,
    weeklyResetTime,
    resetTime5h,
  };
}

/**
 * Compute a smooth, bounded "use-it-or-lose-it" urgency bonus for accounts with spare weekly
 * quota resetting within `expiryWindowHours` (default 48h). Uses a floor-boosted concave weekly
 * factor `(0.5 + 0.5 * (pctWeekly/100)^0.4)` and concave urgency `(1 - hoursLeft/48)^0.5` so
 * expiring accounts burn down spare quota before freshly reset accounts, while tapering smoothly
 * when weekly quota drops below `minWeeklyPct` (default 3%) or 5h headroom drops below
 * `floor5hPct` (default 20%) and remaining strictly below the exhaustion (-1000) penalty.
 */
export function computeWeeklyExpiryBonus(
  quotaInfo,
  {
    nowMs = Date.now(),
    expiryWindowHours = DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS,
    maxBonus = DEFAULT_WEEKLY_EXPIRY_MAX_BONUS,
    exponent = DEFAULT_WEEKLY_EXPIRY_EXPONENT,
    quotaPower = DEFAULT_WEEKLY_EXPIRY_QUOTA_POWER,
    floor5hPct = DEFAULT_WEEKLY_EXPIRY_5H_FLOOR_PCT,
    minWeeklyPct = DEFAULT_WEEKLY_EXPIRY_MIN_WEEKLY_PCT,
  } = {}
) {
  if (
    !quotaInfo?.available ||
    quotaInfo.exhausted ||
    !(Number(quotaInfo.pct5h) > 0) ||
    !(Number(quotaInfo.pctWeekly) > 0) ||
    !quotaInfo.weeklyResetTime ||
    !(Number(expiryWindowHours) > 0) ||
    !(Number(maxBonus) > 0)
  ) {
    return { bonus: 0, hoursLeft: null };
  }

  const rawReset = quotaInfo.weeklyResetTime;
  const resetMs = typeof rawReset === "number" ? rawReset : Date.parse(String(rawReset));
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) {
    return { bonus: 0, hoursLeft: null };
  }

  const hoursLeft = (resetMs - nowMs) / 3_600_000;
  const roundedHours = Math.round(hoursLeft * 10) / 10;
  if (hoursLeft >= expiryWindowHours) {
    return { bonus: 0, hoursLeft: roundedHours };
  }

  const urgency = Math.max(0, Math.min(1, 1 - hoursLeft / expiryWindowHours));
  const pctWeeklyRatio = Math.max(0, Math.min(1, Number(quotaInfo.pctWeekly) / 100));
  const quotaFactor = 0.5 + 0.5 * Math.pow(pctWeeklyRatio, quotaPower);
  const weeklyGuard =
    Number(minWeeklyPct) > 0
      ? Math.max(0, Math.min(1, Number(quotaInfo.pctWeekly) / Number(minWeeklyPct)))
      : 1;
  const headroom5h =
    Number(floor5hPct) > 0
      ? Math.max(0, Math.min(1, Number(quotaInfo.pct5h) / Number(floor5hPct)))
      : 1;
  const bonus =
    Math.round(
      Number(maxBonus) * quotaFactor * weeklyGuard * headroom5h * Math.pow(urgency, exponent) * 100
    ) / 100;

  return { bonus, hoursLeft: roundedHours };
}

function extractRemainingPct(bucket) {
  if (!bucket || typeof bucket !== "object") return null;
  if (bucket.disabled === true) return 0;
  if (bucket.remainingPct !== undefined && bucket.remainingPct !== null) {
    const n = Number(bucket.remainingPct);
    if (Number.isFinite(n)) return Math.min(100, Math.max(0, n));
  }
  const frac =
    bucket.remaining_fraction !== undefined
      ? bucket.remaining_fraction
      : bucket.remainingFraction;
  if (frac !== undefined && frac !== null) {
    const n = Number(frac);
    if (Number.isFinite(n)) return Math.min(100, Math.max(0, n * 100));
  }
  return null;
}

/**
 * Return true if a launch error message indicates quota exhaustion or auth failure
 * suitable for automatic failover to another eligible pool account on initial launch.
 */
export function isFailoverEligibleLaunchError(err) {
  const msg = String(err?.message || err || "");
  return QUOTA_OR_AUTH_FAILURE_RE.test(msg);
}

/**
 * Multi-account Antigravity Cloud pool manager with quota-aware load balancing,
 * concurrency awareness, LRU tie-breaking, and session affinity lookup.
 */
export class AccountPool {
  constructor({
    config,
    execFileImpl = execFileAsync,
    fetchImpl = fetch,
    nowFn = Date.now,
    logger = console,
    getActiveCountByAccountFn = null,
    existsSyncImpl = fs.existsSync,
    readFileSyncImpl = fs.readFileSync,
  }) {
    this.config = config;
    this.execFileImpl = execFileImpl;
    this.fetchImpl = fetchImpl;
    this.nowFn = nowFn;
    this.logger = logger;
    this.getActiveCountByAccountFn = getActiveCountByAccountFn;
    this.existsSyncImpl = existsSyncImpl;
    this.readFileSyncImpl = readFileSyncImpl;

    this._quotaCache = new Map(); // key: `${accountId}:${modelGroup}` -> { fetchedAt, info }
    this._externalQuotasCache = { fetchedAt: 0, payload: null };
    this._recentPicks = []; // [{ at, accountId, projectKey }]
    this._totalPicks = new Map();
    this._lastPickedId = null;
    this._rrIndex = 0;
    this._selectQueue = Promise.resolve();
  }

  getAccountsConfig() {
    return getAccountsConfig(this.config);
  }

  isMultiAccountEnabled() {
    const cfg = this.getAccountsConfig();
    return Array.isArray(cfg.accounts) && cfg.accounts.length > 0;
  }

  listAccounts({ includeDisabled = false } = {}) {
    const cfg = this.getAccountsConfig();
    return cfg.accounts.filter((a) => includeDisabled || a.enabled);
  }

  getAccount(accountId) {
    const clean = String(accountId || "").trim();
    if (!clean) return null;
    const cfg = this.getAccountsConfig();
    return cfg.accounts.find((a) => a.id === clean) || null;
  }

  /**
   * Resolve the persisted account for an existing session (resume / follow-up / watcher / cancel).
   * Throws an explicit diagnostic error if a session was pinned to an accountId that was later removed.
   */
  resolveSessionAccount(accountId) {
    const clean = String(accountId || "").trim();
    if (!clean) {
      if (!this.isMultiAccountEnabled()) {
        return null;
      }
      const cfg = this.getAccountsConfig();
      return this.getAccount(cfg.defaultAccount) || cfg.accounts[0] || null;
    }
    const found = this.getAccount(clean);
    if (!found) {
      throw new Error(
        `Session is bound to account "${clean}", which is not configured in config/accounts.json`
      );
    }
    return found;
  }

  /**
   * Return all enabled accounts eligible to run `project`, each paired with its resolved `remoteProject` UUID.
   */
  getEligibleCandidates(project, projectsConfig = null, { excludeAccountIds = [] } = {}) {
    const cfg = this.getAccountsConfig();
    const excludeSet = new Set(excludeAccountIds.map((id) => String(id || "").trim()));
    const projectKey = String(project?.key || "").trim();
    const candidates = [];

    for (const account of cfg.accounts) {
      if (!account.enabled) continue;
      if (excludeSet.has(account.id)) continue;
      if (account.projects.length > 0 && projectKey && !account.projects.includes(projectKey)) {
        continue;
      }
      const remoteProject = resolveRemoteProjectForAccount(project, account.id, {
        projectsConfig,
        defaultAccountId: cfg.defaultAccount,
      });
      if (!remoteProject) continue;
      candidates.push({ account, remoteProject });
    }
    return candidates;
  }

  async _loadExternalQuotasPayload(cfg) {
    const ttlMs = Math.max(5_000, Number(cfg.quotaCacheTtlMs || 60_000));
    const now = this.nowFn();
    if (
      this._externalQuotasCache.payload &&
      now >= this._externalQuotasCache.fetchedAt &&
      now - this._externalQuotasCache.fetchedAt < ttlMs
    ) {
      return this._externalQuotasCache.payload;
    }

    let payload = null;
    if (cfg.quotasApiUrl && typeof this.fetchImpl === "function") {
      try {
        const signal =
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(3_000)
            : undefined;
        const res = await this.fetchImpl(cfg.quotasApiUrl, {
          method: "GET",
          headers: { Accept: "application/json" },
          ...(signal ? { signal } : {}),
        });
        if (res?.ok) {
          payload = await res.json();
        }
      } catch {
        payload = null;
      }
    }

    if (!payload && cfg.quotasFile) {
      try {
        if (this.existsSyncImpl(cfg.quotasFile)) {
          payload = JSON.parse(this.readFileSyncImpl(cfg.quotasFile, "utf8"));
        }
      } catch {
        payload = null;
      }
    }

    if (payload) {
      this._externalQuotasCache = { fetchedAt: now, payload };
    }
    return payload;
  }

  async probeAccountQuota(account, modelGroup = "gemini", { force = false } = {}) {
    const cfg = this.getAccountsConfig();
    const ttlMs = Number(cfg.quotaCacheTtlMs ?? 60_000);
    const cacheKey = `${account.id}:${modelGroup}`;
    const now = this.nowFn();
    const cached = this._quotaCache.get(cacheKey);
    if (!force && cached && ttlMs > 0 && now >= cached.fetchedAt && now - cached.fetchedAt < ttlMs) {
      return cached.info;
    }

    // 1. Try external shared quota snapshot (e.g., VibLab Dash /api/model-quotas or model-quotas.json)
    if (account.email && (cfg.quotasApiUrl || cfg.quotasFile)) {
      const ext = await this._loadExternalQuotasPayload(cfg);
      const extAccounts = Array.isArray(ext?.accounts) ? ext.accounts : [];
      const matched = extAccounts.find(
        (entry) => String(entry?.email || "").trim().toLowerCase() === account.email
      );
      if (matched) {
        const parsed = parseQuotaSnapshot(matched, modelGroup);
        if (parsed.available) {
          const info = { ...parsed, source: "external" };
          this._quotaCache.set(cacheKey, { fetchedAt: now, info });
          return info;
        }
      }
    }

    // 2. Fallback to direct `agy usage --json` under the account's isolated HOME / linuxUser
    try {
      const defaultAgyBin = this.config?.launcher?.agyBin || "agy";
      const agyBin = resolveAccountAgyBin(account, defaultAgyBin, {
        existsSyncImpl: this.existsSyncImpl,
      });
      const spawnSpec = buildAccountSpawnSpec({
        account,
        command: agyBin,
        args: ["usage", "--json"],
        defaultAgyBin,
        existsSyncImpl: this.existsSyncImpl,
      });
      const res = await this.execFileImpl(spawnSpec.command, spawnSpec.args, {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        ...(spawnSpec.env ? { env: spawnSpec.env } : {}),
      });
      const rawText = String(res?.stdout || "").trim();
      const jsonLine = rawText.split(/\r?\n/).filter(Boolean).pop() || "{}";
      const parsedJson = JSON.parse(jsonLine);
      const parsed = parseQuotaSnapshot(parsedJson, modelGroup);
      const info = { ...parsed, source: "agy-cli" };
      this._quotaCache.set(cacheKey, { fetchedAt: now, info });
      return info;
    } catch (err) {
      const info = {
        available: false,
        pct5h: null,
        pctWeekly: null,
        exhausted: false,
        resetTime: null,
        weeklyResetTime: null,
        resetTime5h: null,
        source: "unavailable",
        error: err.message,
      };
      this._quotaCache.set(cacheKey, { fetchedAt: now, info });
      return info;
    }
  }

  _recent30mPicks(accountId) {
    const cutoff = this.nowFn() - 30 * 60_000;
    this._recentPicks = this._recentPicks.filter((p) => p.at >= cutoff);
    return this._recentPicks.filter((p) => p.accountId === accountId).length;
  }

  _activeCount(accountId) {
    if (typeof this.getActiveCountByAccountFn === "function") {
      return Math.max(0, Number(this.getActiveCountByAccountFn(accountId)) || 0);
    }
    return 0;
  }

  _recordPick(accountId, projectKey) {
    this._recentPicks.push({ at: this.nowFn(), accountId, projectKey });
    this._totalPicks.set(accountId, (this._totalPicks.get(accountId) || 0) + 1);
    this._lastPickedId = accountId;
  }

  _scoreCandidate({ account, quotaInfo, nowMs, expiryWindowHours, expiryMaxBonus }) {
    const activeCount = this._activeCount(account.id);
    const recent30m = this._recent30mPicks(account.id);
    const totalPicks = this._totalPicks.get(account.id) || 0;
    const lruBonus =
      this._lastPickedId && this._lastPickedId !== account.id ? DEFAULT_LRU_BONUS : 0;

    const baseQuota = quotaInfo?.available
      ? Math.round((0.65 * (quotaInfo.pct5h ?? 50) + 0.35 * (quotaInfo.pctWeekly ?? 50)) * 100) /
        100
      : 50;
    const { bonus: weeklyExpiryBonus, hoursLeft: weeklyHoursLeft } = computeWeeklyExpiryBonus(
      quotaInfo,
      { nowMs, expiryWindowHours, maxBonus: expiryMaxBonus }
    );
    const exhaustedPenalty = quotaInfo?.exhausted ? -1000 : 0;
    const score =
      Math.round(
        (baseQuota * account.weight +
          weeklyExpiryBonus +
          exhaustedPenalty -
          activeCount * DEFAULT_ACTIVE_COUNT_PENALTY -
          recent30m * DEFAULT_RECENT_30M_PENALTY +
          lruBonus) *
          100
      ) / 100;

    return {
      activeCount,
      recent30m,
      totalPicks,
      lruBonus,
      baseQuota,
      weeklyExpiryBonus,
      weeklyHoursLeft,
      score,
    };
  }

  /**
   * Select the best eligible account & resolved `remoteProject` for a new dispatch.
   * Non-`dryRun` selections are serialized through an internal promise queue so concurrent
   * dispatches never score identical pre-pick state and stack on the same account.
   */
  async selectAccount(opts = {}) {
    if (opts?.dryRun) {
      return this._selectAccountUnlocked(opts);
    }
    const prev = this._selectQueue;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    this._selectQueue = prev.then(
      () => gate,
      () => gate
    );
    await prev;
    try {
      return await this._selectAccountUnlocked(opts);
    } finally {
      release();
    }
  }

  async _selectAccountUnlocked({
    project,
    projectsConfig = null,
    modelGroup = "gemini",
    overrideAccountId = "",
    excludeAccountIds = [],
    dryRun = false,
    onSelected = null,
  }) {
    const cfg = this.getAccountsConfig();
    if (!this.isMultiAccountEnabled()) {
      const fallbackRemote = resolveRemoteProjectForAccount(project, "", { projectsConfig });
      return {
        account: null,
        remoteProject: fallbackRemote,
        reason: "single-account-mode",
        quotaInfo: null,
        candidates: [],
      };
    }

    const candidates = this.getEligibleCandidates(project, projectsConfig, { excludeAccountIds });
    if (candidates.length === 0) {
      throw new Error(
        `No enabled account in config/accounts.json has a configured remoteProject for "${project?.name || project?.key || "unknown"}"`
      );
    }

    const projectKey = String(project?.key || "").trim();

    // 1. Explicit comment/label override, then project.preferredAccount
    const requestedId = String(overrideAccountId || project?.preferredAccount || "").trim();
    if (requestedId) {
      const pinned = candidates.find((c) => c.account.id === requestedId);
      if (pinned) {
        const quotaInfo = await this.probeAccountQuota(pinned.account, modelGroup);
        const result = {
          account: pinned.account,
          remoteProject: pinned.remoteProject,
          reason: overrideAccountId
            ? `explicit override: ${requestedId}`
            : `project preferredAccount: ${requestedId}`,
          quotaInfo,
          candidates: [{ id: pinned.account.id, quotaInfo }],
        };
        if (!dryRun) {
          this._recordPick(pinned.account.id, projectKey);
          if (typeof onSelected === "function") {
            onSelected(result);
          }
        }
        return result;
      }
    }

    // 2. Single eligible account (e.g. spec-flow only mapped on ezios)
    if (candidates.length === 1) {
      const sole = candidates[0];
      const quotaInfo = await this.probeAccountQuota(sole.account, modelGroup);
      const result = {
        account: sole.account,
        remoteProject: sole.remoteProject,
        reason: `only eligible account: ${sole.account.id}`,
        quotaInfo,
        candidates: [{ id: sole.account.id, quotaInfo }],
      };
      if (!dryRun) {
        this._recordPick(sole.account.id, projectKey);
        if (typeof onSelected === "function") {
          onSelected(result);
        }
      }
      return result;
    }

    // 3. Round-robin strategy
    if (cfg.strategy === "round-robin") {
      const chosen = candidates[this._rrIndex % candidates.length];
      this._rrIndex = (this._rrIndex + 1) % candidates.length;
      const result = {
        account: chosen.account,
        remoteProject: chosen.remoteProject,
        reason: `round-robin (${chosen.account.id})`,
        quotaInfo: null,
        candidates: candidates.map((c) => ({ id: c.account.id })),
      };
      if (!dryRun) {
        this._recordPick(chosen.account.id, projectKey);
        if (typeof onSelected === "function") {
          onSelected(result);
        }
      }
      return result;
    }

    // 4. Quota-balanced + weekly-reset expiry urgency + concurrency-aware + LRU scoring
    const nowMs = this.nowFn();
    const expiryWindowHours =
      cfg.weeklyExpiryWindowHours ?? DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS;
    const expiryMaxBonus = cfg.weeklyExpiryMaxBonus ?? DEFAULT_WEEKLY_EXPIRY_MAX_BONUS;

    const scored = await Promise.all(
      candidates.map(async (cand) => {
        const quotaInfo = await this.probeAccountQuota(cand.account, modelGroup);
        const metrics = this._scoreCandidate({
          account: cand.account,
          quotaInfo,
          nowMs,
          expiryWindowHours,
          expiryMaxBonus,
        });
        return {
          ...cand,
          quotaInfo,
          ...metrics,
        };
      })
    );

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.activeCount !== b.activeCount) return a.activeCount - b.activeCount;
      if (a.totalPicks !== b.totalPicks) return a.totalPicks - b.totalPicks;
      return a.account.id.localeCompare(b.account.id);
    });

    const winner = scored[0];
    const summaryParts = scored.map((s) => {
      const qStr = s.quotaInfo.available
        ? `${s.quotaInfo.pct5h}%/${s.quotaInfo.pctWeekly}%`
        : "n/a";
      const expStr =
        s.weeklyExpiryBonus > 0 && s.weeklyHoursLeft !== null
          ? `,exp=+${s.weeklyExpiryBonus}(${Math.max(1, Math.round(s.weeklyHoursLeft))}h)`
          : "";
      return `${s.account.id}=${s.score}[q=${qStr}${expStr},act=${s.activeCount}]`;
    });

    const result = {
      account: winner.account,
      remoteProject: winner.remoteProject,
      reason: `quota-balanced (${summaryParts.join(" vs ")})`,
      quotaInfo: winner.quotaInfo,
      candidates: scored.map((s) => ({
        id: s.account.id,
        score: s.score,
        activeCount: s.activeCount,
        weeklyExpiryBonus: s.weeklyExpiryBonus,
        weeklyHoursLeft: s.weeklyHoursLeft,
        quotaInfo: s.quotaInfo,
      })),
    };

    if (!dryRun) {
      this._recordPick(winner.account.id, projectKey);
      if (typeof onSelected === "function") {
        onSelected(result);
      }
    }

    return result;
  }

  /**
   * Pick the healthiest enabled account for stateless helper calls (e.g. `agy -p` LLM routing).
   */
  async selectHealthiestAccount(modelGroup = "gemini") {
    if (!this.isMultiAccountEnabled()) {
      return null;
    }
    const enabled = this.listAccounts();
    if (enabled.length === 0) return null;
    if (enabled.length === 1) return enabled[0];

    const probed = await Promise.all(
      enabled.map(async (account) => {
        const quotaInfo = await this.probeAccountQuota(account, modelGroup);
        const rank = quotaInfo.exhausted
          ? -1000
          : quotaInfo.available
            ? 0.65 * (quotaInfo.pct5h ?? 50) + 0.35 * (quotaInfo.pctWeekly ?? 50)
            : 40;
        return { account, rank };
      })
    );
    probed.sort((a, b) => b.rank - a.rank);
    return probed[0].account;
  }

  /**
   * Build a sanitized non-secret summary for `/health` heartbeats and CLI inspection.
   */
  async getPoolSummary({
    modelGroup = "gemini",
    probeQuotas = false,
    refreshExternal = true,
    projectsConfig = null,
  } = {}) {
    if (!this.isMultiAccountEnabled()) {
      return [];
    }
    const cfg = this.getAccountsConfig();
    const projects = Array.isArray(projectsConfig?.projects) ? projectsConfig.projects : [];
    const extPayload =
      !probeQuotas && refreshExternal && (cfg.quotasApiUrl || cfg.quotasFile)
        ? await this._loadExternalQuotasPayload(cfg)
        : null;
    const extAccounts = Array.isArray(extPayload?.accounts) ? extPayload.accounts : [];
    const now = this.nowFn();
    const results = [];
    for (const acc of cfg.accounts) {
      const cacheKey = `${acc.id}:${modelGroup}`;
      let quotaInfo;
      if (probeQuotas) {
        quotaInfo = await this.probeAccountQuota(acc, modelGroup);
      } else {
        quotaInfo = this._quotaCache.get(cacheKey)?.info || null;
        if (acc.email && extAccounts.length > 0) {
          const matched = extAccounts.find(
            (entry) => String(entry?.email || "").trim().toLowerCase() === acc.email
          );
          if (matched) {
            const parsed = parseQuotaSnapshot(matched, modelGroup);
            if (parsed.available) {
              quotaInfo = { ...parsed, source: "external" };
              this._quotaCache.set(cacheKey, { fetchedAt: now, info: quotaInfo });
            }
          }
        }
      }
      const eligibleProjectsCount = projects.filter((p) => {
        if (!acc.enabled) return false;
        if (acc.projects.length > 0 && p.key && !acc.projects.includes(p.key)) return false;
        return Boolean(
          resolveRemoteProjectForAccount(p, acc.id, {
            projectsConfig,
            defaultAccountId: cfg.defaultAccount,
          })
        );
      }).length;
      results.push({
        id: acc.id,
        label: acc.label,
        email: acc.email || null,
        enabled: acc.enabled,
        activeCount: this._activeCount(acc.id),
        maxConcurrent: acc.maxConcurrent,
        eligibleProjectsCount,
        pct5h: quotaInfo?.available ? quotaInfo.pct5h : null,
        pctWeekly: quotaInfo?.available ? quotaInfo.pctWeekly : null,
        weeklyResetTime: quotaInfo?.weeklyResetTime || null,
        resetTime5h: quotaInfo?.resetTime5h || null,
        exhausted: Boolean(quotaInfo?.exhausted),
        quotaSource: quotaInfo?.source || null,
      });
    }
    return results;
  }
}
