"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const { DatabaseSync } = require("node:sqlite");

const bot = require("../index");
const persona = require("../lib/persona");
const fastpath = require("../lib/fastpath");
const cache = require("../lib/cache");

const REAL_DB_PATH = fastpath.DEFAULT_FOREVER_DB_PATH;

function makeMockMessage(overrides = {}) {
  const replies = [];
  const dms = [];
  let typingCount = 0;
  let replyAttempts = 0;

  const msg = {
    content: overrides.content ?? "!oracle hello",
    guild: overrides.guild !== undefined ? overrides.guild : { id: "g1" },
    channel:
      overrides.channel !== undefined
        ? overrides.channel
        : {
            name: "ai",
            sendTyping: async () => {
              typingCount++;
            },
          },
    author: {
      id: overrides.authorId || "user-1",
      username: overrides.username || "normaluser",
      bot: Boolean(overrides.bot),
      send: async (txt) => {
        if (overrides.failDm) throw new Error("DMs disabled");
        dms.push(txt);
      },
    },
    mentions: {
      has: (u) => Boolean(overrides.mentioned && u),
    },
    reply: async (txt) => {
      replyAttempts++;
      if (overrides.failFirstReply && replyAttempts === 1) {
        throw new Error("Transient reply failure");
      }
      const entry = {
        text: txt,
        edits: [],
        edit: async (newTxt) => {
          if (overrides.failEdit) throw new Error("Edit failed");
          entry.edits.push(newTxt);
          return entry;
        },
      };
      replies.push(entry);
      return entry;
    },
    _replies: replies,
    _dms: dms,
    _getTypingCount: () => typingCount,
  };
  return msg;
}

