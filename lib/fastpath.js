"use strict";

const fs = require("fs");
const { DatabaseSync } = require("node:sqlite");

const DEFAULT_FOREVER_DB_PATH = "/home/tyson/.gemini/antigravity/scratch/forever-db-mcp/forever.db";
const MAX_ENTRIES = 5;
const MAX_CONTEXT_CHARS = 1200;

const DB2_INTENT_RE =
  /\b(item|items|gear|stat|stats|bis|weapon|weapons|trinket|trinkets|ring|rings|neck|helm|helmet|head|chest|legs|boots|feet|gloves|hands|shoulder|shoulders|bracer|bracers|wrist|belt|waist|cloak|back|shield|wand|relic|idol|totem|libram|sword|axe|mace|dagger|staff|bow|gun|crossbow|set|sets|tier|bonus|bonuses|spell|spells|proc|procs|ability|abilities|enchant|enchants|recipe|recipes|craft|crafting|flask|elixir|potion|oil|zone|zones|raid|raids|dungeon|dungeons|instance|wowhead|link|price|prices|cost|costs|ah|auction|worth|drop|drops|tooltip|equip|effect|effects|ilvl|itemlevel|sulfuras|thunderfury|lionheart|edgemaster|edgemasters|black lotus|arcane crystal)\b/i;

const SET_CUE_RE = /\b(set|sets|tier|bonus|bonuses)\b/i;
const RECIPE_CUE_RE =
  /\b(recipe|recipes|craft|crafting|flask|elixir|potion|oil|profession|alchemy|blacksmithing|enchanting|tailoring|leatherworking|engineering|cooking|first aid)\b/i;
const SPELL_CUE_RE = /\b(spell|spells|proc|procs|enchant|enchants|ability|abilities|buff|debuff)\b/i;
const ZONE_CUE_RE = /\b(zone|zones|raid|raids|dungeon|dungeons|instance|map|area)\b/i;

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "of", "for", "to", "in", "on", "at", "by", "from", "with", "into",
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did", "have", "has", "had",
  "can", "could", "should", "would", "will", "shall", "may", "might", "must",
  "what", "whats", "which", "who", "whom", "where", "when", "why", "how",
  "tell", "me", "us", "you", "your", "my", "our", "their", "it", "its", "this", "that", "these", "those",
  "check", "find", "get", "show", "give", "list", "look", "lookup", "search", "pull", "fetch", "compare",
  "about", "info", "details", "detail", "please", "pls", "plz", "hey", "oracle", "forever", "wow",
  "item", "items", "gear", "stat", "stats", "bis", "set", "sets", "tier", "bonus", "bonuses",
  "spell", "spells", "proc", "procs", "enchant", "enchants", "recipe", "recipes", "craft", "crafting",
  "zone", "zones", "raid", "raids", "dungeon", "dungeons", "instance",
  "price", "prices", "cost", "costs", "ah", "auction", "house", "worth", "much", "many",
  "link", "wowhead", "tooltip", "effect", "effects", "equip", "drop", "drops", "from",
  "horde", "alliance", "normal", "today", "currently", "right", "now", "fresh", "any", "some", "best",
  "vs", "versus", "ilvl",
]);

let db = null;
let dbPathLoaded = null;
let dbInoLoaded = null;
let stmts = null;

function closeFastDb() {
  if (db) {
    try {
      db.close();
    } catch {}
  }
  db = null;
  dbPathLoaded = null;
  dbInoLoaded = null;
  stmts = null;
}

function getDbPath() {
  return process.env.FOREVER_DB_PATH || DEFAULT_FOREVER_DB_PATH;
}

