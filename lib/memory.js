"use strict";

const DEFAULT_MAX_TURNS = 10;
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 60 minutes
const DEFAULT_MAX_CHARS = 8_000;
const DEFAULT_MAX_ENTRY_CHARS = 1_200;
const DEFAULT_MAX_USERS = 200;

const UNRECORDABLE_REPLIES = new Set([
  "Timed out waiting for Oracle to finish.",
  "Completed, but no response was generated.",
  "Sorry, something went wrong while processing that request.",
]);

function parsePositiveInt(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function truncateText(text, maxLen) {
  const s = String(text || "").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trimEnd() + "…";
}

class ConversationMemory {
  constructor(options = {}) {
    this.maxTurns =
      options.maxTurns !== undefined
        ? options.maxTurns
        : parsePositiveInt(process.env.CONVERSATION_MAX_TURNS, DEFAULT_MAX_TURNS);
    this.ttlMs =
      options.ttlMs !== undefined
        ? options.ttlMs
        : parsePositiveInt(process.env.CONVERSATION_TTL_MS, DEFAULT_TTL_MS);
    this.maxChars =
      options.maxChars !== undefined
        ? options.maxChars
        : parsePositiveInt(process.env.CONVERSATION_MAX_CHARS, DEFAULT_MAX_CHARS);
    this.maxEntryChars =
      options.maxEntryChars !== undefined ? options.maxEntryChars : DEFAULT_MAX_ENTRY_CHARS;
    this.maxUsers =
      options.maxUsers !== undefined ? options.maxUsers : DEFAULT_MAX_USERS;
    this.sessions = new Map();
  }

  _pruneExpired(now = Date.now()) {
    for (const [uid, sess] of this.sessions.entries()) {
      if (now - sess.lastActive >= this.ttlMs) {
        this.sessions.delete(uid);
      }
    }
  }

  getHistory(userId, now = Date.now()) {
    if (!userId || this.maxTurns <= 0 || this.ttlMs <= 0) return [];
    const sess = this.sessions.get(userId);
    if (!sess) return [];
    if (now - sess.lastActive >= this.ttlMs) {
      this.sessions.delete(userId);
      return [];
    }
    return sess.turns.slice();
  }

  addTurn(userId, userText, assistantText, now = Date.now()) {
    if (!userId || this.maxTurns <= 0 || this.ttlMs <= 0) return false;
    const u = truncateText(userText, this.maxEntryChars);
    const a = truncateText(assistantText, this.maxEntryChars);
    if (!u || !a || UNRECORDABLE_REPLIES.has(String(assistantText || "").trim())) {
      return false;
    }

    let sess = this.sessions.get(userId);
    if (!sess || now - sess.lastActive >= this.ttlMs) {
      sess = { turns: [], lastActive: now };
    } else {
      // Refresh LRU position
      this.sessions.delete(userId);
    }

    sess.turns.push({ user: u, assistant: a, ts: now });
    if (sess.turns.length > this.maxTurns) {
      sess.turns.splice(0, sess.turns.length - this.maxTurns);
    }
    sess.lastActive = now;
    this.sessions.set(userId, sess);

    if (this.sessions.size > this.maxUsers) {
      this._pruneExpired(now);
      while (this.sessions.size > this.maxUsers) {
        const oldestKey = this.sessions.keys().next().value;
        this.sessions.delete(oldestKey);
      }
    }
    return true;
  }

  formatHistory(userId, now = Date.now()) {
    const turns = this.getHistory(userId, now);
    if (!turns.length) return null;

    // Keep the most recent turns that fit within maxChars
    const blocks = [];
    let totalChars = 0;
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      const block = `User: ${t.user}\nOracle: ${t.assistant}`;
      const sep = blocks.length > 0 ? 2 : 0;
      if (totalChars + sep + block.length > this.maxChars && blocks.length > 0) {
        break;
      }
      blocks.unshift(block);
      totalChars += sep + block.length;
    }
    if (!blocks.length) return null;
    return `--- PRIOR CONVERSATION WITH THIS USER (${blocks.length} turn${blocks.length === 1 ? "" : "s"}, for context only) ---\n${blocks.join("\n\n")}\n--- END PRIOR CONVERSATION ---`;
  }

  reset(userId) {
    if (!userId) return false;
    return this.sessions.delete(userId);
  }

  clear() {
    this.sessions.clear();
  }

  get size() {
    return this.sessions.size;
  }
}

module.exports = {
  ConversationMemory,
  DEFAULT_MAX_TURNS,
  DEFAULT_TTL_MS,
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_ENTRY_CHARS,
  DEFAULT_MAX_USERS,
};
