"use strict";

const WOWHEAD_DATA_ENV = 16;
const MAX_EMBEDS = 3;
const FETCH_TIMEOUT_MS = 2_500;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 512;

const QUALITY_COLORS = {
  0: 0x9d9d9d, // Poor
  1: 0xffffff, // Common
  2: 0x1eff00, // Uncommon
  3: 0x0070dd, // Rare
  4: 0xa335ee, // Epic
  5: 0xff8000, // Legendary
  6: 0xe6cc80, // Artifact
  7: 0x00ccff, // Heirloom
};

const SPELL_COLOR = 0x3b82f6;

const tooltipCache = new Map();
const inflight = new Map();

function extractWowheadLinks(text, max = MAX_EMBEDS) {
  const re = /https?:\/\/(?:www\.)?wowhead\.com\/forever\/(item|spell)=(\d+)/gi;
  const seen = new Set();
  const found = [];
  let match;
  while ((match = re.exec(String(text || ""))) !== null) {
    const type = match[1].toLowerCase();
    const id = Number(match[2]);
    const key = `${type}:${id}`;
    if (!seen.has(key) && Number.isInteger(id) && id > 0) {
      seen.add(key);
      found.push({ type, id, url: `https://www.wowhead.com/forever/${type}=${id}` });
      if (found.length >= max) break;
    }
  }
  return found;
}

function suppressWowheadUrls(text) {
  // Wrap both bare URLs and markdown-link URLs [text](url) in <...> so Discord never renders duplicate generic OG cards
  return String(text || "").replace(
    /(?<![<\[])https?:\/\/(?:www\.)?wowhead\.com\/forever\/(?:item|spell)=\d+(?:\/[a-z0-9-]+)?/gi,
    (url) => `<${url}>`
  );
}

function stripTooltipHtml(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(tr|td|div|p|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function formatAnsiTooltip(html, title) {
  const text = stripTooltipHtml(html);
  if (!text) return "";
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const body = lines[0] === title ? lines.slice(1) : lines;
  if (!body.length) return "";

  const RST = "\x1b[0m";
  const GOLD = "\x1b[0;33m";
  const GREEN = "\x1b[0;32m";
  const WHITE = "\x1b[1;37m";
  const CYAN = "\x1b[0;36m";

  const colored = body.map((line) => {
    if (/^(Equip:|Use:|Chance on hit:|Set:|\(\d+\)\s*Set:)/i.test(line)) return `${GREEN}${line}${RST}`;
    if (/^(Item Level|Sell Price:|")/i.test(line)) return `${GOLD}${line}${RST}`;
    if (/^(Binds |Unique|Requires |Durability |Classes:|Races:)/i.test(line)) return `${CYAN}${line}${RST}`;
    return `${WHITE}${line}${RST}`;
  });

  const joined = colored.join("\n").slice(0, 1800);
  return "```ansi\n" + joined + "\n```";
}

function cacheSet(key, value, ttlMs) {
  if (tooltipCache.has(key)) tooltipCache.delete(key);
  tooltipCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (tooltipCache.size > MAX_CACHE_ENTRIES) {
    const oldest = tooltipCache.keys().next().value;
    tooltipCache.delete(oldest);
  }
}

async function fetchWowheadRaw(type, id, fetchImpl = fetch) {
  const key = `${type}:${id}`;
  const cached = tooltipCache.get(key);
  if (cached) {
    if (Date.now() < cached.expiresAt) {
      return cached.value;
    }
    tooltipCache.delete(key);
  }

  if (inflight.has(key)) {
    return inflight.get(key);
  }

  const p = (async () => {
    const url = `https://nether.wowhead.com/tooltip/${type}/${id}?dataEnv=${WOWHEAD_DATA_ENV}&locale=0`;
    try {
      const res = await fetchImpl(url, {
        headers: { "User-Agent": "OracleForeverBot/1.0" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status === 404) {
        cacheSet(key, null, NEGATIVE_TTL_MS);
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || !data.name) return null;
      cacheSet(key, data, CACHE_TTL_MS);
      return data;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}

function buildEmbedObject(type, id, data) {
  const title = data.name;
  const url = `https://www.wowhead.com/forever/${type}=${id}`;
  const color = type === "spell" ? SPELL_COLOR : QUALITY_COLORS[data.quality] ?? 0x0070dd;
  const description = formatAnsiTooltip(data.tooltip, title);
  const label = type === "spell" ? "Spell" : "Item";

  const embed = {
    title,
    url,
    color,
    footer: { text: `WoW Forever • ${label} #${id} • Live Wowhead Tooltip` },
  };
  if (description) embed.description = description;
  if (data.icon) {
    embed.thumbnail = { url: `https://wow.zamimg.com/images/wow/icons/large/${data.icon}.jpg` };
  }
  return embed;
}

async function buildTooltipEmbeds(text, options = {}) {
  if (process.env.ORACLE_TOOLTIP_EMBEDS === "0") {
    return { text, embeds: [] };
  }
  const links = extractWowheadLinks(text, options.maxEmbeds || MAX_EMBEDS);
  if (!links.length) return { text, embeds: [] };

  const fetchImpl = options.fetchImpl || fetch;
  const results = await Promise.all(links.map((l) => fetchWowheadRaw(l.type, l.id, fetchImpl)));
  const embeds = [];
  for (let i = 0; i < links.length; i++) {
    if (results[i]) {
      embeds.push(buildEmbedObject(links[i].type, links[i].id, results[i]));
    }
  }
  if (!embeds.length) return { text, embeds: [] };
  return {
    text: suppressWowheadUrls(text),
    embeds,
  };
}

function clearTooltipCache() {
  tooltipCache.clear();
  inflight.clear();
}

module.exports = {
  QUALITY_COLORS,
  extractWowheadLinks,
  suppressWowheadUrls,
  formatAnsiTooltip,
  buildTooltipEmbeds,
  clearTooltipCache,
};
