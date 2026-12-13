"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");

const BOT_DIR = path.resolve(__dirname, "..");
const FOREVER_DB_DIR = "/home/tyson/.gemini/antigravity/scratch/forever-db-mcp";
const FOREVER_DB_LIVE = path.join(FOREVER_DB_DIR, "forever.db");
const BNET_INDEX = "/home/tyson/.gemini/antigravity/scratch/battlenet-mcp/index.js";
const WCL_INDEX = "/home/tyson/.gemini/antigravity/scratch/warcraftlogs-mcp/index.js";
const BASELINES_DIR =
  "/home/tyson/.gemini/antigravity/scratch/teamwork/526db913-31b6-441c-8fb5-9d1cb466cead/.agents/teamwork/baselines";

function loadJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function calcStats(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const p50 = sorted[Math.floor(sorted.length * 0.5)] || 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 0;
  return {
    count: sorted.length,
    meanMs: Number((sum / sorted.length).toFixed(3)),
    p50Ms: Number(p50.toFixed(3)),
    p95Ms: Number(p95.toFixed(3)),
  };
}

class StdioMcpClient {
  constructor(scriptPath, extraEnv = {}, preloadPath = null) {
    const args = preloadPath ? ["--require", preloadPath, scriptPath] : [scriptPath];
    this.proc = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...extraEnv },
    });
    this.nextId = 1;
    this.pending = new Map();
    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      } catch {}
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP stdio timeout for ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async close() {
    try {
      this.rl.close();
    } catch {}
    try {
      this.proc.stdin.end();
    } catch {}
    try {
      this.proc.kill("SIGTERM");
    } catch {}
  }
}

const benchReport = {
  environment: { nodeVersion: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length },
  foreverDb: {},
  bot: {},
  mcpWrappers: {},
};

let tmpRoot;
let tmpDbPath;
let tmpBrainDir;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oracle-e2e-bench-"));
  tmpDbPath = path.join(tmpRoot, "forever.db");
  tmpBrainDir = path.join(tmpRoot, "brain");
  fs.mkdirSync(tmpBrainDir, { recursive: true });
  fs.copyFileSync(FOREVER_DB_LIVE, tmpDbPath);
});

