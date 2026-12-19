import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  AccountPool,
  DEFAULT_ACTIVE_COUNT_PENALTY,
  DEFAULT_LRU_BONUS,
  DEFAULT_RECENT_30M_PENALTY,
  DEFAULT_WEEKLY_EXPIRY_5H_FLOOR_PCT,
  DEFAULT_WEEKLY_EXPIRY_EXPONENT,
  DEFAULT_WEEKLY_EXPIRY_MAX_BONUS,
  DEFAULT_WEEKLY_EXPIRY_MIN_WEEKLY_PCT,
  DEFAULT_WEEKLY_EXPIRY_QUOTA_POWER,
  DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS,
  buildAccountSpawnSpec,
  computeWeeklyExpiryBonus,
  inferModelGroup,
  isFailoverEligibleLaunchError,
  loadAccountsConfig,
  parseAccountDirective,
  parseQuotaSnapshot,
  resolveAccountAgyBin,
  resolveRemoteProjectForAccount,
} from "../accounts.mjs";
import { loadConfig, loadProjectsConfig } from "../config.mjs";
import { EventDispatcher } from "../dispatcher.mjs";
import { createEdgeWorkerHandler } from "../edge/worker.mjs";
import { RemoteAgentLauncher } from "../launcher.mjs";
import { EdgeRunner } from "../runner.mjs";
import { SessionStore } from "../store.mjs";
import { RemoteStreamWatcher } from "../watcher.mjs";

function makeTempDir(prefix = "agy-accounts-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSqliteD1Adapter(sqliteDb) {
  function prepare(sql) {
    return {
      _params: [],
      bind(...params) {
        this._params = params;
        return this;
      },
      async first() {
        const stmt = sqliteDb.prepare(sql);
        const row = stmt.get(...this._params);
        return row === undefined ? null : row;
      },
      async all() {
        const stmt = sqliteDb.prepare(sql);
        const results = stmt.all(...this._params);
        return { success: true, results };
      },
      async run() {
        const stmt = sqliteDb.prepare(sql);
        const info = stmt.run(...this._params);
        return {
          success: true,
          meta: { changes: Number(info?.changes ?? 0) },
          changes: Number(info?.changes ?? 0),
        };
      },
    };
  }
  return {
    prepare,
    async batch(statements) {
      const out = [];
      for (const s of statements) {
        out.push(await s.run());
      }
      return out;
    },
  };
}

function createMockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
  };
  return child;
}

test("loadAccountsConfig returns inactive empty pool when accounts.json is absent and validates schema when present", () => {
  const tmp = makeTempDir();
  try {
    const missing = loadAccountsConfig(path.join(tmp, "accounts.json"), {});
    assert.deepEqual(missing.accounts, []);
    assert.equal(missing.defaultAccount, "");

    const accountsPath = path.join(tmp, "accounts.json");
    fs.writeFileSync(
      accountsPath,
      JSON.stringify({
        version: 1,
        defaultAccount: "ezios",
        accounts: [
          {
            id: "ezios",
            email: "EZIOS@example.com",
            homeDir: "/home/ubuntu",
            maxConcurrent: 3,
          },
          {
            id: "acc3",
            email: "acc3@example.com",
            homeDir: "/home/ubuntu/.agy-accounts/acc3",
            weight: 1.5,
            projects: ["jianghu", "acnh-hanzi-ipad"],
          },
        ],
      }),
      "utf8"
    );

    const loaded = loadAccountsConfig(accountsPath, {});
    assert.equal(loaded.defaultAccount, "ezios");
    assert.equal(loaded.weeklyExpiryWindowHours, DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS);
    assert.equal(loaded.weeklyExpiryMaxBonus, DEFAULT_WEEKLY_EXPIRY_MAX_BONUS);
    assert.equal(loaded.accounts.length, 2);
    assert.equal(loaded.accounts[0].email, "ezios@example.com");
    assert.equal(loaded.accounts[0].maxConcurrent, 3);
    assert.equal(loaded.accounts[1].maxConcurrent, null);
    assert.deepEqual(loaded.accounts[1].projects, ["jianghu", "acnh-hanzi-ipad"]);

    // Reject duplicate IDs
    const dupPath = path.join(tmp, "dup.json");
    fs.writeFileSync(
      dupPath,
      JSON.stringify({ accounts: [{ id: "dup" }, { id: "dup" }] }),
      "utf8"
    );
    assert.throws(() => loadAccountsConfig(dupPath, {}), /Duplicate account id/);

    // Reject unsafe linuxUser
    const badUserPath = path.join(tmp, "bad-user.json");
    fs.writeFileSync(
      badUserPath,
      JSON.stringify({ accounts: [{ id: "a1", linuxUser: "bad;rm -rf /" }] }),
      "utf8"
    );
    assert.throws(() => loadAccountsConfig(badUserPath, {}), /Invalid linuxUser/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveRemoteProjectForAccount isolates legacy remoteProject to defaultAccount and maps per-account remoteProjects", () => {
  const tmp = makeTempDir();
  try {
    const projectsPath = path.join(tmp, "projects.json");
    fs.writeFileSync(
      projectsPath,
      JSON.stringify({
        projects: [
          {
            key: "spec-flow",
            name: "SpecFlow",
            remoteProject: "uuid-spec-ezios",
            linear: { teamKeys: ["ZTA"] },
          },
          {
            key: "jianghu",
            name: "Jianghu",
            remoteProject: "uuid-jh-ezios",
            remoteProjects: {
              ezios: "uuid-jh-ezios",
              lina: "uuid-jh-lina",
              acc3: "uuid-jh-acc3",
            },
            linear: { projectNames: ["Jianghu"] },
          },
          {
            key: "acc3-only",
            name: "Acc3 Only",
            remoteProjects: {
              acc3: "uuid-only-acc3",
            },
            linear: { projectNames: ["Acc3 Only"] },
          },
        ],
      }),
      "utf8"
    );

    const cfg = loadProjectsConfig(projectsPath);
    const specFlow = cfg.projects[0];
    const jianghu = cfg.projects[1];
    const acc3Only = cfg.projects[2];

    // spec-flow only has legacy remoteProject -> eligible ONLY for defaultAccount ("ezios"), never leaks to acc3
    assert.equal(
      resolveRemoteProjectForAccount(specFlow, "ezios", { projectsConfig: cfg, defaultAccountId: "ezios" }),
      "uuid-spec-ezios"
    );
    assert.equal(
      resolveRemoteProjectForAccount(specFlow, "acc3", { projectsConfig: cfg, defaultAccountId: "ezios" }),
      ""
    );

    // jianghu has explicit per-account UUIDs
    assert.equal(
      resolveRemoteProjectForAccount(jianghu, "lina", { projectsConfig: cfg, defaultAccountId: "ezios" }),
      "uuid-jh-lina"
    );
    assert.equal(
      resolveRemoteProjectForAccount(jianghu, "acc3", { projectsConfig: cfg, defaultAccountId: "ezios" }),
      "uuid-jh-acc3"
    );

    // acc3-only has NO legacy remoteProject -> must NOT match defaultAccount ("ezios")
    assert.equal(
      resolveRemoteProjectForAccount(acc3Only, "ezios", { projectsConfig: cfg, defaultAccountId: "ezios" }),
      ""
    );
    assert.equal(
      resolveRemoteProjectForAccount(acc3Only, "acc3", { projectsConfig: cfg, defaultAccountId: "ezios" }),
      "uuid-only-acc3"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseAccountDirective extracts inline bracket, flag, and label overrides while ignoring fenced code blocks", () => {
  assert.deepEqual(
    parseAccountDirective({
      texts: ["```bash\n[account: fake]\n--account fake2\n```\nPlease run [account: acc3] on this."],
    }),
    { accountId: "acc3", source: "directive" }
  );
  assert.deepEqual(
    parseAccountDirective({ texts: ["Use --account=lina for this run"] }),
    { accountId: "lina", source: "directive" }
  );
  assert.deepEqual(
    parseAccountDirective({ texts: ["Normal text"], labels: [{ name: "account:ezios" }] }),
    { accountId: "ezios", source: "label" }
  );
  assert.equal(inferModelGroup("claude-opus-5-5-high"), "claude");
  assert.equal(inferModelGroup("gemini-4-neon-high"), "gemini");
  assert.equal(isFailoverEligibleLaunchError(new Error("Rate limit exceeded (429)")), true);
  assert.equal(isFailoverEligibleLaunchError(new Error("Please sign in to continue")), true);
  assert.equal(isFailoverEligibleLaunchError(new Error("Syntax error in prompt")), false);
});

test("parseQuotaSnapshot parses real agy usage --json (including 0% weekly without 5h bucket) and VibLab Dash format", () => {
  const realExhaustedAgyJson = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0,
                reset_time: "2026-12-08T07:00:08Z",
              },
            ],
          },
          {
            name: "Claude Models",
            buckets: [
              { id: "claude-5h", window: "5h", remaining_fraction: 0.85 },
              { id: "claude-weekly", window: "weekly", remaining_fraction: 0.6 },
            ],
          },
        ],
      },
    },
  };

  const gem = parseQuotaSnapshot(realExhaustedAgyJson, "gemini");
  assert.equal(gem.available, true);
  assert.equal(gem.pct5h, 0);
  assert.equal(gem.pctWeekly, 0);
  assert.equal(gem.exhausted, true);
  assert.equal(gem.resetTime, "2026-12-08T07:00:08Z");

  const claude = parseQuotaSnapshot(realExhaustedAgyJson, "claude");
  assert.equal(claude.available, true);
  assert.equal(claude.pct5h, 85);
  assert.equal(claude.pctWeekly, 60);
  assert.equal(claude.exhausted, false);

  const dashAccount = {
    email: "linayanse@gmail.com",
    buckets: [
      { key: "gemini-5h", group: "gemini", remainingPct: 100 },
      { key: "gemini-weekly", group: "gemini", remainingPct: 72.5 },
    ],
  };
  const dashGem = parseQuotaSnapshot(dashAccount, "gemini");
  assert.equal(dashGem.available, true);
  assert.equal(dashGem.pct5h, 100);
  assert.equal(dashGem.pctWeekly, 72.5);
  assert.equal(dashGem.exhausted, false);
});

