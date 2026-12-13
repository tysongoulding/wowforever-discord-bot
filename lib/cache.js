"use strict";

const MAX_ENTRIES = 200;
const DEFAULT_TTL_MS = 180_000;

const WRITE_ADMIN_INTENT_PATTERNS = [
  /(?:^|[^a-zA-Z0-9])(create|update|delete|remove|save|signup|sync|auto_setup)(?:$|[^a-zA-Z0-9])/i,
  /(?:^|[^a-zA-Z0-9])(add_(?:roster|member|event|encounter|tracking|rule)[a-z0-9_]*|set_(?:my|priority|trinket|signup|event|roster|alert|defaults)[a-z0-9_]*|link_event(?:_[a-z0-9_]+)?)(?:$|[^a-zA-Z0-9])/i,
  /(?:^|[^a-zA-Z0-9])sign\s+up(?:$|[^a-zA-Z0-9])/i,
  /\badd\s+(?:roster|member|event|encounter|tracking|rule)\b/i,
  /\badd\b.{0,30}\b(?:to\s+)?(?:the\s+)?roster\b/i,
  /(?<!\b(?:tier|item|armor)\s)\bset\b.{0,30}\b(?:my|priority|trinket|signup|event|roster|alert|defaults)\b/i,
  /\blink\s+(?:report|log|account|event)\b/i,
];

const BYPASS_CACHE_PATTERNS = [
  /\b(fresh|refresh|uncached)\b/i,
  /\bright\s+now\b/i,
];

const NON_CACHEABLE_REPLY_PATTERNS = [
  /^Timed out waiting/i,
  /^Completed, but no response/i,
  /^Sorry, something went wrong/i,
  /^Error:/i,
];

function getTtlMs(overrideTtlMs) {
  if (typeof overrideTtlMs === "number" && Number.isFinite(overrideTtlMs) && overrideTtlMs >= 0) {
    return overrideTtlMs;
  }
  const raw = process.env.RESPONSE_CACHE_TTL_MS;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_TTL_MS;
}

function normalizePrompt(prompt) {
  // Preserve case intentionally (e.g., case-sensitive 16-char base62 Warcraft Logs report IDs)
  return String(prompt || "")
    .trim()
    .replace(/\s+/g, " ");
}

function buildCacheKey({ role, personaShort, prompt }) {
  const safeRole = role === "ADMIN" ? "ADMIN" : "MEMBER";
  const safePersona = personaShort ? String(personaShort) : "default";
  return `${safeRole}:${safePersona}:${normalizePrompt(prompt)}`;
}

function isCacheablePrompt(prompt) {
  const norm = normalizePrompt(prompt);
  if (!norm) return false;
  for (const re of WRITE_ADMIN_INTENT_PATTERNS) {
    if (re.test(norm)) return false;
  }
  for (const re of BYPASS_CACHE_PATTERNS) {
    if (re.test(norm)) return false;
  }
  return true;
}

function isCacheableReply(reply) {
  const str = String(reply || "").trim();
  if (!str) return false;
  for (const re of NON_CACHEABLE_REPLY_PATTERNS) {
    if (re.test(str)) return false;
  }
  return true;
}

class ResponseCache {
  constructor(maxEntries = MAX_ENTRIES) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get(key, now = Date.now(), ttlOverrideMs) {
    const ttlMs = getTtlMs(ttlOverrideMs);
    if (ttlMs <= 0) return null;

    const entry = this.map.get(key);
    if (!entry) return null;
    if (now - entry.createdAt >= ttlMs) {
      this.map.delete(key);
      return null;
    }
    // Promote to MRU
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, now = Date.now(), ttlOverrideMs) {
    const ttlMs = getTtlMs(ttlOverrideMs);
    if (ttlMs <= 0) return false;
    if (!isCacheableReply(value)) return false;

    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, { value: String(value), createdAt: now });
    return true;
  }

  delete(key) {
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

module.exports = {
  MAX_ENTRIES,
  DEFAULT_TTL_MS,
  ResponseCache,
  getTtlMs,
  normalizePrompt,
  buildCacheKey,
  isCacheablePrompt,
  isCacheableReply,
};