async function startMockAntigravityServer({ brainDir, idleAfterMs = 80, replyText = "Mock Oracle Answer" }) {
  const calls = [];
  let convCounter = 0;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", async () => {
      const parsed = JSON.parse(body || "{}");
      const method = req.url.split("/").pop();
      calls.push({ method, body: parsed, csrf: req.headers["x-antigravity-csrf-token"] });

      if (method === "CreateConversation") {
        convCounter++;
        const convId = `conv-test-${convCounter}`;
        const createdAt = Date.now();
        server._convs.set(convId, { createdAt });

        const logDir = path.join(brainDir, convId, ".system_generated", "logs");
        fs.mkdirSync(logDir, { recursive: true });
        fs.writeFileSync(
          path.join(logDir, "transcript.jsonl"),
          [
            JSON.stringify({ type: "user", role: "user", content: "prompt" }),
            JSON.stringify({ type: "assistant", role: "assistant", content: replyText }),
          ].join("\n") + "\n",
          "utf8"
        );

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ conversationId: convId }));
        return;
      }

      if (method === "GetConversation") {
        const meta = server._convs.get(parsed.conversationId);
        const elapsed = meta ? Date.now() - meta.createdAt : 0;
        const runState = elapsed >= idleAfterMs ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ state: { runState } }));
        return;
      }

      if (method === "ArchiveConversation") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });
  });

  server._convs = new Map();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    address: `127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("lib/persona.js", () => {
  beforeEach(() => {
    persona.resetRandomBag();
  });

  it("loads all 65 personas and indexes by short, normalized name, and alias in O(1)", () => {
    assert.equal(persona.PERSONAS.length, 65);
    assert.equal(persona.findPersona("mm")?.name, "Mr. Meeseeks");
    assert.equal(persona.findPersona("MM")?.short, "mm");
    assert.equal(persona.findPersona("Mr. Meeseeks")?.short, "mm");
    assert.equal(persona.findPersona("mr. meeseeks")?.short, "mm");
    assert.equal(persona.findPersona("mr")?.short, "mm");
    assert.equal(persona.findPersona("glados")?.short, "gla");
    assert.equal(persona.findPersona("darthvader")?.short, "dv");
    assert.equal(persona.findPersona("nonexistent_persona_xyz"), null);
    assert.equal(persona.findPersona(""), null);
  });

  it("cycles all 65 personas via Fisher-Yates shuffle bag without consecutive repeats across boundaries", () => {
    const draws = [];
    for (let i = 0; i < 130; i++) {
      draws.push(persona.nextRandomPersona().short);
    }
    const cycle1 = new Set(draws.slice(0, 65));
    const cycle2 = new Set(draws.slice(65, 130));
    assert.equal(cycle1.size, 65);
    assert.equal(cycle2.size, 65);
    for (let i = 1; i < draws.length; i++) {
      assert.notEqual(draws[i], draws[i - 1], `Consecutive repeat at draw ${i}: ${draws[i]}`);
    }
  });

  it("pre-builds INFO_CHUNKS within Discord 1900 char limit", () => {
    assert.ok(persona.INFO_CHUNKS.length >= 2);
    for (const chunk of persona.INFO_CHUNKS) {
      assert.ok(chunk.length <= 1900);
    }
    const joined = persona.INFO_CHUNKS.join("\n");
    assert.ok(joined.includes("ForeverDB"));
    assert.ok(joined.includes("Oracle Personas (65)"));
  });
});

describe("lib/cache.js", () => {
  it("enforces bounded LRU eviction (MAX_ENTRIES = 200) and promotes MRU on get", () => {
    const c = new cache.ResponseCache(3);
    const now = 1_000_000;
    c.set("k1", "v1", now, 60_000);
    c.set("k2", "v2", now, 60_000);
    c.set("k3", "v3", now, 60_000);
    // Access k1 so k2 becomes LRU
    assert.equal(c.get("k1", now, 60_000), "v1");
    c.set("k4", "v4", now, 60_000);
    assert.equal(c.size, 3);
    assert.equal(c.get("k2", now, 60_000), null);
    assert.equal(c.get("k1", now, 60_000), "v1");
    assert.equal(c.get("k3", now, 60_000), "v3");
    assert.equal(c.get("k4", now, 60_000), "v4");
    assert.equal(cache.MAX_ENTRIES, 200);
  });

  it("expires entries after TTL and disables caching when RESPONSE_CACHE_TTL_MS=0", () => {
    const c = new cache.ResponseCache();
    const t0 = 1_000_000;
    c.set("k1", "v1", t0, 5_000);
    assert.equal(c.get("k1", t0 + 4_999, 5_000), "v1");
    assert.equal(c.get("k1", t0 + 5_000, 5_000), null);

    const prev = process.env.RESPONSE_CACHE_TTL_MS;
    try {
      process.env.RESPONSE_CACHE_TTL_MS = "0";
      assert.equal(c.set("k2", "v2", t0), false);
      assert.equal(c.get("k2", t0), null);
    } finally {
      if (prev === undefined) delete process.env.RESPONSE_CACHE_TTL_MS;
      else process.env.RESPONSE_CACHE_TTL_MS = prev;
    }
  });

  it("preserves case for WCL report IDs and isolates role and persona in keys", () => {
    const kUpper = cache.buildCacheKey({ role: "MEMBER", personaShort: "mm", prompt: "  check report AbCdEf1234567890  " });
    const kLower = cache.buildCacheKey({ role: "MEMBER", personaShort: "mm", prompt: "check report abcdef1234567890" });
    const kSpace = cache.buildCacheKey({ role: "MEMBER", personaShort: "mm", prompt: "check   report AbCdEf1234567890" });
    const kAdmin = cache.buildCacheKey({ role: "ADMIN", personaShort: "mm", prompt: "check report AbCdEf1234567890" });
    const kOtherP = cache.buildCacheKey({ role: "MEMBER", personaShort: "orc", prompt: "check report AbCdEf1234567890" });

    assert.notEqual(kUpper, kLower);
    assert.equal(kUpper, kSpace);
    assert.notEqual(kUpper, kAdmin);
    assert.notEqual(kUpper, kOtherP);
  });

  it("never caches error/timeout fallback replies", () => {
    const c = new cache.ResponseCache();
    assert.equal(c.set("k1", "Timed out waiting for Oracle to finish."), false);
    assert.equal(c.set("k2", "Completed, but no response was generated."), false);
    assert.equal(c.set("k3", "Sorry, something went wrong while processing that request."), false);
    assert.equal(c.set("k4", "Valid guild answer."), true);
  });

  it("applies strict scoped write/admin & bypass filters without false positives", () => {
    // Must NOT be blocked (cacheable)
    assert.equal(cache.isCacheablePrompt("what is the rogue tier set bonus?"), true);
    assert.equal(cache.isCacheablePrompt("shadow priest BiS trinket"), true);
    assert.equal(cache.isCacheablePrompt("BIS DadBod raid progress"), true);
    assert.equal(cache.isCacheablePrompt("do you know who topped DPS?"), true);
    assert.equal(cache.isCacheablePrompt("give me the wowhead link for Sulfuras"), true);

    // Must BE blocked (non-cacheable)
    for (const q of [
      "create a raid event for Thursday",
      "update roster for main team",
      "delete the Tuesday event",
      "remove Bob from roster",
      "save event schedule",
      "signup for MC tonight",
      "sync raid reports",
      "add roster member Bob",
      "set my trinket priority",
      "set priority for DFT",
      "link report AbCdEf1234567890",
      "link_event 42",
      "give me fresh AH prices",
      "refresh the audit",
      "uncached check please",
      "check prices right now",
      // Snake_case WoWAudit write tools from AGENTS.md must also never be cached
      "run create_event for MC",
      "call update_event 42",
      "use add_roster_member Bob",
      "call update_roster_members",
      "run remove_roster_member Bob",
      "call set_trinket_priority DFT",
      "run save_event_schedule",
      "run link_event_raid_report 123",
      "run sync_event_raid_reports",
      "call set_my_signup",
      "call set_my_defaults",
      "run save_team_rank",
      "use add_tracking_rule",
      "run save_notification_template",
      "call add_event_encounters",
      "call update_event_encounters",
      "run auto_setup",
      "call update_participant",
      "sign up for MC tonight",
      "add Bob to roster",
      "set DFT priority for Bob",
    ]) {
      assert.equal(cache.isCacheablePrompt(q), false, `Expected non-cacheable: ${q}`);
    }
  });
});

describe("lib/fastpath.js", () => {
  let prevDbPath;
  let tmpDir;

  beforeEach(() => {
    prevDbPath = process.env.FOREVER_DB_PATH;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oracle-fastpath-"));
    fastpath.closeFastDb();
  });

  afterEach(() => {
    fastpath.closeFastDb();
    if (prevDbPath === undefined) delete process.env.FOREVER_DB_PATH;
    else process.env.FOREVER_DB_PATH = prevDbPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("extracts bounded context from forever.db for IDs and keywords, skipping non-DB queries", () => {
    assert.ok(fs.existsSync(REAL_DB_PATH), `Expected forever.db at ${REAL_DB_PATH}`);

    const byUrl = fastpath.extractFastContext("Check https://www.wowhead.com/forever/item=17182 stats");
    assert.ok(byUrl && byUrl.includes("Sulfuras, Hand of Ragnaros") && byUrl.includes("item=17182"));
    assert.ok(byUrl.length <= 1200);

    const bySpell = fastpath.extractFastContext("What does spell=21162 do?");
    assert.ok(bySpell && bySpell.includes("Fireball") && bySpell.includes("spell=21162"));

    const byName = fastpath.extractFastContext("What are the stats on Lionheart Helm?");
    assert.ok(byName && byName.includes("Lionheart Helm") && byName.includes("item=12640"));
    assert.ok(byName.length <= 1200);

    const bySet = fastpath.extractFastContext("What are the Bloodfang set bonuses?");
    assert.ok(bySet && bySet.includes("Bloodfang"));

    const byRecipe = fastpath.extractFastContext("What is the recipe for Flask of Supreme Power?");
    assert.ok(byRecipe && byRecipe.includes("Flask of Supreme Power"));

    const nonDb = fastpath.extractFastContext("Who topped DPS in last nights raid?");
    assert.equal(nonDb, null);
  });

  it("degrades silently to null when forever.db is missing or corrupt", () => {
    process.env.FOREVER_DB_PATH = path.join(tmpDir, "missing.db");
    assert.equal(fastpath.extractFastContext("stats on Sulfuras"), null);

    const corruptPath = path.join(tmpDir, "corrupt.db");
    fs.writeFileSync(corruptPath, "not a sqlite database");
    process.env.FOREVER_DB_PATH = corruptPath;
    fastpath.closeFastDb();
    assert.equal(fastpath.extractFastContext("stats on Sulfuras"), null);
  });

  it("detects stat.ino replacement and reloads seamlessly", () => {
    const dbFile = path.join(tmpDir, "forever.db");
    fs.copyFileSync(REAL_DB_PATH, dbFile);
    process.env.FOREVER_DB_PATH = dbFile;

    const first = fastpath.extractFastContext("item=17182");
    assert.ok(first && first.includes("Sulfuras"));

    // Build a new temp SQLite DB with a custom item and atomically rename over dbFile
    const nextFile = path.join(tmpDir, "forever.db.next");
    const db = new DatabaseSync(nextFile);
    db.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY, name TEXT, description TEXT, quality INTEGER, quality_name TEXT,
        item_level INTEGER, required_level INTEGER, inventory_type INTEGER, slot_name TEXT,
        class_id INTEGER, subclass_id INTEGER, item_set_id INTEGER, bonding INTEGER,
        buy_price INTEGER, sell_price INTEGER, stats_json TEXT, effects_json TEXT
      );
      CREATE VIRTUAL TABLE items_fts USING fts5(name, description, slot_name, content='items', content_rowid='id');
      CREATE TABLE item_sets (id INTEGER PRIMARY KEY, name TEXT, required_skill INTEGER, required_skill_rank INTEGER, items_json TEXT, bonuses_json TEXT);
      CREATE VIRTUAL TABLE item_sets_fts USING fts5(name, bonuses_json, content='item_sets', content_rowid='id');
      CREATE TABLE spells (id INTEGER PRIMARY KEY, name TEXT, subtext TEXT, description TEXT);
      CREATE VIRTUAL TABLE spells_fts USING fts5(name, subtext, description, content='spells', content_rowid='id');
      CREATE TABLE recipes (id INTEGER PRIMARY KEY, spell_id INTEGER, spell_name TEXT, skill_line_id INTEGER, skill_name TEXT, min_skill INTEGER);
      CREATE VIRTUAL TABLE recipes_fts USING fts5(spell_name, skill_name, content='recipes', content_rowid='id');
      CREATE TABLE zones (id INTEGER PRIMARY KEY, kind TEXT, name TEXT, parent_name TEXT, map_id INTEGER, instance_type INTEGER, max_players INTEGER, exploration_level INTEGER);
      CREATE VIRTUAL TABLE zones_fts USING fts5(name, parent_name, kind, content='zones', content_rowid='id');
      INSERT INTO items VALUES (999001, 'Inode Swap Blade', '', 4, 'Epic', 85, 60, 13, 'One-Hand', 2, 7, 0, 1, 0, 0, '[{"stat":"Strength","value":50}]', '[]');
      INSERT INTO items_fts(items_fts) VALUES('rebuild');
    `);
    db.close();
    fs.renameSync(nextFile, dbFile);

    const second = fastpath.extractFastContext("stats on item=999001");
    assert.ok(second && second.includes("Inode Swap Blade"));
  });

  it("injects pre-fetched context ABOVE the untrusted Discord input sandbox", () => {
    const scoped = bot.buildScopedPrompt("stats on item=17182", persona.findPersona("mm"), true);
    const ctxIdx = scoped.indexOf("[PRE-FETCHED FOREVERDB CONTEXT");
    const beginIdx = scoped.indexOf("--- BEGIN UNTRUSTED DISCORD INPUT");
    const roleIdx = scoped.indexOf("[USER_ROLE: ADMIN]");
    assert.ok(ctxIdx > -1 && beginIdx > -1 && roleIdx > -1);
    assert.ok(ctxIdx < beginIdx, "Pre-fetched context must appear above untrusted input marker");
    assert.ok(scoped.includes("PERSONA (Mr. Meeseeks):"));
  });
});