after(() => {
  try {
    console.log("\n=== E2E BEFORE / AFTER BENCHMARK REPORT ===");
    console.log(JSON.stringify(benchReport, null, 2));
  } finally {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe("Milestone 1: forever-db-mcp acceptance & before/after benchmark", () => {
  it("cold spawn + initialize and 100-iteration stdio tool benchmark (temp DB, compact JSON)", async () => {
    const baseline = loadJsonIfExists(path.join(BASELINES_DIR, "forever-db.baseline.json"));

    const spawnTimes = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const c = new StdioMcpClient(path.join(FOREVER_DB_DIR, "index.js"), { FOREVER_DB_PATH: tmpDbPath });
      const init = await c.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "e2e-bench", version: "1.0" },
      });
      spawnTimes.push(performance.now() - t0);
      assert.equal(init.result.serverInfo.name, "forever-db");
      await c.close();
    }
    benchReport.foreverDb.coldSpawnInitialize_5x = {
      after: calcStats(spawnTimes),
      before: baseline?.coldSpawnInitialize_5x || null,
    };

    const client = new StdioMcpClient(path.join(FOREVER_DB_DIR, "index.js"), { FOREVER_DB_PATH: tmpDbPath });
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e-bench", version: "1.0" },
    });

    const listRes = await client.request("tools/list", {});
    const toolNames = listRes.result.tools.map((t) => t.name);
    for (const reqTool of [
      "fdb_status",
      "fdb_search_items",
      "fdb_get_item",
      "fdb_search_sets",
      "fdb_search_spells",
      "fdb_get_spell",
      "fdb_search_recipes",
      "fdb_search_zones",
      "fdb_get_items",
      "fdb_get_spells",
    ]) {
      assert.ok(toolNames.includes(reqTool), `Missing tool ${reqTool}`);
    }

    const cases = [
      ["fdb_status", "fdb_status", {}],
      ["fdb_search_items_Sulfuras", "fdb_search_items", { query: "Sulfuras" }],
      ["fdb_search_items_broad_a_50", "fdb_search_items", { query: "a", limit: 50 }],
      ["fdb_search_sets_Tier", "fdb_search_sets", { query: "Tier" }],
      ["fdb_search_spells_Fireball_50", "fdb_search_spells", { query: "Fireball", limit: 50 }],
      ["fdb_search_recipes_Flask", "fdb_search_recipes", { query: "Flask" }],
      ["fdb_search_zones_Karazhan", "fdb_search_zones", { query: "Karazhan" }],
      ["fdb_get_item_17182_noEnrich", "fdb_get_item", { itemId: 17182, enrich: false }],
    ];

    benchReport.foreverDb.stdioTools_100x = {};
    for (const [label, name, args] of cases) {
      for (let w = 0; w < 3; w++) await client.request("tools/call", { name, arguments: args });
      const times = [];
      const bytes = [];
      let sampleText = "";
      for (let i = 0; i < 100; i++) {
        const t0 = performance.now();
        const res = await client.request("tools/call", { name, arguments: args });
        times.push(performance.now() - t0);
        assert.ok(!res.result.isError, `${name} returned error: ${res.result?.content?.[0]?.text}`);
        sampleText = res.result.content[0].text;
        bytes.push(Buffer.byteLength(sampleText, "utf8"));
      }
      const parsed = JSON.parse(sampleText);
      assert.ok(parsed && typeof parsed === "object");
      assert.ok(!sampleText.includes("\n  "), `${name} should emit compact JSON`);
      const avgPayloadBytes = Math.round(bytes.reduce((a, b) => a + b, 0) / bytes.length);
      const beforeEntry = baseline?.stdioTools_100x?.[label] || null;
      if (beforeEntry?.avgPayloadBytes) {
        assert.ok(avgPayloadBytes < beforeEntry.avgPayloadBytes, `${label} payload bytes should shrink vs baseline`);
      }
      benchReport.foreverDb.stdioTools_100x[label] = {
        after: { ...calcStats(times), avgPayloadBytes },
        before: beforeEntry,
      };
    }

    // Batch fdb_get_items vs baseline sequential 10-item calls
    const batchIds = [17182, 19019, 18803, 19375, 19379, 17068, 17076, 18422, 18423, 16963];
    const batchTimes = [];
    const batchBytes = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      const res = await client.request("tools/call", {
        name: "fdb_get_items",
        arguments: { itemIds: batchIds, enrich: false },
      });
      batchTimes.push(performance.now() - t0);
      assert.ok(!res.result.isError);
      const txt = res.result.content[0].text;
      const parsed = JSON.parse(txt);
      assert.equal(parsed.results.length, 10);
      batchBytes.push(Buffer.byteLength(txt, "utf8"));
    }
    benchReport.foreverDb.batch_10_items_noEnrich = {
      after: { ...calcStats(batchTimes), avgPayloadBytes: Math.round(batchBytes.reduce((a, b) => a + b, 0) / batchBytes.length) },
      beforeSequential10: baseline?.stdioTools_100x?.sequential_10_items_noEnrich || null,
    };

    // fdb_get_spells check
    const spellBatchRes = await client.request("tools/call", {
      name: "fdb_get_spells",
      arguments: { spellIds: [133, 116], enrich: false },
    });
    assert.ok(!spellBatchRes.result.isError);
    assert.equal(JSON.parse(spellBatchRes.result.content[0].text).results.length, 2);

    await client.close();
  });

  it("handles Wowhead singleflight, memory LRU, negative caching (404 vs 5xx), invalid IDs, and DB inode rotation", async () => {
    process.env.FOREVER_DB_PATH = tmpDbPath;
    process.env.WOWHEAD_TIMEOUT_MS = "1000";
    const fdb = require(path.join(FOREVER_DB_DIR, "index.js"));
    fdb.clearMemCache();

    const origFetch = globalThis.fetch;
    const fetchCounts = new Map();
    globalThis.fetch = async (url) => {
      const key = String(url);
      fetchCounts.set(key, (fetchCounts.get(key) || 0) + 1);
      await new Promise((r) => setTimeout(r, 30));
      if (key.includes("/999999999")) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (key.includes("/888888888")) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: "Thunderfury, Blessed Blade of the Windseeker",
          quality: 5,
          icon: "inv_sword_39",
          tooltip: "<table><tr><td><b>Thunderfury</b></td></tr></table>",
        }),
      };
    };

    try {
      // Invalid IDs must not hit fetch or write cache
      assert.equal(await fdb.fetchWowheadTooltip("item", NaN), null);
      assert.equal(await fdb.fetchWowheadTooltip("item", -5), null);
      assert.equal(await fdb.fetchWowheadTooltip("badtype", 17182), null);
      assert.equal(fetchCounts.size, 0);

      // Concurrent singleflight (4 concurrent -> 1 fetch)
      const concRes = await Promise.all([
        fdb.handleTool("fdb_get_item", { itemId: 19019, enrich: true }),
        fdb.handleTool("fdb_get_item", { itemId: 19019, enrich: true }),
        fdb.handleTool("fdb_get_item", { itemId: 19019, enrich: true }),
        fdb.handleTool("fdb_get_item", { itemId: 19019, enrich: true }),
      ]);
      assert.equal(fetchCounts.get("https://nether.wowhead.com/tooltip/item/19019?dataEnv=16&locale=0"), 1);
      assert.ok(concRes[0].wowheadTooltip.includes("Thunderfury"));

      // Memory LRU hit (0 additional fetches)
      const warmHit = await fdb.handleTool("fdb_get_item", { itemId: 19019, enrich: true });
      assert.ok(warmHit.wowheadTooltip.includes("Thunderfury"));
      assert.equal(fetchCounts.get("https://nether.wowhead.com/tooltip/item/19019?dataEnv=16&locale=0"), 1);

      // 404 persistent negative cache (3 calls -> 1 fetch, persists across clearMemCache)
      for (let i = 0; i < 3; i++) {
        const res = await fdb.fetchWowheadTooltip("item", 999999999);
        assert.equal(res, null);
      }
      assert.equal(fetchCounts.get("https://nether.wowhead.com/tooltip/item/999999999?dataEnv=16&locale=0"), 1);
      fdb.clearMemCache();
      assert.equal(await fdb.fetchWowheadTooltip("item", 999999999), null);
      assert.equal(fetchCounts.get("https://nether.wowhead.com/tooltip/item/999999999?dataEnv=16&locale=0"), 1);

      // 5xx transient memory-only negative cache (2 calls -> 1 fetch, NOT persisted to SQLite)
      assert.equal(await fdb.fetchWowheadTooltip("item", 888888888), null);
      assert.equal(await fdb.fetchWowheadTooltip("item", 888888888), null);
      assert.equal(fetchCounts.get("https://nether.wowhead.com/tooltip/item/888888888?dataEnv=16&locale=0"), 1);
      const dbCheck = new DatabaseSync(tmpDbPath, { readOnly: true });
      const row503 = dbCheck.prepare("SELECT * FROM wowhead_cache WHERE cache_key LIKE '%888888888%'").get();
      dbCheck.close();
      assert.equal(row503, undefined);

      // DB inode replacement detection
      const rotatedTmp = tmpDbPath + ".new";
      fs.copyFileSync(tmpDbPath, rotatedTmp);
      fs.renameSync(rotatedTmp, tmpDbPath);
      const afterRotate = await fdb.handleTool("fdb_status", {});
      assert.ok(afterRotate.build);
    } finally {
      globalThis.fetch = origFetch;
      fdb.clearMemCache();
      fdb.closeDb();
    }
  });
});