test("buildAccountSpawnSpec isolates HOME/XDG, resolves runner agy binary, and wraps cross-user sudo cleanly", () => {
  // Single-account pass-through
  const passthrough = buildAccountSpawnSpec({
    account: null,
    command: "python3",
    args: ["launch.py"],
    defaultAgyBin: "agy",
  });
  assert.equal(passthrough.command, "python3");
  assert.equal(passthrough.env, undefined);
  assert.equal(passthrough.isolated, false);

  // Same-user isolated homeDir avoids /usr/local/bin/agy wrapper failure
  const existingPaths = new Set(["/home/ubuntu/.local/bin/agy"]);
  const resolvedBin = resolveAccountAgyBin(
    { id: "acc3", homeDir: "/home/ubuntu/.agy-accounts/acc3", agyBin: "" },
    "agy",
    {
      baseEnv: { HOME: "/home/ubuntu" },
      existsSyncImpl: (p) => existingPaths.has(p),
    }
  );
  assert.equal(resolvedBin, "/home/ubuntu/.local/bin/agy");

  const isolated = buildAccountSpawnSpec({
    account: { id: "acc3", homeDir: "/home/ubuntu/.agy-accounts/acc3", agyBin: resolvedBin, linuxUser: "" },
    command: "python3",
    args: ["launch.py", "--agy-bin", resolvedBin],
    defaultAgyBin: "agy",
    baseEnv: { HOME: "/home/ubuntu", PATH: "/usr/bin" },
    currentUser: "ubuntu",
  });
  assert.equal(isolated.command, "python3");
  assert.equal(isolated.env.HOME, "/home/ubuntu/.agy-accounts/acc3");
  assert.equal(isolated.env.XDG_CONFIG_HOME, "/home/ubuntu/.agy-accounts/acc3/.config");
  assert.equal(isolated.env.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
  assert.equal(isolated.isolated, true);

  // Cross-user sudo wrapper (no shell interpolation)
  const crossUser = buildAccountSpawnSpec({
    account: { id: "lina", homeDir: "/home/linear", agyBin: "/home/linear/.local/bin/agy", linuxUser: "linear" },
    command: "python3",
    args: ["launch.py"],
    defaultAgyBin: "agy",
    baseEnv: { HOME: "/home/ubuntu", PATH: "/usr/bin" },
    currentUser: "ubuntu",
  });
  assert.equal(crossUser.command, "sudo");
  assert.deepEqual(crossUser.args.slice(0, 5), ["-n", "-u", "linear", "--", "env"]);
  assert.ok(crossUser.args.includes("HOME=/home/linear"));
  assert.equal(crossUser.args[crossUser.args.length - 2], "python3");
  assert.equal(crossUser.args[crossUser.args.length - 1], "launch.py");
});

test("AccountPool.selectAccount skips exhausted accounts, respects concurrency/LRU, and honors overrides", async () => {
  const tmp = makeTempDir();
  try {
    const accountsFile = path.join(tmp, "accounts.json");
    const quotasFile = path.join(tmp, "model-quotas.json");
    fs.writeFileSync(
      accountsFile,
      JSON.stringify({
        version: 1,
        defaultAccount: "ezios",
        strategy: "quota-balanced",
        quotasFile,
        accounts: [
          { id: "ezios", email: "ezios@example.com", homeDir: "/home/ubuntu", maxConcurrent: 2 },
          { id: "lina", email: "lina@example.com", homeDir: "/home/ubuntu/.agy-accounts/lina", maxConcurrent: 2 },
          { id: "acc3", email: "acc3@example.com", homeDir: "/home/ubuntu/.agy-accounts/acc3", maxConcurrent: 2 },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      quotasFile,
      JSON.stringify({
        accounts: [
          {
            email: "ezios@example.com",
            buckets: [{ key: "gemini-weekly", group: "gemini", remainingPct: 0 }],
          },
          {
            email: "lina@example.com",
            buckets: [
              { key: "gemini-5h", group: "gemini", remainingPct: 80 },
              { key: "gemini-weekly", group: "gemini", remainingPct: 70 },
            ],
          },
          {
            email: "acc3@example.com",
            buckets: [
              { key: "gemini-5h", group: "gemini", remainingPct: 100 },
              { key: "gemini-weekly", group: "gemini", remainingPct: 100 },
            ],
          },
        ],
      }),
      "utf8"
    );

    const activeCounts = new Map();
    const pool = new AccountPool({
      config: { paths: { accountsFile }, launcher: { agyBin: "agy" } },
      getActiveCountByAccountFn: (id) => activeCounts.get(id) || 0,
    });

    const project = {
      key: "jianghu",
      name: "Jianghu",
      remoteProject: "uuid-ezios",
      remoteProjects: { ezios: "uuid-ezios", lina: "uuid-lina", acc3: "uuid-acc3" },
    };

    // 1. Picks acc3 (100%/100%) over lina (80%/70%) and skips exhausted ezios (0%)
    const pick1 = await pool.selectAccount({ project, modelGroup: "gemini" });
    assert.equal(pick1.account.id, "acc3");
    assert.equal(pick1.remoteProject, "uuid-acc3");

    // 2. When acc3 is busy (active=2), spreads next job to lina
    activeCounts.set("acc3", 2);
    const pick2 = await pool.selectAccount({ project, modelGroup: "gemini" });
    assert.equal(pick2.account.id, "lina");
    assert.equal(pick2.remoteProject, "uuid-lina");

    // 3. Explicit override picks ezios even when exhausted if requested
    const pickOverride = await pool.selectAccount({
      project,
      modelGroup: "gemini",
      overrideAccountId: "ezios",
    });
    assert.equal(pickOverride.account.id, "ezios");
    assert.equal(pickOverride.remoteProject, "uuid-ezios");

    // 4. Single-eligible project (spec-flow) only routes to ezios
    const specFlow = { key: "spec-flow", name: "SpecFlow", remoteProject: "uuid-spec" };
    const pickSpec = await pool.selectAccount({ project: specFlow, modelGroup: "gemini" });
    assert.equal(pickSpec.account.id, "ezios");
    assert.equal(pickSpec.remoteProject, "uuid-spec");
    assert.match(pickSpec.reason, /only eligible account/);

    // 5. Missing bound account throws clear diagnostic error on session resume
    assert.throws(
      () => pool.resolveSessionAccount("deleted-account"),
      /Session is bound to account "deleted-account"/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("RemoteAgentLauncher & RemoteStreamWatcher pass isolated account HOME env and restore active sessions by accountId", async () => {
  const tmp = makeTempDir();
  try {
    const execCalls = [];
    const config = {
      rootDir: tmp,
      launcher: {
        remoteMode: "accept-edits",
        maxConcurrentLaunches: 2,
        detachMode: true,
        agyBin: "/opt/bin/agy",
        pythonBin: "python3",
      },
      paths: {
        logsDir: path.join(tmp, "logs"),
        launchScript: path.join(tmp, "launch.py"),
        watchScript: path.join(tmp, "watch.py"),
        cancelScript: path.join(tmp, "cancel.py"),
      },
      watcher: { enabled: true, maxConcurrent: 4, maxDurationSec: 3600 },
    };

    const acc3 = {
      id: "acc3",
      email: "acc3@example.com",
      homeDir: path.join(tmp, "home-acc3"),
      agyBin: "/opt/bin/agy-real",
      linuxUser: "",
    };

    const launcher = new RemoteAgentLauncher({
      config,
      execFileImpl: async (cmd, args, opts) => {
        execCalls.push({ cmd, args, opts });
        return {
          stdout: JSON.stringify({ ok: true, conversationId: "conv-acc3-1", aceUvmId: "uvm-1" }),
        };
      },
    });

    await launcher.launchNew({
      remoteProject: "uuid-acc3",
      account: acc3,
      issueIdentifier: "ENG-1",
      prompt: "hello",
    });
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].opts.env.HOME, acc3.homeDir);
    assert.equal(execCalls[0].args[execCalls[0].args.indexOf("--agy-bin") + 1], "/opt/bin/agy-real");

    await launcher.cancel({ conversationId: "conv-acc3-1", account: acc3 });
    assert.equal(execCalls.length, 2);
    assert.equal(execCalls[1].opts.env.HOME, acc3.homeDir);

    const spawnCalls = [];
    const store = new SessionStore(path.join(tmp, "sessions.json"));
    store.upsert("sess-1", {
      status: "active",
      agyConversationId: "conv-acc3-1",
      issueIdentifier: "ENG-1",
      accountId: "acc3",
    });
    const watcher = new RemoteStreamWatcher({
      config,
      linearClient: { createAgentActivity: async () => ({}), updateAgentSession: async () => ({}) },
      sessionStore: store,
      resolveAccountFn: (id) => (id === "acc3" ? acc3 : null),
      spawnImpl: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return createMockChild();
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    const restored = watcher.restoreActiveSessions();
    assert.equal(restored, 1);
    assert.equal(watcher.activeCountByAccount("acc3"), 1);
    assert.equal(watcher.isWatching("sess-1"), true);
    assert.equal(watcher.isWatching("sess-missing"), false);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].opts.env.HOME, acc3.homeDir);
    assert.equal(spawnCalls[0].args[spawnCalls[0].args.indexOf("--agy-bin") + 1], "/opt/bin/agy-real");
    watcher.stopAll();
    assert.equal(watcher.isWatching("sess-1"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("EdgeRunner + Edge Worker D1 end-to-end: multi-account selection, failover, session affinity across follow-up/CI/hydration/stop, and /health accounts", async () => {
  const tmp = makeTempDir();
  const sqlite = new DatabaseSync(":memory:");
  try {
    fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
    const quotasFile = path.join(tmp, "quotas.json");
    fs.writeFileSync(
      path.join(tmp, "config", "projects.json"),
      JSON.stringify({
        projects: [
          {
            key: "jianghu",
            name: "Jianghu",
            githubRepo: "anilpixel/jianghu",
            remoteProject: "uuid-jh-ezios",
            remoteProjects: {
              ezios: "uuid-jh-ezios",
              acc3: "uuid-jh-acc3",
              acc4: "uuid-jh-acc4",
            },
            linear: { projectNames: ["Jianghu"] },
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, "config", "accounts.json"),
      JSON.stringify({
        version: 1,
        defaultAccount: "ezios",
        strategy: "quota-balanced",
        quotasFile,
        accounts: [
          { id: "ezios", email: "ezios@example.com", homeDir: "/home/ezios", maxConcurrent: 2 },
          { id: "acc3", email: "acc3@example.com", homeDir: "/home/acc3", maxConcurrent: 2 },
          { id: "acc4", email: "acc4@example.com", homeDir: "/home/acc4", maxConcurrent: 2 },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      quotasFile,
      JSON.stringify({
        accounts: [
          { email: "ezios@example.com", buckets: [{ key: "gemini-weekly", group: "gemini", remainingPct: 0 }] },
          {
            email: "acc3@example.com",
            buckets: [
              { key: "gemini-5h", group: "gemini", remainingPct: 100 },
              { key: "gemini-weekly", group: "gemini", remainingPct: 100 },
            ],
          },
          {
            email: "acc4@example.com",
            buckets: [
              { key: "gemini-5h", group: "gemini", remainingPct: 80 },
              { key: "gemini-weekly", group: "gemini", remainingPct: 80 },
            ],
          },
        ],
      }),
      "utf8"
    );

    const d1 = createSqliteD1Adapter(sqlite);
    const linearActivities = [];
    const linearFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      const q = String(body.query || "");
      if (/AgentActivityCreate|agentActivityCreate/.test(q)) {
        linearActivities.push(body.variables?.input);
        return new Response(JSON.stringify({ data: { agentActivityCreate: { success: true, agentActivity: { id: "act-1" } } } }));
      }
      if (/AgentSessionUpdate|agentSessionUpdate/.test(q)) {
        return new Response(JSON.stringify({ data: { agentSessionUpdate: { success: true } } }));
      }
      if (/IssueContext|issue\(id:/.test(q)) {
        return new Response(
          JSON.stringify({
            data: {
              issue: {
                id: "iss-99",
                identifier: "PER-99",
                title: "Multi-account test",
                description: "Test pool",
                branchName: "per-99-pool",
                project: { id: "p-jh", name: "Jianghu", slugId: "jh" },
                team: { key: "PER" },
                labels: { nodes: [] },
              },
            },
          })
        );
      }
      return new Response(JSON.stringify({ data: {} }));
    };

    const edgeEnv = {
      DB: d1,
      PUBLIC_BASE_URL: "https://edge.test",
      LINEAR_CLIENT_ID: "cid",
      LINEAR_CLIENT_SECRET: "csec",
      LINEAR_WEBHOOK_SECRET: "whsec",
      GITHUB_WEBHOOK_SECRET: "ghsec",
      RUNNER_SHARED_SECRET: "runsec",
    };
    const backgroundPromises = [];
    const makeCtx = () => ({
      waitUntil(p) {
        backgroundPromises.push(p);
      },
    });
    const flushEdgeBackground = async () => {
      while (backgroundPromises.length > 0) {
        const batch = backgroundPromises.splice(0, backgroundPromises.length);
        await Promise.all(batch);
      }
    };
    const edgeHandler = createEdgeWorkerHandler({ fetchImpl: linearFetch });
    const edgeFetch = async (url, init) => {
      const res = await edgeHandler(new Request(url, init), edgeEnv, makeCtx());
      await flushEdgeBackground();
      return res;
    };

    // Seed Linear OAuth token
    await edgeFetch("https://edge.test/api/runner/bootstrap", {
      method: "POST",
      headers: { Authorization: "Bearer runsec", "Content-Type": "application/json" },
      body: JSON.stringify({
        token: {
          accessToken: "lin_tok",
          refreshToken: "lin_ref",
          expiresAt: Date.now() + 3_600_000,
          authMode: "oauth",
        },
        sessions: [],
      }),
    });

    // Helper to sign Linear webhook
    const crypto = await import("node:crypto");
    const postLinear = async (payload) => {
      const raw = JSON.stringify(payload);
      const sig = crypto.createHmac("sha256", "whsec").update(raw).digest("hex");
      const res = await edgeFetch("https://edge.test/webhooks/linear", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Linear-Signature": sig,
          "Linear-Delivery": crypto.randomUUID(),
        },
        body: raw,
      });
      assert.equal(res.status, 200);
    };

    // 1. Trigger created event -> acc3 is picked first, simulate 429 on acc3 -> automatic failover to acc4!
    await postLinear({
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: Date.now(),
      agentSession: {
        id: "ase-multi-1",
        issue: { id: "iss-99", identifier: "PER-99", title: "Multi-account test" },
      },
      promptContext: "<issue identifier=\"PER-99\"><title>Multi-account test</title></issue>",
    });

    const launchLog = [];
    const resumeLog = [];
    const cancelLog = [];
    const watchLog = [];

    const config = loadConfig(tmp, {
      EDGE_BASE_URL: "https://edge.test",
      RUNNER_SHARED_SECRET: "runsec",
      RUNNER_ID: "test-runner",
      HINDSIGHT_PREFETCH_ENABLED: "false",
      WORKFLOW_FETCH_ENABLED: "false",
      TRIAGE_SYNC_ENABLED: "false",
    });

    const fakeLauncher = {
      async launchNew(opts) {
        launchLog.push({ remoteProject: opts.remoteProject, accountId: opts.account?.id });
        if (opts.account?.id === "acc3") {
          throw new Error("Rate limit exceeded (429) on acc3");
        }
        return { ok: true, conversationId: "conv-acc4-99", aceUvmId: "uvm-acc4" };
      },
      async resume(opts) {
        resumeLog.push({ conversationId: opts.conversationId, accountId: opts.account?.id });
        return { ok: true, conversationId: opts.conversationId };
      },
      async cancel(opts) {
        cancelLog.push({ conversationId: opts.conversationId, accountId: opts.account?.id });
        return { ok: true, cancelled: true };
      },
    };
    const fakeWatcher = {
      active: new Map(),
      activeCount() {
        return this.active.size;
      },
      activeCountByAccount(id) {
        let n = 0;
        for (const e of this.active.values()) if (e.accountId === id) n += 1;
        return n;
      },
      start(opts) {
        watchLog.push({ sid: opts.agentSessionId, accountId: opts.account?.id, isResume: Boolean(opts.isResume) });
        this.active.set(opts.agentSessionId, { accountId: opts.account?.id || null });
        return true;
      },
      stop(sid) {
        this.active.delete(sid);
      },
      stopAll() {
        this.active.clear();
      },
    };

    const runner = new EdgeRunner({
      config,
      launcher: fakeLauncher,
      watcher: fakeWatcher,
      fetchImpl: edgeFetch,
      logger: { log() {}, warn() {}, error() {} },
    });

    await runner.pollOnce({ waitForJobs: true });
    assert.deepEqual(launchLog, [
      { remoteProject: "uuid-jh-acc3", accountId: "acc3" },
      { remoteProject: "uuid-jh-acc4", accountId: "acc4" },
    ]);
    assert.equal(watchLog[0].accountId, "acc4");

    // 2. Verify /health exposes sanitized accounts summary after next heartbeat
    await runner.pollOnce({ waitForJobs: true });
    const healthRes = await edgeFetch("https://edge.test/health", { method: "GET" });
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.accounts.length, 3);
    assert.equal(health.accounts.find((a) => a.id === "ezios").exhausted, true);
    assert.equal(health.accounts.find((a) => a.id === "acc4").activeCount, 1);

    // 3. Even though acc3 has higher quota (100% vs 80%), follow-up MUST stick to bound account acc4!
    await postLinear({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: Date.now(),
      agentSession: {
        id: "ase-multi-1",
        issue: { id: "iss-99", identifier: "PER-99" },
      },
      agentActivity: { body: "Please add one more test" },
    });
    await runner.pollOnce({ waitForJobs: true });
    assert.deepEqual(resumeLog, [{ conversationId: "conv-acc4-99", accountId: "acc4" }]);
    assert.equal(watchLog[watchLog.length - 1].accountId, "acc4");

    // 4. Simulate runner restart hydration -> active session hydrates watcher with accountId="acc4"
    fakeWatcher.active.clear();
    const runner2 = new EdgeRunner({
      config,
      launcher: fakeLauncher,
      watcher: fakeWatcher,
      fetchImpl: edgeFetch,
      logger: { log() {}, warn() {}, error() {} },
    });
    await runner2.pollOnce({ waitForJobs: true });
    assert.equal(watchLog[watchLog.length - 1].accountId, "acc4");
    assert.equal(watchLog[watchLog.length - 1].isResume, true);

    // 5. Linear stop signal -> stop_session carries accountId="acc4" to launcher.cancel
    await postLinear({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: Date.now(),
      agentSession: {
        id: "ase-multi-1",
        issue: { id: "iss-99", identifier: "PER-99" },
      },
      agentActivity: { signal: "stop" },
    });
    await runner2.pollOnce({ waitForJobs: true });
    assert.deepEqual(cancelLog, [{ conversationId: "conv-acc4-99", accountId: "acc4" }]);
  } finally {
    sqlite.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("EventDispatcher preserves account affinity on standalone mode launch, follow-up, and GitHub CI auto-fix", async () => {
  const tmp = makeTempDir();
  try {
    fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
    const quotasFile = path.join(tmp, "quotas.json");
    fs.writeFileSync(
      path.join(tmp, "config", "projects.json"),
      JSON.stringify({
        projects: [
          {
            key: "app",
            name: "App",
            githubRepo: "acme/app",
            remoteProjects: { a1: "uuid-a1", a2: "uuid-a2" },
            linear: { projectNames: ["App"] },
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, "config", "accounts.json"),
      JSON.stringify({
        version: 1,
        defaultAccount: "a1",
        quotasFile,
        accounts: [
          { id: "a1", email: "a1@example.com", homeDir: "/home/a1" },
          { id: "a2", email: "a2@example.com", homeDir: "/home/a2" },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      quotasFile,
      JSON.stringify({
        accounts: [
          { email: "a1@example.com", buckets: [{ key: "gemini-5h", group: "gemini", remainingPct: 10 }] },
          { email: "a2@example.com", buckets: [{ key: "gemini-5h", group: "gemini", remainingPct: 95 }] },
        ],
      }),
      "utf8"
    );

    const config = loadConfig(tmp, {
      PUBLIC_BASE_URL: "https://bridge.local",
      LINEAR_WEBHOOK_SECRET: "sec",
      HINDSIGHT_PREFETCH_ENABLED: "false",
      WORKFLOW_FETCH_ENABLED: "false",
    });
    const sessionStore = new SessionStore(path.join(tmp, "sessions.json"));
    const calls = [];
    const launcher = {
      async launchNew(opts) {
        calls.push({ op: "launchNew", accountId: opts.account?.id, remoteProject: opts.remoteProject });
        return { ok: true, conversationId: "conv-a2" };
      },
      async resume(opts) {
        calls.push({ op: "resume", accountId: opts.account?.id, conversationId: opts.conversationId });
        return { ok: true, conversationId: opts.conversationId };
      },
    };
    const linearClient = {
      async createAgentActivity() {
        return { success: true };
      },
      async updateAgentSession() {
        return { success: true };
      },
      async getIssueContext() {
        return {
          id: "iss-1",
          identifier: "ENG-1",
          title: "Test",
          branchName: "eng-1-test",
          project: { name: "App" },
          labels: { nodes: [] },
        };
      },
    };

    const dispatcher = new EventDispatcher({
      config,
      linearClient,
      sessionStore,
      launcher,
      logger: { log() {}, warn() {}, error() {} },
    });

    await dispatcher.handleEvent({
      agentSessionId: "ase-standalone-1",
      action: "created",
      issue: { id: "iss-1", identifier: "ENG-1", title: "Test" },
    });

    assert.deepEqual(calls[0], { op: "launchNew", accountId: "a2", remoteProject: "uuid-a2" });
    assert.equal(sessionStore.get("ase-standalone-1").accountId, "a2");

    // Flip quotas so a1 is higher; CI auto-fix MUST still resume on a2!
    fs.writeFileSync(
      quotasFile,
      JSON.stringify({
        accounts: [
          { email: "a1@example.com", buckets: [{ key: "gemini-5h", group: "gemini", remainingPct: 100 }] },
          { email: "a2@example.com", buckets: [{ key: "gemini-5h", group: "gemini", remainingPct: 5 }] },
        ],
      }),
      "utf8"
    );

    const ghRes = await dispatcher.handleGitHubEvent({
      kind: "ci_failure",
      repo: "acme/app",
      branch: "eng-1-test",
      name: "tests",
      headSha: "abc123",
    });
    assert.equal(ghRes.handled, true);
    assert.deepEqual(calls[1], { op: "resume", accountId: "a2", conversationId: "conv-a2" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python provisioning & env-setup scripts support --account remoteProjects maps", () => {
  const tmp = makeTempDir();
  try {
    const projectsFile = path.join(tmp, "projects.json");
    fs.writeFileSync(
      projectsFile,
      JSON.stringify({
        projects: [
          { key: "spec-flow", name: "SpecFlow", githubRepo: "org/spec-flow", remoteProject: "uuid-sf" },
          { key: "jianghu", name: "Jianghu", githubRepo: "me/jianghu", remoteProject: "uuid-jh-ezios" },
          { key: "local-ops", name: "Local", execution: "local" },
        ],
      }),
      "utf8"
    );

    const out = execFileSync(
      "python3",
      [
        "-c",
        `
import json, sys
sys.path.insert(0, "scripts")
from provision_remote_projects import build_specs_from_projects_file, merge_results_into_projects_file
from sync_remote_env_setup import load_target_projects

specs = build_specs_from_projects_file(sys.argv[1], skip=["spec-flow"])
assert [s["key"] for s in specs] == ["jianghu"], specs

updated = merge_results_into_projects_file(sys.argv[1], "acc3", [{"key": "jianghu", "name": "jianghu", "id": "uuid-jh-acc3"}])
assert updated == 1

targets_acc3 = load_target_projects(sys.argv[1], account="acc3")
assert len(targets_acc3) == 1 and targets_acc3[0]["remoteProject"] == "uuid-jh-acc3", targets_acc3

targets_legacy = load_target_projects(sys.argv[1])
assert [t["key"] for t in targets_legacy] == ["spec-flow", "jianghu"], targets_legacy
print("OK")
`,
        projectsFile,
      ],
      { cwd: path.resolve(import.meta.dirname, "../.."), encoding: "utf8" }
    );
    assert.equal(out.trim(), "OK");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseQuotaSnapshot preserves weeklyResetTime/resetTime5h, maps 3p -> claude, treats disabled:true as 0%, and ignores <2020 sentinel timestamps", () => {
  const cliWith3pAndSentinels = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.85,
                reset_time: "2026-12-19T19:00:00Z",
              },
              {
                id: "gemini-weekly-stale",
                window: "weekly",
                remaining_fraction: 0.4,
                reset_time: "1970-01-01T00:00:00Z",
              },
              {
                id: "gemini-weekly-real",
                window: "weekly",
                remaining_fraction: 0.355,
                reset_time: "2026-12-20T01:00:00Z",
              },
            ],
          },
          {
            name: "3P Models",
            buckets: [
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 0.9,
                reset_time: "2026-12-19T18:00:00Z",
              },
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: 1,
                disabled: true,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  };

  const gem = parseQuotaSnapshot(cliWith3pAndSentinels, "gemini");
  assert.equal(gem.available, true);
  assert.equal(gem.pct5h, 85);
  assert.equal(gem.pctWeekly, 35.5);
  assert.equal(gem.exhausted, false);
  assert.equal(gem.resetTime5h, "2026-12-19T19:00:00Z");
  assert.equal(gem.weeklyResetTime, "2026-12-20T01:00:00Z");

  // 3P Models maps to "claude", disabled:true forces 0% / exhausted, and 1970 sentinel is ignored
  const claude = parseQuotaSnapshot(cliWith3pAndSentinels, "claude");
  assert.equal(claude.available, true);
  assert.equal(claude.pct5h, 90);
  assert.equal(claude.pctWeekly, 0);
  assert.equal(claude.exhausted, true);
  assert.equal(claude.resetTime5h, "2026-12-19T18:00:00Z");
  assert.equal(claude.weeklyResetTime, null);

  // Also test 3p bucket key under an unrelated group name + VibLab Dash format with group:"3p"
  const cliUnlabeled3p = {
    command: {
      data: {
        groups: [
          {
            name: "Third-Party",
            buckets: [
              { id: "3p-5h", window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-19T20:00:00Z" },
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.7, reset_time: "2026-12-21T00:00:00Z" },
            ],
          },
        ],
      },
    },
  };
  const claudeKeyFallback = parseQuotaSnapshot(cliUnlabeled3p, "claude");
  assert.equal(claudeKeyFallback.available, true);
  assert.equal(claudeKeyFallback.pct5h, 50);
  assert.equal(claudeKeyFallback.pctWeekly, 70);
  assert.equal(claudeKeyFallback.weeklyResetTime, "2026-12-21T00:00:00Z");

  const dash3p = {
    email: "ezios@example.com",
    buckets: [
      { key: "3p-5h", group: "3p", remainingPct: 100, disabled: true, resetTime: "1970-01-01T00:00:00Z" },
      { key: "3p-weekly", group: "3p", remainingPct: 80, resetTime: "2019-12-31T23:59:59Z" },
    ],
  };
  const dashClaude = parseQuotaSnapshot(dash3p, "claude");
  assert.equal(dashClaude.available, true);
  assert.equal(dashClaude.pct5h, 0);
  assert.equal(dashClaude.exhausted, true);
  assert.equal(dashClaude.resetTime5h, null);
  assert.equal(dashClaude.weeklyResetTime, null);
  assert.equal(dashClaude.resetTime, null);

  // Guard against misclassifying "Gemini 3Pro" / "gemini-3pro" as "claude" (3p)
  const gemini3ProCli = {
    command: {
      data: {
        groups: [
          {
            name: "Gemini 3Pro",
            buckets: [
              { id: "gemini-3pro-5h", window: "5h", remaining_fraction: 0.75 },
              { id: "gemini-3pro-weekly", window: "weekly", remaining_fraction: 0.5 },
            ],
          },
        ],
      },
    },
  };
  const g3Gem = parseQuotaSnapshot(gemini3ProCli, "gemini");
  assert.equal(g3Gem.available, true);
  assert.equal(g3Gem.pct5h, 75);
  assert.equal(g3Gem.pctWeekly, 50);
  const g3Claude = parseQuotaSnapshot(gemini3ProCli, "claude");
  assert.equal(g3Claude.available, false);
});

test("computeWeeklyExpiryBonus & AccountPool scoring: smooth weekly expiry, no maxConcurrent cliff, burst spill to lina, and low-quota guards", async () => {
  assert.equal(DEFAULT_WEEKLY_EXPIRY_WINDOW_HOURS, 48);
  assert.equal(DEFAULT_WEEKLY_EXPIRY_MAX_BONUS, 120);
  assert.equal(DEFAULT_WEEKLY_EXPIRY_EXPONENT, 0.5);
  assert.equal(DEFAULT_WEEKLY_EXPIRY_QUOTA_POWER, 0.4);
  assert.equal(DEFAULT_WEEKLY_EXPIRY_5H_FLOOR_PCT, 20);
  assert.equal(DEFAULT_WEEKLY_EXPIRY_MIN_WEEKLY_PCT, 3);
  assert.equal(DEFAULT_ACTIVE_COUNT_PENALTY, 10);
  assert.equal(DEFAULT_RECENT_30M_PENALTY, 5);
  assert.equal(DEFAULT_LRU_BONUS, 4);

  const nowMs = Date.parse("2026-12-19T14:00:00Z");
  const hoursFromNow = (h) => new Date(nowMs + h * 3_600_000).toISOString();

  // Direct formula checks
  const anilBonus = computeWeeklyExpiryBonus(
    { available: true, exhausted: false, pct5h: 85, pctWeekly: 35.5, weeklyResetTime: hoursFromNow(11) },
    { nowMs }
  );
  assert.equal(anilBonus.hoursLeft, 11);
  assert.ok(anilBonus.bonus > 85 && anilBonus.bonus < 90, `unexpected anilBonus: ${anilBonus.bonus}`);

  const linaBonus = computeWeeklyExpiryBonus(
    { available: true, exhausted: false, pct5h: 75, pctWeekly: 5.2, weeklyResetTime: hoursFromNow(20) },
    { nowMs }
  );
  assert.equal(linaBonus.hoursLeft, 20);
  assert.ok(linaBonus.bonus > 58 && linaBonus.bonus < 62, `unexpected linaBonus: ${linaBonus.bonus}`);

  // Outside 48h window -> bonus 0
  const eziosBonus = computeWeeklyExpiryBonus(
    { available: true, exhausted: false, pct5h: 100, pctWeekly: 100, weeklyResetTime: hoursFromNow(136.8) },
    { nowMs }
  );
  assert.equal(eziosBonus.bonus, 0);
  assert.equal(eziosBonus.hoursLeft, 136.8);

  const tmp = makeTempDir();
  try {
    const accountsFile = path.join(tmp, "accounts.json");
    const quotasFile = path.join(tmp, "quotas.json");
    // Even if legacy accounts.json still includes maxConcurrent: 2, there must be NO -200 cliff.
    fs.writeFileSync(
      accountsFile,
      JSON.stringify({
        version: 1,
        defaultAccount: "ezios",
        strategy: "quota-balanced",
        quotasFile,
        accounts: [
          { id: "anilpixel", email: "anil@example.com", homeDir: "/home/anil", maxConcurrent: 2 },
          { id: "lina", email: "lina@example.com", homeDir: "/home/lina", maxConcurrent: 2 },
          { id: "ezios", email: "ezios@example.com", homeDir: "/home/ezios", maxConcurrent: 2 },
        ],
      }),
      "utf8"
    );

    const writeQuotas = (accounts) => {
      fs.writeFileSync(quotasFile, JSON.stringify({ accounts }), "utf8");
    };

    const project = {
      key: "jianghu",
      name: "Jianghu",
      remoteProjects: { anilpixel: "u-anil", lina: "u-lina", ezios: "u-ezios" },
    };

    const activeCounts = new Map();
    const makePool = () =>
      new AccountPool({
        config: { paths: { accountsFile }, launcher: { agyBin: "agy" } },
        nowFn: () => nowMs,
        getActiveCountByAccountFn: (id) => activeCounts.get(id) || 0,
      });

    // 1. Idle ordering: anilpixel (~155) > lina (~110) > ezios(100%/100%, 5.7d) (100)
    writeQuotas([
      {
        email: "anil@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 85 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 35.5, resetTime: hoursFromNow(11) },
        ],
      },
      {
        email: "lina@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 75 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 5.2, resetTime: hoursFromNow(20) },
        ],
      },
      {
        email: "ezios@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 100 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 100, resetTime: hoursFromNow(136.8) },
        ],
      },
    ]);

    const poolIdle = makePool();
    const dryIdle = await poolIdle.selectAccount({ project, modelGroup: "gemini", dryRun: true });
    assert.deepEqual(
      dryIdle.candidates.map((c) => c.id),
      ["anilpixel", "lina", "ezios"]
    );
    assert.ok(dryIdle.candidates[0].score > 150);
    assert.ok(dryIdle.candidates[1].score > 108 && dryIdle.candidates[1].score < 115);
    assert.equal(dryIdle.candidates[2].score, 100);
    assert.match(dryIdle.reason, /exp=\+/);

    // 2. lina (75%/5.2%, 20h) beats idle ezios (85%/60%, 5.7d) AND ezios (100%/100%, 5.7d)
    const poolLinaVsEzios100 = makePool();
    const linaOverEzios100 = await poolLinaVsEzios100.selectAccount({
      project,
      modelGroup: "gemini",
      excludeAccountIds: ["anilpixel"],
      dryRun: true,
    });
    assert.equal(linaOverEzios100.account.id, "lina");

    writeQuotas([
      {
        email: "anil@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 85 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 35.5, resetTime: hoursFromNow(11) },
        ],
      },
      {
        email: "lina@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 75 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 5.2, resetTime: hoursFromNow(20) },
        ],
      },
      {
        email: "ezios@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 85 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 60, resetTime: hoursFromNow(136.8) },
        ],
      },
    ]);

    const poolNoCliff = makePool();
    // 3. No -200 slot cliff: anilpixel at activeCount=2 (== maxConcurrent) still beats ezios & lina!
    activeCounts.set("anilpixel", 2);
    const noCliffPick = await poolNoCliff.selectAccount({ project, modelGroup: "gemini", dryRun: true });
    assert.equal(noCliffPick.account.id, "anilpixel");
    assert.ok(noCliffPick.candidates[0].score > 130, `expected no -200 cliff, got ${noCliffPick.candidates[0].score}`);

    // 4. Burst on anilpixel spills to lina BEFORE ezios
    activeCounts.clear();
    const poolBurst = makePool();
    const burstPicks = [];
    for (let i = 0; i < 4; i += 1) {
      const p = await poolBurst.selectAccount({ project, modelGroup: "gemini" });
      burstPicks.push(p.account.id);
      activeCounts.set(p.account.id, (activeCounts.get(p.account.id) || 0) + 1);
    }
    assert.ok(burstPicks.includes("anilpixel"));
    assert.ok(burstPicks.includes("lina"), `expected burst to spill to lina, got ${burstPicks.join(",")}`);
    assert.ok(!burstPicks.includes("ezios"), `expected ezios not picked during burst, got ${burstPicks.join(",")}`);
    assert.equal(burstPicks[burstPicks.length - 1], "lina");

    // 5. pctWeekly=1% sliver guard tapers lina below healthy ezios (85%/60%)
    activeCounts.clear();
    writeQuotas([
      {
        email: "lina@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 75 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 1, resetTime: hoursFromNow(20) },
        ],
      },
      {
        email: "ezios@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 85 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 60, resetTime: hoursFromNow(136.8) },
        ],
      },
    ]);
    const poolSliver = makePool();
    const sliverPick = await poolSliver.selectAccount({
      project,
      modelGroup: "gemini",
      excludeAccountIds: ["anilpixel"],
      dryRun: true,
    });
    assert.equal(sliverPick.account.id, "ezios");

    // 6. pct5h=10% floor guard tapers lina below healthy ezios (85%/60%)
    writeQuotas([
      {
        email: "lina@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 10 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 5.2, resetTime: hoursFromNow(20) },
        ],
      },
      {
        email: "ezios@example.com",
        buckets: [
          { key: "gemini-5h", group: "gemini", remainingPct: 85 },
          { key: "gemini-weekly", group: "gemini", remainingPct: 60, resetTime: hoursFromNow(136.8) },
        ],
      },
    ]);
    const poolFloor5h = makePool();
    const floor5hPick = await poolFloor5h.selectAccount({
      project,
      modelGroup: "gemini",
      excludeAccountIds: ["anilpixel"],
      dryRun: true,
    });
    assert.equal(floor5hPick.account.id, "ezios");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AccountPool.selectAccount serializes concurrent non-dryRun picks so Promise.all dispatches see updated picks and activeCount", async () => {
  const tmp = makeTempDir();
  try {
    const accountsFile = path.join(tmp, "accounts.json");
    fs.writeFileSync(
      accountsFile,
      JSON.stringify({
        version: 1,
        defaultAccount: "a1",
        strategy: "quota-balanced",
        accounts: [
          { id: "a1", email: "a1@example.com", homeDir: "/home/a1" },
          { id: "a2", email: "a2@example.com", homeDir: "/home/a2" },
        ],
      }),
      "utf8"
    );

    const activeCounts = new Map();
    let probeCalls = 0;
    const pool = new AccountPool({
      config: { paths: { accountsFile }, launcher: { agyBin: "agy" } },
      getActiveCountByAccountFn: (id) => activeCounts.get(id) || 0,
      execFileImpl: async () => {
        probeCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [
                      { id: "gemini-5h", window: "5h", remaining_fraction: 0.85 },
                      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.8 },
                    ],
                  },
                ],
              },
            },
          }),
        };
      },
    });

    const project = {
      key: "app",
      name: "App",
      remoteProjects: { a1: "u-a1", a2: "u-a2" },
    };

    const [pick1, pick2] = await Promise.all([
      pool.selectAccount({
        project,
        modelGroup: "gemini",
        onSelected: (res) => {
          activeCounts.set(res.account.id, (activeCounts.get(res.account.id) || 0) + 1);
        },
      }),
      pool.selectAccount({
        project,
        modelGroup: "gemini",
        onSelected: (res) => {
          activeCounts.set(res.account.id, (activeCounts.get(res.account.id) || 0) + 1);
        },
      }),
    ]);

    assert.equal(pick1.account.id, "a1");
    assert.equal(pick2.account.id, "a2");
    // Second call saw pick1's activeCount=1 via onSelected inside the serialized mutex
    const a1InPick2 = pick2.candidates.find((c) => c.id === "a1");
    assert.equal(a1InPick2.activeCount, 1);
    assert.ok(probeCalls >= 2);

    // A rejected selectAccount call must not wedge the internal queue
    await assert.rejects(
      () => pool.selectAccount({ project: { key: "missing", name: "Missing" }, modelGroup: "gemini" }),
      /No enabled account/
    );
    const pickAfterErr = await pool.selectAccount({ project, modelGroup: "gemini" });
    assert.ok(["a1", "a2"].includes(pickAfterErr.account.id));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("EdgeRunner._activeCountForAccount does not double-count watched sessions during follow-up or GitHub feedback", () => {
  const tmp = makeTempDir();
  try {
    const config = loadConfig(tmp, {
      EDGE_BASE_URL: "https://edge.test",
      RUNNER_SHARED_SECRET: "runsec",
      RUNNER_ID: "test-runner",
    });

    const watchedSessions = new Map([["ase-1", { accountId: "anilpixel", stopped: false }]]);
    const fakeWatcher = {
      active: watchedSessions,
      activeCount() {
        return watchedSessions.size;
      },
      activeCountByAccount(id) {
        let count = 0;
        for (const e of watchedSessions.values()) {
          if (e.accountId === id && !e.stopped) count += 1;
        }
        return count;
      },
      isWatching(sid) {
        const e = watchedSessions.get(sid);
        return Boolean(e && !e.stopped);
      },
    };

    const runner = new EdgeRunner({
      config,
      launcher: {},
      watcher: fakeWatcher,
      fetchImpl: async () => new Response("{}"),
      logger: { log() {}, warn() {}, error() {} },
    });

    // Session ase-1 is already watched -> activeCount is 1
    assert.equal(runner._activeCountForAccount("anilpixel"), 1);

    // Follow-up or github_feedback registers activeAccountByJob for ase-1 while watcher is still active -> MUST remain 1 (no double-count)
    runner.activeAccountByJob.set("job-fu-1", { accountId: "anilpixel", sessionId: "ase-1" });
    assert.equal(runner._activeCountForAccount("anilpixel"), 1);

    // Once watcher stops ase-1 during resume, activeAccountByJob keeps activeCount at 1
    watchedSessions.delete("ase-1");
    assert.equal(runner._activeCountForAccount("anilpixel"), 1);

    // A second distinct unwatched session ase-2 adds +1 -> activeCount is 2
    runner.activeAccountByJob.set("job-new-2", { accountId: "anilpixel", sessionId: "ase-2" });
    assert.equal(runner._activeCountForAccount("anilpixel"), 2);

    // When watcher starts ase-1 again before job-fu-1's finally runs -> still 2 (ase-1 watched + ase-2 in-flight), NOT 3
    watchedSessions.set("ase-1", { accountId: "anilpixel", stopped: false });
    assert.equal(runner._activeCountForAccount("anilpixel"), 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("getPoolSummary refreshes stale cached external quotas on heartbeat without spawning CLI", async () => {
  const tmp = makeTempDir();
  try {
    const accountsFile = path.join(tmp, "accounts.json");
    fs.writeFileSync(
      accountsFile,
      JSON.stringify({
        version: 1,
        defaultAccount: "lina",
        quotaCacheTtlMs: 60_000,
        quotasApiUrl: "http://127.0.0.1:8099/api/model-quotas",
        accounts: [
          { id: "lina", email: "linayanse@gmail.com", label: "Lina", enabled: true, projects: [] },
        ],
      }),
      "utf8"
    );
    let now = 1_000_000;
    let apiQuotaWeekly = 0;
    let cliCalled = 0;
    const pool = new AccountPool({
      config: { paths: { accountsFile }, launcher: { agyBin: "agy" } },
      nowFn: () => now,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          accounts: [
            {
              email: "linayanse@gmail.com",
              buckets: [
                { key: "gemini-5h", group: "gemini", remainingPct: 89.1, resetTime: "2026-12-19T19:00:00Z" },
                { key: "gemini-weekly", group: "gemini", remainingPct: apiQuotaWeekly, resetTime: "2026-12-20T10:00:00Z" },
              ],
            },
          ],
        }),
      }),
      execFileImpl: async () => {
        cliCalled += 1;
        throw new Error("CLI should not be spawned on heartbeat");
      },
    });

    const s1 = await pool.getPoolSummary({ probeQuotas: false });
    assert.equal(s1[0].pctWeekly, 0);
    assert.equal(s1[0].exhausted, true);
    assert.equal(s1[0].weeklyResetTime, "2026-12-20T10:00:00Z");
    assert.equal(cliCalled, 0);

    // Advance past TTL and simulate quota recovery in external Dash API
    now += 65_000;
    apiQuotaWeekly = 92.4;
    const s2 = await pool.getPoolSummary({ probeQuotas: false });
    assert.equal(s2[0].pct5h, 89.1);
    assert.equal(s2[0].pctWeekly, 92.4);
    assert.equal(s2[0].exhausted, false);
    assert.equal(s2[0].quotaSource, "external");
    assert.equal(s2[0].resetTime5h, "2026-12-19T19:00:00Z");
    assert.equal(s2[0].weeklyResetTime, "2026-12-20T10:00:00Z");
    assert.equal(cliCalled, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
