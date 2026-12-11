require("dotenv").config();
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
} = require("discord.js");

const PERSONAS = JSON.parse(
  fs.readFileSync(path.join(__dirname, "personas.json"), "utf8")
);

function findPersona(input) {
  if (!input) return null;
  const norm = input.toLowerCase().replace(/[\s_-]+/g, "");
  return (
    PERSONAS.find(
      (p) =>
        p.short === norm ||
        p.name.toLowerCase().replace(/[\s_-]+/g, "") === norm ||
        p.aliases.includes(norm)
    ) || { short: input, name: input, emoji: "🎭", prompt: `Respond in the persona/voice of "${input}".` }
  );
}

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const TARGET_CHANNEL = (process.env.DISCORD_CHANNEL_NAME || "ai").toLowerCase();
const LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN;
const PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID;

if (!TOKEN) {
  console.error("Missing DISCORD_BOT_TOKEN in .env");
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

async function callAntigravity(method, body) {
  if (!LS_ADDRESS || !CSRF_TOKEN) {
    throw new Error("ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set in environment.");
  }
  const res = await fetch(`http://${LS_ADDRESS}/product.v1.ConversationService/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": CSRF_TOKEN,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Antigravity ${method} failed (${res.status}): ${txt}`);
  }
  return res.json();
}

const DISCORD_AGENTS_MD = fs.existsSync(path.join(__dirname, "AGENTS.md"))
  ? fs.readFileSync(path.join(__dirname, "AGENTS.md"), "utf8").trim()
  : "";

