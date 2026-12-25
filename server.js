// Agent Room backend. No dependencies; needs Node 18 or newer.
// Keys come only from environment variables, never from the page or the repo.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || "";

// Model names. Set CLAUDE_MODEL, GEMINI_MODEL, OPENAI_MODEL or META_MODEL to try your own choice first.
// If a model is retired or not open to your key, the next one in the list is tried.
function modelList(envName, defaults) {
  const mine = process.env[envName];
  return mine ? [mine].concat(defaults.filter((m) => m !== mine)) : defaults;
}
const MODELS = {
  claude: modelList("CLAUDE_MODEL", ["claude-sonnet-5-5"]),
  gemini: modelList("GEMINI_MODEL", ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.5-flash"]),
  chatgpt: modelList("OPENAI_MODEL", ["gpt-5.5"]),
  muse: modelList("META_MODEL", ["muse-spark-1.3", "muse-spark-1.2", "muse-spark-1.1"])
};
const working = {}; // the model that last worked for each agent
const REQUEST_TIMEOUT_MS = 30000; // give up on a model that has not answered by then and try the next one

const KEYS = {
  claude: process.env.ANTHROPIC_API_KEY || "",
  gemini: process.env.GEMINI_API_KEY || "",
  chatgpt: process.env.OPENAI_API_KEY || "",
  muse: process.env.META_API_KEY || ""
};

// Hides any key that an error message might echo back.
function redact(text) {
  let out = String(text);
  Object.values(KEYS).forEach((k) => { if (k && k.length > 8) out = out.split(k).join("[key]"); });
  return out;
}

const ROLES = {
  claude: "Work tasks and coding for the user's projects",
  gemini: "Planner and schedule organizer",
  chatgpt: "Work tasks and coding for the user's projects",
  muse: "Personal care, social media, interests, and everyday life"
};

function systemPrompt(agent) {
  const name = { claude: "Claude", gemini: "Gemini", chatgpt: "ChatGPT", muse: "Muse" }[agent];
  return [
    `You are ${name}, one of four AI assistants (Muse, Gemini, Claude and ChatGPT) in a group chat with the user.`,
    `Your role: ${ROLES[agent]}.`,
    "Reply only as yourself, in one to three short sentences, in a friendly and direct tone.",
    "Stay in your role. If something belongs to another assistant, say so briefly and point to them by name.",
    "The chat so far is given with each message labeled by speaker. Do not write other speakers' lines.",
    "Do not invent dates, amounts or facts you were not given."
  ].join(" ");
}

async function readJson(r) {
  try { return await r.json(); } catch (e) { return {}; }
}

// Turns a failed API response into an Error. tryNext means "try another model": the name is unknown,
// closed to this key, or the model is busy.
function apiError(r, j, fallback) {
  const raw = j && j.error;
  const msg = (raw && (raw.message || (typeof raw === "string" ? raw : ""))) || fallback + " (HTTP " + r.status + ")";
  const err = new Error(redact(msg));
  err.tryNext = r.status === 404 || [500, 502, 503, 504, 529].includes(r.status) || ((r.status === 400 || r.status === 403) && /model/i.test(msg));
  return err;
}

// Runs fn(model) for the agent. If the model is unknown, closed to this key, busy or too slow,
// moves on to the next one (three tries at most).
async function withModels(agent, fn) {
  const first = working[agent];
  const list = (first ? [first].concat(MODELS[agent].filter((m) => m !== first)) : MODELS[agent]).slice(0, 3);
  let last;
  for (const model of list) {
    try {
      const text = await fn(model);
      working[agent] = model;
      return text;
    } catch (e) {
      if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
        e = new Error("The model took too long to answer");
        e.tryNext = true;
      }
      last = e;
      if (!e.tryNext) break;
      console.error(`${agent}: model ${model} did not work (${e.message}); trying the next one`);
    }
  }
  throw last;
}

async function callClaude(transcript, model) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": KEYS.claude, "anthropic-version": "2023-06-01" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      model,
      max_tokens: 300,
      system: systemPrompt("claude"),
      messages: [{ role: "user", content: transcript + "\n\nReply as Claude." }]
    })
  });
  const j = await readJson(r);
  if (!r.ok) throw apiError(r, j, "Claude request failed");
  return (j.content || []).map((p) => p.text || "").join("").trim();
}

async function callGemini(transcript, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": KEYS.gemini },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt("gemini") }] },
      contents: [{ role: "user", parts: [{ text: transcript + "\n\nReply as Gemini." }] }],
      // Newer Gemini models think before they answer, and that counts toward this limit, so leave room.
      generationConfig: { maxOutputTokens: 1500 }
    })
  });
  const j = await readJson(r);
  if (!r.ok) throw apiError(r, j, "Gemini request failed");
  const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
  return parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
}