function getFastDb() {
  const targetPath = getDbPath();
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    closeFastDb();
    return null;
  }

  if (!db || dbPathLoaded !== targetPath || dbInoLoaded !== stat.ino) {
    closeFastDb();
    try {
      const conn = new DatabaseSync(targetPath, { readOnly: true });
      conn.exec("PRAGMA busy_timeout = 1000; PRAGMA temp_store = MEMORY;");
      const prepared = {
        getItemById: conn.prepare(
          "SELECT id, name, quality_name, item_level, required_level, slot_name, item_set_id, stats_json, effects_json FROM items WHERE id = ?"
        ),
        getSetById: conn.prepare("SELECT id, name, items_json, bonuses_json FROM item_sets WHERE id = ?"),
        getSpellById: conn.prepare("SELECT id, name, subtext, description FROM spells WHERE id = ?"),
        searchItemsFts: conn.prepare(
          `SELECT i.id, i.name, i.quality_name, i.item_level, i.required_level, i.slot_name, i.item_set_id, i.stats_json, i.effects_json
           FROM items_fts
           JOIN items i ON i.id = items_fts.rowid
           WHERE items_fts MATCH ?
           ORDER BY i.quality DESC, i.item_level DESC
           LIMIT ?`
        ),
        searchSetsFts: conn.prepare(
          `SELECT s.id, s.name, s.items_json, s.bonuses_json
           FROM item_sets_fts
           JOIN item_sets s ON s.id = item_sets_fts.rowid
           WHERE item_sets_fts MATCH ?
           LIMIT ?`
        ),
        searchSpellsFts: conn.prepare(
          `SELECT s.id, s.name, s.subtext, s.description
           FROM spells_fts
           JOIN spells s ON s.id = spells_fts.rowid
           WHERE spells_fts MATCH ?
           LIMIT ?`
        ),
        searchRecipesFts: conn.prepare(
          `SELECT r.spell_id, r.spell_name, r.skill_name, r.min_skill
           FROM recipes_fts
           JOIN recipes r ON r.id = recipes_fts.rowid
           WHERE recipes_fts MATCH ?
           ORDER BY r.min_skill DESC
           LIMIT ?`
        ),
        searchZonesFts: conn.prepare(
          `SELECT z.kind, z.name, z.parent_name, z.map_id, z.max_players, z.exploration_level
           FROM zones_fts
           JOIN zones z ON z.id = zones_fts.rowid
           WHERE zones_fts MATCH ?
           LIMIT ?`
        ),
      };
      db = conn;
      dbPathLoaded = targetPath;
      dbInoLoaded = stat.ino;
      stmts = prepared;
    } catch {
      closeFastDb();
      return null;
    }
  }
  return stmts;
}

