"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function normalizePersonaKey(input) {
  return String(input || "")
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function splitMessage(text, max = 1900) {
  const str = String(text || "").trim();
  if (!str) return ["(No output)"];
  const chunks = [];
  let rest = str;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut <= 0) cut = rest.lastIndexOf(" ", max);
    if (cut <= 0) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

const PERSONAS_PATH = path.join(__dirname, "..", "personas.json");
const PERSONAS = JSON.parse(fs.readFileSync(PERSONAS_PATH, "utf8"));

// O(1) lookup index preserving exact first-match precedence of PERSONAS.find(...)
const PERSONA_INDEX = new Map();
for (const p of PERSONAS) {
  const keys = [p.short, normalizePersonaKey(p.name)];
  if (Array.isArray(p.aliases)) {
    for (const a of p.aliases) {
      keys.push(normalizePersonaKey(a));
    }
  }
  for (const k of keys) {
    if (k && !PERSONA_INDEX.has(k)) {
      PERSONA_INDEX.set(k, p);
    }
  }
}

let personaBag = [];
let lastRandomShort = null;

function nextRandomPersona() {
  if (!PERSONAS.length) return null;
  if (personaBag.length === 0) {
    personaBag = [...PERSONAS];
    for (let i = personaBag.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [personaBag[i], personaBag[j]] = [personaBag[j], personaBag[i]];
    }
    // Avoid back-to-back repeat across bag boundaries (pop() draws from the end)
    if (personaBag.length > 1 && personaBag[personaBag.length - 1].short === lastRandomShort) {
      const swapIdx = crypto.randomInt(personaBag.length - 1);
      const lastIdx = personaBag.length - 1;
      [personaBag[lastIdx], personaBag[swapIdx]] = [personaBag[swapIdx], personaBag[lastIdx]];
    }
  }
  const picked = personaBag.pop();
  lastRandomShort = picked.short;
  return picked;
}

function findPersona(input) {
  if (!input) return null;
  const norm = normalizePersonaKey(input);
  if (!norm) return null;
  return PERSONA_INDEX.get(norm) || null;
}

function resetRandomBag() {
  personaBag = [];
  lastRandomShort = null;
}

function buildInfoMessage(personas) {
  const usage = [
    "**Usage:**",
    "• `@Oracle -r <question>` — 🎲 **Random persona** (cycles all " + personas.length + " without repeats)",
    "• `@Oracle -<flag> <question>` — Pick a specific persona (e.g. `@Oracle -mm who topped DPS?`)",
    "• `@Oracle <question>` — Standard Oracle response (remembers your last 10 turns for 60 min)",
    "• `@Oracle -reset` — 🔄 Clear your conversation history and start fresh",
  ].join("\n");
  const lines = [
    `• \`-r\` = 🎲 **Random Persona**`,
    ...personas.map((p) => `• \`-${p.short}\` = ${p.emoji ? p.emoji + " " : ""}**${p.name}**`),
  ].join("\n");
  const sources = [
    "**Connected Data Sources & MCPs:**",
    "• **Warcraft Logs (Forever)** — Raid reports, boss parses & rankings (`forever.warcraftlogs.com`)",
    "• **WoWAudit (Forever)** — Roster, gear/enchants, events, wishlists & loot (`forever.wowaudit.com`)",
    "• **Battle.net Armory** — Official Classic/Forever item stats & character equipment",
    "• **ForeverMCP** — Auction House prices, crafting margins & market trends",
    "• **ForeverDB** — Live `wago.tools` WoW Forever DB2 SQLite index (items, sets, spells, recipes, zones) + Wowhead Forever tooltips",
    "• **Wowhead Forever** — Direct item links & tooltips via the Wowhead Discord bot",
  ].join("\n");
  return `${usage}\n\n${sources}\n\n**Oracle Personas (${personas.length}):**\n${lines}`;
}

const INFO_MESSAGE = buildInfoMessage(PERSONAS);
const INFO_CHUNKS = splitMessage(INFO_MESSAGE);

module.exports = {
  PERSONAS,
  PERSONA_INDEX,
  INFO_MESSAGE,
  INFO_CHUNKS,
  normalizePersonaKey,
  splitMessage,
  nextRandomPersona,
  findPersona,
  resetRandomBag,
};