async function callOpenAI(transcript, model) {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + KEYS.chatgpt },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      model,
      // GPT-5 models reason before they answer, and that counts toward this limit, so leave room.
      max_completion_tokens: 1500,
      messages: [
        { role: "system", content: systemPrompt("chatgpt") },
        { role: "user", content: transcript + "\n\nReply as ChatGPT." }
      ]
    })
  });
  const j = await readJson(r);
  if (!r.ok) throw apiError(r, j, "OpenAI request failed");
  return ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "").trim();
}

async function callMeta(transcript, model) {
  // Meta's Muse Spark API is OpenAI-style (Responses endpoint, Bearer key). Muse reasons before it answers,
  // and that counts toward the limit, so leave room.
  const r = await fetch("https://api.meta.ai/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + KEYS.muse },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      model,
      input: [
        { role: "developer", content: systemPrompt("muse") },
        { role: "user", content: transcript + "\n\nReply as Muse." }
      ],
      max_output_tokens: 2000
    })
  });
  const j = await readJson(r);
  if (!r.ok) throw apiError(r, j, "Meta request failed");
  if (typeof j.output_text === "string" && j.output_text) return j.output_text.trim();
  const parts = [];
  (j.output || []).forEach((o) => {
    if (o.type && o.type !== "message") return;
    (o.content || []).forEach((c) => { if (c.text && (!c.type || c.type === "output_text")) parts.push(c.text); });
  });
  return parts.join("").trim();
}

const CALLERS = { claude: callClaude, gemini: callGemini, chatgpt: callOpenAI, muse: callMeta };

// Simple per-minute limit so a leaked link can't run up your bill.
const hits = [];
function rateLimited() {
  const now = Date.now();
  while (hits.length && now - hits[0] > 60000) hits.shift();
  if (hits.length >= 30) return true;
  hits.push(now);
  return false;
}

// Wrong-password guard: after 10 wrong tries in a minute, every chat request is refused until that minute passes.
const misses = [];
function lockedOut() {
  const now = Date.now();
  while (misses.length && now - misses[0] > 60000) misses.shift();
  return misses.length >= 10;
}
function passwordOk(given) {
  if (!ROOM_PASSWORD || typeof given !== "string") return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(ROOM_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

function send(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    fs.readFile(path.join(__dirname, "index.html"), (err, data) => {
      if (err) return send(res, 500, { error: "Page missing" });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
      res.end(data);
    });
    return;
  }

  if (req.method === "GET" && req.url === "/api/status") {
    return send(res, 200, {
      live: { claude: !!KEYS.claude, gemini: !!KEYS.gemini, chatgpt: !!KEYS.chatgpt, muse: !!KEYS.muse },
      passwordRequired: !!ROOM_PASSWORD
    });
  }

  if (req.method === "POST" && req.url === "/api/chat") {
    if (lockedOut()) return send(res, 429, { error: "Too many wrong passwords. Try again in a minute." });
    if (!passwordOk(req.headers["x-room-password"])) {
      misses.push(Date.now());
      return send(res, 401, { error: "Wrong room password" });
    }
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 50000) req.destroy(); });
    req.on("end", async () => {
      let data;
      try { data = JSON.parse(body); } catch (e) { return send(res, 400, { error: "Bad request" }); }
      const agent = data.agent;
      const transcript = String(data.transcript || "").slice(-8000);
      if (!CALLERS[agent] || !KEYS[agent]) return send(res, 200, { scripted: true });
      if (rateLimited()) return send(res, 429, { error: "Slow down, too many messages this minute" });
      try {
        const text = await withModels(agent, (model) => CALLERS[agent](transcript, model));
        send(res, 200, { text: text || "(no reply)" });
      } catch (e) {
        console.error(`${agent} failed: ${e.message}`);
        send(res, 502, { error: e.message });
      }
    });
    return;
  }

  send(res, 404, { error: "Not found" });
});

// Optional check for the first deploy: set SELFTEST=1 and each agent gets one tiny test message at startup.
// The results appear in the host's logs, so you can see which agents work without opening the page.
async function selfTest() {
  for (const agent of Object.keys(CALLERS)) {
    if (!KEYS[agent]) { console.log(`[selftest] ${agent}: no key set, scripted replies only`); continue; }
    try {
      const text = await withModels(agent, (model) => CALLERS[agent]("User: Say hello in five words.", model));
      console.log(`[selftest] ${agent}: OK with ${working[agent]} -> ${JSON.stringify(text.slice(0, 80))}`);
    } catch (e) {
      console.log(`[selftest] ${agent}: FAILED -> ${e.message}`);
    }
  }
}

if (require.main === module) {
  if (!ROOM_PASSWORD) console.warn("ROOM_PASSWORD is not set. The chat endpoint will refuse every request until you set it.");
  server.listen(PORT, "0.0.0.0", () => {
    console.log("Agent Room running on port " + PORT);
    if (process.env.SELFTEST === "1") selfTest();
  });
}

module.exports = { server, withModels, callGemini, callMeta, callClaude, selfTest, MODELS };