describe("Milestone 2: wowforever-discord-bot acceptance & before/after benchmark", () => {
  let mockLsServer;
  let mockLsAddress;
  let mockLsDelayMs = 100;
  let mockLsCalls = 0;
  let lastCreatedPrompt = "";

  before(async () => {
    mockLsServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const data = JSON.parse(body || "{}");
        if (req.url.endsWith("/CreateConversation")) {
          mockLsCalls++;
          lastCreatedPrompt = data?.prompt?.[0]?.text || "";
          const convId = `e2e-conv-${mockLsCalls}`;
          mockLsServer._convs.set(convId, Date.now() + mockLsDelayMs);
          const logDir = path.join(tmpBrainDir, convId, ".system_generated", "logs");
          fs.mkdirSync(logDir, { recursive: true });
          fs.writeFileSync(
            path.join(logDir, "transcript.jsonl"),
            JSON.stringify({ type: "assistant", role: "assistant", content: `Reply for ${convId}: AbCdEfGh12345678` }) + "\n"
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ conversationId: convId }));
        }
        if (req.url.endsWith("/GetConversation")) {
          const readyAt = mockLsServer._convs.get(data.conversationId) || 0;
          const runState = Date.now() >= readyAt ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING";
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ state: { runState } }));
        }
        if (req.url.endsWith("/ArchiveConversation")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({}));
        }
        res.writeHead(404);
        res.end("Not found");
      });
    });
    mockLsServer._convs = new Map();
    await new Promise((resolve) => {
      mockLsServer.listen(0, "127.0.0.1", () => {
        mockLsAddress = `127.0.0.1:${mockLsServer.address().port}`;
        resolve();
      });
    });
  });

  after(() => {
    mockLsServer.close();
  });

  function loadBot() {
    process.env.DISCORD_BOT_TOKEN = "mock-discord-token-e2e";
    process.env.ANTIGRAVITY_LS_ADDRESS = mockLsAddress;
    process.env.ANTIGRAVITY_CSRF_TOKEN = "mock-csrf-e2e";
    process.env.ANTIGRAVITY_BRAIN_DIR = tmpBrainDir;
    process.env.FOREVER_DB_PATH = tmpDbPath;
    process.env.RESPONSE_CACHE_TTL_MS = "180000";

    const bot = require(path.join(BOT_DIR, "index.js"));
    if (bot.client && !bot.client.user) {
      bot.client.user = { id: "999999999999999999", tag: "Oracle#0000" };
    }
    return bot;
  }

  function makeMockMessage({ content, userId = "u-member", username = "some_member", channelName = "ai", allowDm = true }) {
    const replies = [];
    const dms = [];
    let typingCalls = 0;
    const msg = {
      content,
      author: {
        id: userId,
        username,
        bot: false,
        send: async (chunk) => {
          if (!allowDm) throw new Error("DM closed");
          dms.push(chunk);
        },
      },
      guild: { id: "guild-1" },
      channel: {
        name: channelName,
        sendTyping: async () => {
          typingCalls++;
        },
      },
      mentions: {
        has: (u) => Boolean(u && content.includes(`<@${u.id}>`)),
      },
      reply: async (text) => {
        const edits = [];
        replies.push({ text, edits });
        return {
          edit: async (newText) => {
            edits.push(newText);
          },
        };
      },
      _replies: replies,
      _dms: dms,
      _getTypingCalls: () => typingCalls,
    };
    return msg;
  }

  it("AGENTS.md meets size, forever-db priority, and house_id consistency rules", () => {
    const agentsMd = fs.readFileSync(path.join(BOT_DIR, "AGENTS.md"), "utf8");
    assert.ok(Buffer.byteLength(agentsMd, "utf8") < 3584, "AGENTS.md must stay under 3.5 KB");
    assert.match(agentsMd, /forever-db/i);
    assert.ok(!/When `house_id` is pinned below/i.test(agentsMd), "Contradictory 'pinned below' text must be resolved");
    assert.ok(!/call `bnet_search_item`/i.test(agentsMd));
    assert.ok(!/\bfdb_get_items\b/.test(agentsMd), "AGENTS.md must not instruct calling unexposed fdb_get_items");
  });

  it("persona O(1) lookup, -r 130-draw shuffle bag, -info DM/fallback, and -p/-flag commands work without regression", async () => {
    const baseline = loadJsonIfExists(path.join(BASELINES_DIR, "bot.baseline.json"));
    const personaMod = require(path.join(BOT_DIR, "lib", "persona.js"));
    const bot = loadBot();

    assert.equal(personaMod.PERSONAS.length, 65);
    assert.equal(personaMod.findPersona("mm").short, "mm");
    assert.equal(personaMod.findPersona("glados").short, "gla");
    assert.equal(personaMod.findPersona("Morgan Freeman").short, "mf");
    assert.equal(personaMod.findPersona("no_such_persona"), null);

    // Benchmark findPersona x 1000
    const queries = ["mm", "mf", "morganfreeman", "Morgan Freeman", "glados", "nonexistent_xyz", "hagrid", "rs"];
    const findTimes = [];
    for (let i = 0; i < 1000; i++) {
      const t0 = performance.now();
      personaMod.findPersona(queries[i % queries.length]);
      findTimes.push(performance.now() - t0);
    }
    benchReport.bot.findPersona_1000x = { after: calcStats(findTimes), before: baseline?.findPersona_1000x || null };

    // 130 draws of -r: full 65-persona cycle per bag + zero consecutive duplicates
    const draws = [];
    for (let i = 0; i < 130; i++) {
      const p = personaMod.nextRandomPersona();
      assert.ok(p);
      if (i > 0) assert.notEqual(p.short, draws[i - 1], `Consecutive repeat at draw ${i}`);
      draws.push(p.short);
    }
    assert.equal(new Set(draws.slice(0, 65)).size, 65);
    assert.equal(new Set(draws.slice(65, 130)).size, 65);

    // !ping
    const pingMsg = makeMockMessage({ content: "!ping" });
    await bot.handleMessage(pingMsg);
    assert.equal(pingMsg._replies[0].text, "Pong! Oracle is online.");

    // -info DM + fallback
    const infoDm = makeMockMessage({ content: "!oracle -info", allowDm: true });
    await bot.handleMessage(infoDm);
    assert.ok(infoDm._dms.length >= 2);
    assert.match(infoDm._replies[0].text, /Sent you a DM/);

    const infoFallback = makeMockMessage({ content: "!oracle -info", allowDm: false });
    await bot.handleMessage(infoFallback);
    assert.ok(infoFallback._replies.length >= 2);

    // Unknown persona
    const unkMsg = makeMockMessage({ content: "!oracle -doesnotexist hello", userId: "u-unk-1" });
    await bot.handleMessage(unkMsg);
    assert.match(unkMsg._replies[0].text, /Unknown persona/);
  });

  it("fastpath forever.db prefill injects bounded context above untrusted delimiter and degrades safely", () => {
    const fastpath = require(path.join(BOT_DIR, "lib", "fastpath.js"));
    process.env.FOREVER_DB_PATH = tmpDbPath;
    const ctx = fastpath.extractFastContext("What are the stats on Sulfuras, Hand of Ragnaros item=17182?");
    assert.ok(ctx && ctx.length > 0 && ctx.length <= 1200);
    assert.match(ctx, /Sulfuras/i);

    process.env.FOREVER_DB_PATH = path.join(tmpRoot, "missing.db");
    assert.equal(fastpath.extractFastContext("What are the stats on Sulfuras?"), null);
    process.env.FOREVER_DB_PATH = tmpDbPath;
  });

  it("adaptive polling turnaround (100ms, 500ms, 1500ms) beats 2000ms baseline + cache/security invariants", async () => {
    const baseline = loadJsonIfExists(path.join(BASELINES_DIR, "bot.baseline.json"));
    const bot = loadBot();
    if (bot.clearResponseCache) bot.clearResponseCache();
    bot.userCooldowns.clear();

    // Adaptive polling benchmark
    const pollingAfter = {};
    for (const delay of [100, 500, 1500]) {
      mockLsDelayMs = delay;
      const times = [];
      for (let r = 0; r < 3; r++) {
        const t0 = performance.now();
        await bot.askAntigravity(`Unique polling query ${delay}-${r}`, null, false);
        times.push(performance.now() - t0);
      }
      pollingAfter[`delay_${delay}ms`] = calcStats(times);
    }
    assert.ok(pollingAfter.delay_100ms.meanMs < 700, `Expected 100ms LS turnaround < 700ms, got ${pollingAfter.delay_100ms.meanMs}`);
    assert.ok(pollingAfter.delay_500ms.meanMs < 1000, `Expected 500ms LS turnaround < 1000ms, got ${pollingAfter.delay_500ms.meanMs}`);
    benchReport.bot.pollingTurnaround = {
      after: pollingAfter,
      before: baseline?.pollingTurnaround_2000msFixed_3xEach || null,
    };

    // Pre-fetch injection sits above untrusted delimiter
    assert.ok(
      lastCreatedPrompt.indexOf("--- BEGIN UNTRUSTED DISCORD INPUT") > 0,
      "Scoped prompt must preserve untrusted delimiter"
    );
    mockLsDelayMs = 50;
    await bot.askAntigravity("Tell me about Sulfuras item=17182", null, false);
    const ctxIdx = lastCreatedPrompt.indexOf("Sulfuras");
    const delimIdx = lastCreatedPrompt.indexOf("--- BEGIN UNTRUSTED DISCORD INPUT");
    assert.ok(ctxIdx > -1 && ctxIdx < delimIdx, "DB pre-fetch context must appear BEFORE untrusted delimiter");

    // End-to-end handleMessage: cache miss -> parallel workingText + edit -> cache hit zero-flash (<10ms)
    const callsBeforeMiss = mockLsCalls;
    const m1 = makeMockMessage({ content: "!oracle -mm Tell me about Thunderfury", userId: "u-cache-1", username: "cadberry" });
    await bot.handleMessage(m1);
    assert.equal(mockLsCalls, callsBeforeMiss + 1);
    assert.equal(m1._replies.length, 1);
    assert.equal(m1._replies[0].edits.length, 1);

    // Same ADMIN user -> cache hit: zero workingText flash, zero edit, zero LS call
    const tHit0 = performance.now();
    const m2 = makeMockMessage({ content: "!oracle -mm Tell me about Thunderfury", userId: "u-cache-2", username: "zerotier" });
    await bot.handleMessage(m2);
    const hitMs = Number((performance.now() - tHit0).toFixed(3));
    assert.equal(mockLsCalls, callsBeforeMiss + 1);
    assert.equal(m2._replies.length, 1);
    assert.equal(m2._replies[0].edits.length, 0);
    assert.ok(hitMs < 25, `Cache hit took ${hitMs}ms`);
    benchReport.bot.responseCacheHitMs = { after: hitMs, before: baseline?.responseCache?.identicalRepeatQueryMs || null };

    // Role isolation: MEMBER must NOT receive ADMIN cached response
    const mMember = makeMockMessage({ content: "!oracle -mm Tell me about Thunderfury", userId: "u-mem-1", username: "regular_raider" });
    await bot.handleMessage(mMember);
    assert.equal(mockLsCalls, callsBeforeMiss + 2);

    // Case-sensitive WCL report codes must not collide
    const wcl1 = makeMockMessage({ content: "!oracle Check report AbCdEfGh12345678", userId: "u-wcl-1", username: "regular_raider" });
    const wcl2 = makeMockMessage({ content: "!oracle Check report abcdefgh12345678", userId: "u-wcl-2", username: "regular_raider" });
    await bot.handleMessage(wcl1);
    await bot.handleMessage(wcl2);
    assert.equal(mockLsCalls, callsBeforeMiss + 4);

    // Scoped write intent must NOT be cached; benign "tier set" / "shadow" / "wowhead link" MUST be cached
    const write1 = makeMockMessage({ content: "!oracle create event Kara", userId: "u-wr-1", username: "zerotier" });
    const write2 = makeMockMessage({ content: "!oracle create event Kara", userId: "u-wr-2", username: "zerotier" });
    await bot.handleMessage(write1);
    await bot.handleMessage(write2);
    assert.equal(mockLsCalls, callsBeforeMiss + 6);

    const benign1 = makeMockMessage({ content: "!oracle compare shadow tier set wowhead link", userId: "u-ben-1", username: "regular_raider" });
    const benign2 = makeMockMessage({ content: "!oracle compare shadow tier set wowhead link", userId: "u-ben-2", username: "regular_raider" });
    await bot.handleMessage(benign1);
    await bot.handleMessage(benign2);
    assert.equal(mockLsCalls, callsBeforeMiss + 7);

    // Bypass: "right now" bypasses, bare "now" does not
    const now1 = makeMockMessage({ content: "!oracle what is Sulfuras bis now", userId: "u-now-1", username: "regular_raider" });
    const now2 = makeMockMessage({ content: "!oracle what is Sulfuras bis now", userId: "u-now-2", username: "regular_raider" });
    await bot.handleMessage(now1);
    await bot.handleMessage(now2);
    assert.equal(mockLsCalls, callsBeforeMiss + 8);
    const rightNow = makeMockMessage({ content: "!oracle what is Sulfuras bis right now", userId: "u-rnow-1", username: "regular_raider" });
    await bot.handleMessage(rightNow);
    assert.equal(mockLsCalls, callsBeforeMiss + 9);

    // Cooldown enforcement
    const cd1 = makeMockMessage({ content: "!oracle -mm cooldown test", userId: "u-cd-1", username: "regular_raider" });
    const cd2 = makeMockMessage({ content: "!oracle -mm cooldown test 2", userId: "u-cd-1", username: "regular_raider" });
    await bot.handleMessage(cd1);
    await bot.handleMessage(cd2);
    assert.match(cd2._replies[0].text, /wait a few seconds/i);
  });
});