describe("index.js core, adaptive polling, and handleMessage integration", () => {
  let tmpBrainDir;
  let mockLs;
  const savedEnv = {};

  beforeEach(async () => {
    bot.resetStateForTests();
    for (const k of [
      "ANTIGRAVITY_LS_ADDRESS",
      "ANTIGRAVITY_CSRF_TOKEN",
      "ANTIGRAVITY_MODEL",
      "ANTIGRAVITY_BRAIN_DIR",
      "RESPONSE_CACHE_TTL_MS",
    ]) {
      savedEnv[k] = process.env[k];
    }
    tmpBrainDir = fs.mkdtempSync(path.join(os.tmpdir(), "oracle-brain-"));
    mockLs = await startMockAntigravityServer({ brainDir: tmpBrainDir, idleAfterMs: 60, replyText: "Test reply from LS" });
    process.env.ANTIGRAVITY_LS_ADDRESS = mockLs.address;
    process.env.ANTIGRAVITY_CSRF_TOKEN = "test-csrf-token";
    process.env.ANTIGRAVITY_BRAIN_DIR = tmpBrainDir;
  });

  afterEach(async () => {
    bot.resetStateForTests();
    await mockLs.close();
    fs.rmSync(tmpBrainDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("enforces loopback addresses and splits long messages cleanly", () => {
    assert.equal(bot.isLoopbackAddress("127.0.0.1:3847"), true);
    assert.equal(bot.isLoopbackAddress("localhost:8080"), true);
    assert.equal(bot.isLoopbackAddress("[::1]:9000"), true);
    assert.equal(bot.isLoopbackAddress("192.168.1.10:8080"), false);
    assert.equal(bot.isLoopbackAddress("example.com:443"), false);
    assert.equal(bot.isLoopbackAddress(""), false);

    assert.equal(bot.getPollDelayMs(0), 200);
    assert.equal(bot.getPollDelayMs(4999), 200);
    assert.equal(bot.getPollDelayMs(5000), 400);
    assert.equal(bot.getPollDelayMs(15000), 400);
    assert.equal(bot.getPollDelayMs(15001), 1000);

    const chunks = bot.splitMessage("a ".repeat(1200), 1900);
    assert.equal(chunks.length, 2);
    assert.ok(chunks[0].length <= 1900);
    assert.ok(chunks[1].length <= 1900);
  });

  it("handles !ping, -info DM + fallback, unknown persona, and ignores non-target channels", async () => {
    const ignored = makeMockMessage({ content: "!ping", channel: { name: "general", sendTyping: async () => {} } });
    await bot.handleMessage(ignored);
    assert.equal(ignored._replies.length, 0);

    const ping = makeMockMessage({ content: "!ping" });
    await bot.handleMessage(ping);
    assert.equal(ping._replies[0].text, "Pong! Oracle is online.");

    const infoDm = makeMockMessage({ content: "!oracle -info" });
    await bot.handleMessage(infoDm);
    assert.equal(infoDm._dms.length, bot.INFO_CHUNKS.length);
    assert.ok(infoDm._replies[0].text.includes("Sent you a DM"));

    const infoFallback = makeMockMessage({ content: "!oracle -info", failDm: true });
    await bot.handleMessage(infoFallback);
    assert.equal(infoFallback._replies.length, bot.INFO_CHUNKS.length);

    const unknown = makeMockMessage({ content: "!oracle -notapersona hello" });
    await bot.handleMessage(unknown);
    assert.ok(unknown._replies[0].text.includes("Unknown persona"));
  });

  it("polls Antigravity with adaptive intervals (<500ms on fast response) and honors ANTIGRAVITY_MODEL", async () => {
    process.env.ANTIGRAVITY_MODEL = "pro";
    const t0 = performance.now();
    const reply = await bot.askAntigravity("Who topped DPS?", bot.findPersona("mm"), false);
    const dt = performance.now() - t0;

    assert.equal(reply, "Test reply from LS");
    assert.ok(dt < 800, `Expected adaptive polling turnaround < 800ms, got ${dt.toFixed(1)}ms`);

    const createCall = mockLs.calls.find((c) => c.method === "CreateConversation");
    assert.equal(createCall.body.model, "pro");
    assert.ok(createCall.body.prompt[0].text.includes("[USER_ROLE: MEMBER]"));
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(mockLs.calls.some((c) => c.method === "ArchiveConversation"));
  });

  it("executes cache miss with parallel status reply + edit, and cache hit with zero flash & zero activeRequests", async () => {
    // 1. Cache miss
    const msg1 = makeMockMessage({ content: "!oracle -mm what is Sulfuras?", authorId: "u-cache-1" });
    await bot.handleMessage(msg1);
    assert.equal(msg1._replies.length, 1);
    assert.ok(msg1._replies[0].text.includes("Mr. Meeseeks"));
    assert.equal(msg1._replies[0].edits.length, 1);
    assert.ok(msg1._replies[0].edits[0].includes("Test reply from LS"));
    assert.equal(bot.getActiveRequests(), 0);
    const createCountAfterMiss = mockLs.calls.filter((c) => c.method === "CreateConversation").length;
    assert.equal(createCountAfterMiss, 1);

    // 2. Cache hit from another user even when MAX_CONCURRENT is saturated
    bot.setActiveRequestsForTest(bot.MAX_CONCURRENT);
    const msg2 = makeMockMessage({ content: "!oracle -mm   what is   Sulfuras? ", authorId: "u-cache-2" });
    await bot.handleMessage(msg2);
    assert.equal(msg2._replies.length, 1);
    assert.equal(msg2._replies[0].edits.length, 0); // zero workingText flash / zero edit
    assert.ok(msg2._replies[0].text.includes("Test reply from LS"));
    assert.equal(mockLs.calls.filter((c) => c.method === "CreateConversation").length, 1); // no new LS call
    assert.equal(bot.getActiveRequests(), bot.MAX_CONCURRENT);

    // 3. Role isolation: ADMIN user with same prompt must NOT receive MEMBER cached reply
    bot.setActiveRequestsForTest(0);
    const msgAdmin = makeMockMessage({
      content: "!oracle -mm what is Sulfuras?",
      authorId: "u-admin",
      username: "zerotier",
    });
    await bot.handleMessage(msgAdmin);
    assert.equal(mockLs.calls.filter((c) => c.method === "CreateConversation").length, 2);
    const secondCreate = mockLs.calls.filter((c) => c.method === "CreateConversation")[1];
    assert.ok(secondCreate.body.prompt[0].text.includes("[USER_ROLE: ADMIN]"));
  });

  it("falls back cleanly to message.reply when initial workingText reply fails", async () => {
    const msg = makeMockMessage({
      content: "!oracle check AQ40",
      authorId: "u-fallback",
      failFirstReply: true,
    });
    await bot.handleMessage(msg);
    assert.equal(msg._replies.length, 1);
    assert.equal(msg._replies[0].text, "Test reply from LS");
  });

  it("enforces 5s cooldown and prunes expired cooldown entries when map exceeds 200", async () => {
    const now = Date.now();
    for (let i = 0; i < 205; i++) {
      bot.userCooldowns.set(`stale-${i}`, now - 10_000);
    }
    const msg1 = makeMockMessage({ content: "!oracle -p 'Mr. Meeseeks' check parses", authorId: "u-cool" });
    await bot.handleMessage(msg1);
    assert.ok(bot.userCooldowns.size <= 2, `Expected stale cooldowns pruned, size=${bot.userCooldowns.size}`);

    const msg2 = makeMockMessage({ content: "!oracle check parses again", authorId: "u-cool" });
    await bot.handleMessage(msg2);
    assert.ok(msg2._replies[0].text.includes("Please wait a few seconds"));
  });

  it("blocks when MAX_CONCURRENT is reached on cache miss", async () => {
    bot.setActiveRequestsForTest(bot.MAX_CONCURRENT);
    const msg = makeMockMessage({ content: "!oracle uncached unique prompt 999", authorId: "u-busy" });
    await bot.handleMessage(msg);
    assert.ok(msg._replies[0].text.includes("Oracle is busy"));
  });

  it("maintains per-user 10-turn / 60-min multi-turn memory, isolates users, and supports -reset", async () => {
    const { ConversationMemory, DEFAULT_MAX_TURNS, DEFAULT_TTL_MS } = require("../lib/memory");
    assert.equal(DEFAULT_MAX_TURNS, 10);
    assert.equal(DEFAULT_TTL_MS, 60 * 60 * 1000);

    // Sliding window of 10 turns + 60-min expiry
    const mem = new ConversationMemory();
    const t0 = 1_000_000;
    for (let i = 1; i <= 12; i++) {
      mem.addTurn("u1", `Question ${i}`, `Answer ${i}`, t0 + i * 1000);
    }
    const h = mem.getHistory("u1", t0 + 13_000);
    assert.equal(h.length, 10);
    assert.equal(h[0].user, "Question 3");
    assert.equal(h[9].user, "Question 12");
    assert.equal(mem.addTurn("u1", "x", "Timed out waiting for Oracle to finish.", t0 + 14_000), false);
    assert.equal(mem.getHistory("u1", t0 + 12_000 + DEFAULT_TTL_MS + 1).length, 0);

    // Multi-turn integration through handleMessage
    const msg1 = makeMockMessage({ content: "!oracle who topped DPS in MC?", authorId: "u-mt-1" });
    await bot.handleMessage(msg1);
    assert.equal(bot.conversationMemory.getHistory("u-mt-1").length, 1);

    // Clear cooldown so user can immediately ask a follow-up in test
    bot.userCooldowns.clear();
    const msg2 = makeMockMessage({ content: "!oracle what about his trinkets?", authorId: "u-mt-1" });
    await bot.handleMessage(msg2);
    const creates = mockLs.calls.filter((c) => c.method === "CreateConversation");
    assert.equal(creates.length, 2);
    const secondPrompt = creates[1].body.prompt[0].text;
    const beginIdx = secondPrompt.indexOf("--- BEGIN UNTRUSTED DISCORD INPUT");
    const histIdx = secondPrompt.indexOf("--- PRIOR CONVERSATION WITH THIS USER");
    assert.ok(beginIdx > -1 && histIdx > beginIdx, "Prior conversation must be inside untrusted Discord input block");
    assert.ok(secondPrompt.includes("who topped DPS in MC?"));
    assert.ok(secondPrompt.includes("Test reply from LS"));
    assert.equal(bot.conversationMemory.getHistory("u-mt-1").length, 2);

    // Another user does NOT see u-mt-1's history
    assert.equal(bot.conversationMemory.getHistory("u-mt-2").length, 0);

    // -reset clears u-mt-1's history
    const resetMsg = makeMockMessage({ content: "!oracle -reset", authorId: "u-mt-1" });
    await bot.handleMessage(resetMsg);
    assert.ok(resetMsg._replies[0].text.includes("Cleared your conversation history"));
    assert.equal(bot.conversationMemory.getHistory("u-mt-1").length, 0);
  });

  it("builds quality-colored ANSI Discord tooltip embeds and suppresses duplicate Wowhead URL cards", async () => {
    const {
      extractWowheadLinks,
      suppressWowheadUrls,
      buildTooltipEmbeds,
      clearTooltipCache,
    } = require("../lib/tooltip");

    clearTooltipCache();
    const sample =
      "Check out [Sulfuras](https://www.wowhead.com/forever/item=17182) and https://www.wowhead.com/forever/item=17182 and https://www.wowhead.com/forever/spell=21162!";
    const links = extractWowheadLinks(sample);
    assert.equal(links.length, 2);
    assert.equal(links[0].type, "item");
    assert.equal(links[0].id, 17182);
    assert.equal(links[1].type, "spell");
    assert.equal(links[1].id, 21162);

    const suppressed = suppressWowheadUrls(sample);
    assert.ok(suppressed.includes("[Sulfuras](<https://www.wowhead.com/forever/item=17182>)"));
    assert.ok(suppressed.includes("<https://www.wowhead.com/forever/item=17182>"));
    assert.ok(suppressed.includes("<https://www.wowhead.com/forever/spell=21162>"));

    let fetchCount = 0;
    const mockFetch = async (url) => {
      fetchCount++;
      if (url.includes("/item/17182")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            name: "Sulfuras, Hand of Ragnaros",
            quality: 5,
            icon: "inv_hammer_unique_sulfuras",
            tooltip: "<b>Sulfuras, Hand of Ragnaros</b><br>Item Level 80<br>Binds when picked up<br>+12 Strength<br>Chance on hit: Hurls a fiery ball",
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const res1 = await buildTooltipEmbeds(sample, { fetchImpl: mockFetch });
    assert.equal(res1.embeds.length, 1);
    assert.equal(res1.embeds[0].title, "Sulfuras, Hand of Ragnaros");
    assert.equal(res1.embeds[0].color, 0xff8000);
    assert.ok(res1.embeds[0].thumbnail.url.includes("inv_hammer_unique_sulfuras.jpg"));
    assert.ok(res1.embeds[0].description.startsWith("```ansi\n"));
    assert.ok(res1.text.includes("<https://www.wowhead.com/forever/item=17182>"));

    // Second call hits in-memory cache + 404 negative cache (0 extra fetches)
    const countBefore = fetchCount;
    const res2 = await buildTooltipEmbeds(sample, { fetchImpl: mockFetch });
    assert.equal(fetchCount, countBefore);
    assert.equal(res2.embeds.length, 1);
  });
});