function sanitizeText(str, maxLen = 120) {
  const s = String(str || "")
    .replace(/[\0\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
}

function toFtsQuery(tokens) {
  const clean = (Array.isArray(tokens) ? tokens : [tokens])
    .flatMap((t) =>
      String(t || "")
        .trim()
        .replace(/[\0"'*^(){}:]/g, " ")
        .split(/\s+/)
    )
    .filter((t) => t.length >= 2);
  if (!clean.length) return "";
  return clean.map((t) => `"${t}"*`).join(" AND ");
}

function extractExplicitIds(prompt) {
  const itemIds = [];
  const spellIds = [];
  const seenItems = new Set();
  const seenSpells = new Set();

  const itemRe = /(?:wowhead\.com\/(?:forever\/)?item=|\bitem(?:_?id)?[=:\s#]+)(\d{1,7})\b/gi;
  for (const m of prompt.matchAll(itemRe)) {
    const id = Number(m[1]);
    if (Number.isInteger(id) && id > 0 && !seenItems.has(id)) {
      seenItems.add(id);
      itemIds.push(id);
    }
  }

  const spellRe = /(?:wowhead\.com\/(?:forever\/)?spell=|\bspell(?:_?id)?[=:\s#]+)(\d{1,7})\b/gi;
  for (const m of prompt.matchAll(spellRe)) {
    const id = Number(m[1]);
    if (Number.isInteger(id) && id > 0 && !seenSpells.has(id)) {
      seenSpells.add(id);
      spellIds.push(id);
    }
  }

  return { itemIds, spellIds };
}

function extractSearchPhrases(prompt) {
  const phrases = [];
  const seen = new Set();
  const pushPhrase = (p) => {
    const clean = String(p || "").trim();
    if (clean.length >= 2 && !seen.has(clean.toLowerCase())) {
      seen.add(clean.toLowerCase());
      phrases.push(clean);
    }
  };

  // 1. Quoted phrases first (e.g., "Lionheart Helm")
  for (const m of prompt.matchAll(/["']([^"']{2,50})["']/g)) {
    pushPhrase(m[1]);
  }

  // 2. Strip URLs, Discord mentions, punctuation, and stop-words for candidate tokens
  const stripped = prompt
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/<[@#][!&]?\d+>/g, " ")
    .replace(/[^a-zA-Z0-9'\-\s]/g, " ");

  const tokens = stripped
    .split(/\s+/)
    .map((t) => t.replace(/^['-]+|['-]+$/g, ""))
    .filter((t) => t.length >= 2 && !/^\d+$/.test(t) && !STOP_WORDS.has(t.toLowerCase()));

  if (tokens.length > 0) {
    // Full salient token sequence (up to 4 words)
    pushPhrase(tokens.slice(0, 4).join(" "));
    if (tokens.length > 1) {
      // Also try leading 2-word phrase and longest individual token as fallback
      if (tokens.length > 2) pushPhrase(tokens.slice(0, 2).join(" "));
      const sorted = [...tokens].sort((a, b) => b.length - a.length);
      pushPhrase(sorted[0]);
    }
  }

  return phrases;
}

function formatItemEntry(row, prepared) {
  const parts = [
    `Item #${row.id}: ${sanitizeText(row.name, 60)} (${row.quality_name || "?"}, ilvl ${row.item_level}, ${row.slot_name || "?"})`,
  ];

  if (row.stats_json && row.stats_json !== "[]") {
    try {
      const stats = JSON.parse(row.stats_json);
      if (Array.isArray(stats) && stats.length > 0) {
        const statStr = stats
          .slice(0, 5)
          .map((s) => `${s.stat} ${s.value >= 0 ? "+" : ""}${s.value}`)
          .join(", ");
        parts.push(`Stats: ${statStr}`);
      }
    } catch {}
  }

  if (row.effects_json && row.effects_json !== "[]") {
    try {
      const effects = JSON.parse(row.effects_json);
      if (Array.isArray(effects) && effects.length > 0) {
        const effStr = effects
          .slice(0, 2)
          .map((e) => `${e.trigger}: ${sanitizeText(e.spellName || e.description, 50)}`)
          .join("; ");
        parts.push(`Effects: ${effStr}`);
      }
    } catch {}
  }

  if (row.item_set_id && prepared?.getSetById) {
    try {
      const s = prepared.getSetById.get(row.item_set_id);
      if (s) {
        parts.push(`Set: ${sanitizeText(s.name, 40)} (#${s.id})`);
      }
    } catch {}
  }

  parts.push(`https://www.wowhead.com/forever/item=${row.id}`);
  return `- ${parts.join(" | ")}`;
}

function formatSetEntry(row) {
  let bonusSummary = "";
  try {
    const bonuses = JSON.parse(row.bonuses_json || "[]");
    if (Array.isArray(bonuses) && bonuses.length > 0) {
      bonusSummary = bonuses
        .slice(0, 3)
        .map((b) => `${b.pieces}pc: ${sanitizeText(b.spellName || b.description, 40)}`)
        .join("; ");
    }
  } catch {}
  const pieces = (() => {
    try {
      return JSON.parse(row.items_json || "[]").length;
    } catch {
      return 0;
    }
  })();
  return `- Set #${row.id}: ${sanitizeText(row.name, 50)} (${pieces} pcs)${bonusSummary ? ` | ${bonusSummary}` : ""} | https://www.wowhead.com/forever/item-set=${row.id}`;
}

function formatSpellEntry(row) {
  const desc = row.description ? sanitizeText(row.description, 70) : "";
  const sub = row.subtext ? ` (${sanitizeText(row.subtext, 25)})` : "";
  return `- Spell #${row.id}: ${sanitizeText(row.name, 50)}${sub}${desc ? ` | ${desc}` : ""} | https://www.wowhead.com/forever/spell=${row.id}`;
}

function formatRecipeEntry(row) {
  return `- Recipe #${row.spell_id}: ${sanitizeText(row.spell_name, 55)} (${sanitizeText(row.skill_name, 25)}, min ${row.min_skill}) | https://www.wowhead.com/forever/spell=${row.spell_id}`;
}

function formatZoneEntry(row) {
  const extra = [
    row.kind,
    row.parent_name ? sanitizeText(row.parent_name, 30) : null,
    row.max_players ? `${row.max_players}p` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return `- Zone: ${sanitizeText(row.name, 50)} (${extra})`;
}

function extractFastContext(userPrompt) {
  if (!userPrompt || typeof userPrompt !== "string") return null;
  const prompt = userPrompt.trim();
  if (!prompt) return null;

  const { itemIds, spellIds } = extractExplicitIds(prompt);
  const hasQuoted = /["'][^"']{2,50}["']/.test(prompt);
  if (itemIds.length === 0 && spellIds.length === 0 && !hasQuoted && !DB2_INTENT_RE.test(prompt)) {
    return null;
  }

  const prepared = getFastDb();
  if (!prepared) return null;

  const lines = [];
  const seenKeys = new Set();
  const addLine = (key, line) => {
    if (lines.length >= MAX_ENTRIES || seenKeys.has(key)) return false;
    seenKeys.add(key);
    lines.push(line);
    return true;
  };

  try {
    // 1. Direct ID lookups first
    for (const id of itemIds) {
      if (lines.length >= MAX_ENTRIES) break;
      const row = prepared.getItemById.get(id);
      if (row) addLine(`item:${row.id}`, formatItemEntry(row, prepared));
    }
    for (const id of spellIds) {
      if (lines.length >= MAX_ENTRIES) break;
      const row = prepared.getSpellById.get(id);
      if (row) addLine(`spell:${row.id}`, formatSpellEntry(row));
    }

    // 2. Keyword / FTS5 lookups if capacity remains
    if (lines.length < MAX_ENTRIES) {
      const phrases = extractSearchPhrases(prompt);
      const isSetQuery = SET_CUE_RE.test(prompt);
      const isRecipeQuery = RECIPE_CUE_RE.test(prompt);
      const isSpellQuery = SPELL_CUE_RE.test(prompt);
      const isZoneQuery = ZONE_CUE_RE.test(prompt);

      const queryTablesForPhrase = (fts) => {
        const remaining = MAX_ENTRIES - lines.length;
        if (remaining <= 0) return;

        if (isSetQuery) {
          for (const r of prepared.searchSetsFts.all(fts, Math.min(3, remaining))) {
            addLine(`set:${r.id}`, formatSetEntry(r));
          }
        }
        if (isRecipeQuery && lines.length < MAX_ENTRIES) {
          for (const r of prepared.searchRecipesFts.all(fts, Math.min(3, MAX_ENTRIES - lines.length))) {
            addLine(`recipe:${r.spell_id}`, formatRecipeEntry(r));
          }
        }
        if (isSpellQuery && lines.length < MAX_ENTRIES) {
          for (const r of prepared.searchSpellsFts.all(fts, Math.min(3, MAX_ENTRIES - lines.length))) {
            addLine(`spell:${r.id}`, formatSpellEntry(r));
          }
        }
        if (isZoneQuery && lines.length < MAX_ENTRIES) {
          for (const r of prepared.searchZonesFts.all(fts, Math.min(3, MAX_ENTRIES - lines.length))) {
            addLine(`zone:${r.kind}:${r.name}:${r.map_id}`, formatZoneEntry(r));
          }
        }
        if (lines.length < MAX_ENTRIES) {
          for (const r of prepared.searchItemsFts.all(fts, Math.min(4, MAX_ENTRIES - lines.length))) {
            addLine(`item:${r.id}`, formatItemEntry(r, prepared));
          }
        }
        // Fallback to sets/recipes/spells if items had no matches and non-item table wasn't checked yet
        if (lines.length === 0 && !isSetQuery) {
          for (const r of prepared.searchSetsFts.all(fts, 2)) {
            addLine(`set:${r.id}`, formatSetEntry(r));
          }
        }
        if (lines.length === 0 && !isRecipeQuery) {
          for (const r of prepared.searchRecipesFts.all(fts, 2)) {
            addLine(`recipe:${r.spell_id}`, formatRecipeEntry(r));
          }
        }
        if (lines.length === 0 && !isSpellQuery) {
          for (const r of prepared.searchSpellsFts.all(fts, 2)) {
            addLine(`spell:${r.id}`, formatSpellEntry(r));
          }
        }
      };

      for (const phrase of phrases) {
        if (lines.length >= MAX_ENTRIES) break;
        const fts = toFtsQuery(phrase);
        if (!fts) continue;
        const beforeCount = lines.length;
        queryTablesForPhrase(fts);
        // Stop once a higher-specificity phrase yielded results
        if (lines.length > beforeCount) break;
      }
    }
  } catch {
    return null;
  }

  if (lines.length === 0) return null;

  const header = "[PRE-FETCHED FOREVERDB CONTEXT (use directly if relevant; no redundant lookup needed)]";
  let result = header;
  for (const line of lines) {
    const candidate = `${result}\n${line}`;
    if (candidate.length > MAX_CONTEXT_CHARS) {
      // If first entry slightly exceeds cap, truncate the entry cleanly so we never exceed MAX_CONTEXT_CHARS
      if (result === header && MAX_CONTEXT_CHARS > header.length + 10) {
        result = candidate.slice(0, MAX_CONTEXT_CHARS - 1) + "…";
      }
      break;
    }
    result = candidate;
  }
  return result === header ? null : result;
}

module.exports = {
  DEFAULT_FOREVER_DB_PATH,
  MAX_ENTRIES,
  MAX_CONTEXT_CHARS,
  extractFastContext,
  extractExplicitIds,
  extractSearchPhrases,
  closeFastDb,
};