async function askAntigravity(userPrompt, authorTag, personaInput) {
  const pObj = findPersona(personaInput);
  const personaLine = pObj ? `PERSONA (${pObj.name}): ${pObj.prompt}` : null;

  const scopedPrompt = [
    DISCORD_AGENTS_MD,
    personaLine,
    `[Discord user ${authorTag} asks]: ${userPrompt}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const payload = {
    title: `Oracle (${authorTag}): ${userPrompt.slice(0, 40)}`,
    model: "flash",
    tags: ["discord", "oracle"],
    prompt: [{ text: scopedPrompt }],
  };
  if (PROJECT_ID) payload.projectId = PROJECT_ID;

  const created = await callAntigravity("CreateConversation", payload);
  const convId = created.conversationId || created.id || created.conversation?.id || created.conversation?.conversationId;
  if (!convId) {
    console.error("CreateConversation response:", JSON.stringify(created));
    return "Started conversation, but no conversationId was returned.";
  }

  // Poll up to 5 minutes for the turn to complete
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const res = await callAntigravity("GetConversation", { conversationId: convId });
    const runState = res.state?.runState || res.runState;
    if (runState === "RUN_STATE_IDLE") {
      const transcriptPath = path.join(
        os.homedir(),
        ".gemini",
        "antigravity",
        "brain",
        convId,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      if (fs.existsSync(transcriptPath)) {
        const lines = fs.readFileSync(transcriptPath, "utf8").trim().split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const entry = JSON.parse(lines[i]);
            if (entry.type !== "user" && entry.role !== "user" && typeof entry.content === "string" && entry.content.trim()) {
              return entry.content.trim();
            }
          } catch {}
        }
      }
      return res.state?.summary || "Completed, but no text response was found in transcript.";
    }
  }
  return "Timed out waiting for Antigravity to finish.";
}

function splitMessage(text, max = 1900) {
  const chunks = [];
  let rest = String(text);
  while (rest.length > 0) {
    chunks.push(rest.slice(0, max));
    rest = rest.slice(max);
  }
  return chunks;
}

client.once("ready", async () => {
  console.log(`Oracle is online as ${client.user.tag} (listening in #${TARGET_CHANNEL})`);
  try {
    const rest = new REST({ version: "10" }).setToken(TOKEN);
    await rest.put(Routes.applicationCommands(client.user.id), { body: [] });
    for (const guild of client.guilds.cache.values()) {
      await rest.put(Routes.applicationGuildCommands(client.user.id, guild.id), { body: [] });
    }
    console.log("Cleared /oracle slash commands");
  } catch (err) {
    console.error("Failed to clear slash commands:", err.message);
  }
});

const WORKING_LINES = [
  "🪓 *Zug zug.* (Oracle is on it...)",
  "🪓 *Work, work.* (Oracle is looking into that...)",
  "🪓 *Something need doing?* (Oracle is checking...)",
  "🪓 *Me not that kind of orc!* (Oracle is on it...)",
  "🪓 *Poke, poke, poke... is that all you do?* (Oracle is checking...)",
  "⚒️ *Ready to work!* (Oracle is pulling the data...)",
  "⚒️ *Yes, milord?* (Oracle is on it...)",
  "⚒️ *Off I go then!* (Oracle is checking...)",
  "⚒️ *More work?* (Oracle is looking into that...)",
  "⚒️ *Right-o.* (Oracle is on it...)",
  "⚒️ *Help! Help! I'm being repressed!* (Oracle is checking...)",
  "⚒️ *You're the king? Well I didn't vote for you.* (Oracle is on it...)",
  "✨ *(Wisp chimes softly...)* (Oracle is gathering intel...)",
  "✨ *(Wisp detonates in annoyance...)* (Oracle is checking...)",
  "🧟 *Must... check logs...* (Oracle is on it...)",
  "🧟 *I'm not a morning person...* (Oracle is looking into that...)",
  "🔧 *SCV good to go, sir!* (Oracle is on it...)",
  "🔧 *Orders received!* (Oracle is checking...)",
  "🔧 *Ah! You scared me!* (Oracle is looking into that...)",
  "🔧 *Stop poking me!* (Oracle is pulling the data...)",
  "🔧 *Are you gonna give me orders, or just keep clicking on me?* (Oracle is on it...)",
  "🪲 *(Drone chitters...)* (Oracle is pulling the data...)",
  "🪲 *For the Swarm!* (Oracle is checking...)",
  "🪲 *(Angry Zerg noises...)* (Oracle is on it...)",
  "💠 *(Probe warps in...)* (Oracle is gathering intel...)",
  "💠 *(Beeps angrily in Protoss...)* (Oracle is checking...)",
];

client.on("messageCreate", async (message) => {
  if (message.author.bot) return;

  const isMentioned = message.mentions.has(client.user);
  const startsWithCmd = /^!(oracle|ping)\b/i.test(message.content.trim());
  if (!isMentioned && !startsWithCmd) return;

  let content = message.content
    .replace(new RegExp(`<@!?${client.user.id}>`, "g"), "")
    .replace(/^!oracle\b/i, "")
    .trim();
  if (!content) return;

  if (/^-info\b/i.test(content)) {
    const lines = PERSONAS.map((p) => `• \`${p.short}\` = ${p.emoji ? p.emoji + " " : ""}**${p.name}**`).join("\n");
    const msg = `**Oracle Personas (${PERSONAS.length}):**\n${lines}\n\n**Usage:** \`@Oracle -p <shorthand or full name> <question>\` (or \`@Oracle -<shorthand> <question>\`)`;
    try {
      for (const chunk of splitMessage(msg)) {
        await message.author.send(chunk);
      }
      await message.reply("📬 Sent you a DM with the Oracle personas list!");
    } catch {
      for (const chunk of splitMessage(msg)) {
        await message.reply(chunk);
      }
    }
    return;
  }

  let persona = null;
  const pFlagMatch = content.match(/^-p\s+("([^"]+)"|'([^']+)'|(\S+))\s+([\s\S]+)$/i);
  if (pFlagMatch) {
    persona = pFlagMatch[2] || pFlagMatch[3] || pFlagMatch[4];
    content = pFlagMatch[5].trim();
  } else {
    const flagMatch = content.match(/^-([a-z0-9_-]+)\s+([\s\S]+)$/i);
    if (flagMatch) {
      persona = flagMatch[1];
      content = flagMatch[2].trim();
    }
  }

  if (content.toLowerCase() === "!ping") {
    await message.reply("Pong! Oracle is online.");
    return;
  }

  try {
    const pObj = findPersona(persona);
    const defaultWorking = WORKING_LINES[Math.floor(Math.random() * WORKING_LINES.length)];
    const workingText = pObj
      ? `${pObj.emoji ? pObj.emoji + " " : ""}**${pObj.name}**\n${pObj.working || defaultWorking}`
      : defaultWorking;
    const statusMsg = await message.reply(workingText);
    await message.channel.sendTyping();
    let reply = await askAntigravity(content, message.author.tag, persona);
    if (pObj) {
      reply = `${pObj.emoji ? pObj.emoji + " " : ""}**${pObj.name}**\n${reply}`;
    }
    const chunks = splitMessage(reply);
    await statusMsg.edit(chunks[0]);
    for (let i = 1; i < chunks.length; i++) {
      await message.reply(chunks[i]);
    }
  } catch (err) {
    console.error("Error handling message:", err);
    await message.reply(`Error: ${err.message}`);
  }
});

// Local HTTP endpoint for outbound notifications (antigravity / scripts -> Discord)
const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/post") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      try {
        const { channel = TARGET_CHANNEL, content } = JSON.parse(body || "{}");
        const ch = client.channels.cache.find((c) => c.name?.toLowerCase() === channel.toLowerCase() && c.isTextBased());
        if (!ch) {
          res.writeHead(404);
          return res.end("Channel not found");
        }
        for (const chunk of splitMessage(content || "")) {
          await ch.send(chunk);
        }
        res.writeHead(200);
        res.end("OK");
      } catch (e) {
        res.writeHead(400);
        res.end(e.message);
      }
    });
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});

server.listen(3847, "127.0.0.1", () => {
  console.log("Outbound webhook bridge listening on http://127.0.0.1:3847/post");
});

client.login(TOKEN);