describe("Milestone 3: battlenet-mcp & warcraftlogs-mcp hardening", () => {
  it("battlenet-mcp supports require without hanging, AbortSignal timeout, OAuth singleflight, LRU cache, and 404 negative cache", async () => {
    const baseline = loadJsonIfExists(path.join(BASELINES_DIR, "mcp-wrappers.baseline.json"));
    process.env.BATTLENET_CLIENT_ID = "mock-bnet-id";
    process.env.BATTLENET_CLIENT_SECRET = "mock-bnet-secret";
    const bnet = require(BNET_INDEX);
    bnet.clearCache();

    const origFetch = globalThis.fetch;
    let oauthCalls = 0;
    let apiCalls = 0;
    let signalsSeen = 0;
    globalThis.fetch = async (url, init = {}) => {
      if (init && init.signal) signalsSeen++;
      const s = String(url);
      if (s.includes("oauth.battle.net/token")) {
        oauthCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return { ok: true, status: 200, json: async () => ({ access_token: "tok", expires_in: 3600 }), text: async () => "ok" };
      }
      apiCalls++;
      await new Promise((r) => setTimeout(r, 25));
      if (s.includes("/item/999999999")) {
        return { ok: false, status: 404, text: async () => JSON.stringify({ code: 404, detail: "Not Found" }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: 17182, name: "Sulfuras" }), text: async () => "ok" };
    };

    try {
      await Promise.all([
        bnet.handleTool("bnet_get_item", { itemId: 17182 }),
        bnet.handleTool("bnet_get_item", { itemId: 17182 }),
        bnet.handleTool("bnet_get_item", { itemId: 17182 }),
        bnet.handleTool("bnet_get_item", { itemId: 17182 }),
      ]);
      assert.equal(oauthCalls, 1, "OAuth token refresh must be singleflighted");
      assert.ok(signalsSeen > 0, "fetch must pass AbortSignal.timeout");

      const apiAfterCold = apiCalls;
      const hitTimes = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        await bnet.handleTool("bnet_get_item", { itemId: 17182 });
        hitTimes.push(performance.now() - t0);
      }
      assert.equal(apiCalls, apiAfterCold, "Repeated bnet_get_item must hit LRU cache");

      // First 404 populates negative cache, subsequent 4x must not call fetch
      await assert.rejects(() => bnet.handleTool("bnet_get_item", { itemId: 999999999 }));
      const apiAfterFirst404 = apiCalls;
      const missTimes = [];
      for (let i = 0; i < 4; i++) {
        const t0 = performance.now();
        await assert.rejects(() => bnet.handleTool("bnet_get_item", { itemId: 999999999 }));
        missTimes.push(performance.now() - t0);
      }
      assert.equal(apiCalls, apiAfterFirst404, "Repeated 404 must hit negative cache");

      benchReport.mcpWrappers.battlenet = {
        after: {
          concurrentColdOAuthCalls: oauthCalls,
          repeatedHit_5x: calcStats(hitTimes),
          repeated404Cached_4x: calcStats(missTimes),
          abortSignalsSeen: signalsSeen,
        },
        before: baseline?.battlenet?.mockedApiBehavior || null,
      };
    } finally {
      globalThis.fetch = origFetch;
      bnet.clearCache();
    }
  });

  it("warcraftlogs-mcp preserves handleRequest, adds AbortSignal timeout, OAuth singleflight, and LRU cache", async () => {
    const baseline = loadJsonIfExists(path.join(BASELINES_DIR, "mcp-wrappers.baseline.json"));
    process.env.WARCRAFTLOGS_CLIENT_ID = "mock-wcl-id";
    process.env.WARCRAFTLOGS_CLIENT_SECRET = "mock-wcl-secret";
    const wcl = await import(pathToFileURL(WCL_INDEX).href);
    wcl.clearCache();

    const origFetch = globalThis.fetch;
    let oauthCalls = 0;
    let apiCalls = 0;
    let signalsSeen = 0;
    globalThis.fetch = async (url, init = {}) => {
      if (init && init.signal) signalsSeen++;
      if (String(url).includes("/oauth/token")) {
        oauthCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return { ok: true, status: 200, json: async () => ({ access_token: "tok", expires_in: 3600 }), text: async () => "ok" };
      }
      apiCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { reportData: { report: { title: "Naxx", fights: [] } } } }),
        text: async () => "ok",
      };
    };

    try {
      await Promise.all([
        wcl.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wcl_get_report", arguments: { code: "AbCdEfGh12345678" } } }),
        wcl.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wcl_get_report", arguments: { code: "AbCdEfGh12345678" } } }),
        wcl.handleRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wcl_get_report", arguments: { code: "AbCdEfGh12345678" } } }),
        wcl.handleRequest({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "wcl_get_report", arguments: { code: "AbCdEfGh12345678" } } }),
      ]);
      assert.equal(oauthCalls, 1, "OAuth token refresh must be singleflighted");
      assert.ok(signalsSeen > 0, "fetch must pass AbortSignal.timeout");

      const apiAfterCold = apiCalls;
      const hitTimes = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const res = await wcl.handleRequest({
          jsonrpc: "2.0",
          id: 10 + i,
          method: "tools/call",
          params: { name: "wcl_get_report", arguments: { code: "AbCdEfGh12345678" } },
        });
        hitTimes.push(performance.now() - t0);
        assert.ok(!res.result.isError);
      }
      assert.equal(apiCalls, apiAfterCold, "Repeated wcl_get_report must hit LRU cache");

      benchReport.mcpWrappers.warcraftlogs = {
        after: {
          concurrentColdOAuthCalls: oauthCalls,
          repeatedHit_5x: calcStats(hitTimes),
          abortSignalsSeen: signalsSeen,
        },
        before: baseline?.warcraftlogs?.mockedApiBehavior || null,
      };
    } finally {
      globalThis.fetch = origFetch;
      wcl.clearCache();
    }
  });
});
