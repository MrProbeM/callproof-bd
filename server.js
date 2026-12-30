// CallProof BD pilot — zero-dependency Node server.
//
// Workspaces + staff invites (tokens stored sha256-hashed, shown once):
//   POST /api/workspaces  {name}                      -> {workspaceId, adminToken, name}
//   POST /api/invites     (admin token) {staffName}   -> {code, staffName}   (single-use)
//   POST /api/join        {code}                      -> {staffToken, workspaceId, staffName}
//   POST /api/calls       (staff token) {device, officeAccount, calls:[...]}
//   GET  /api/calls       (admin or staff token)      -> this workspace's calls only
//   GET  /api/staff       (admin or staff token)      -> this workspace's staff only
//   GET  /api/me          (admin or staff token)      -> {role, workspaceId, workspaceName, staffName?}
//   POST /api/settings    (admin token) {telegramBotToken, telegramChatId}
//   GET  /api/settings    (admin token)               -> {telegramConfigured} (token never echoed)
//   GET  /                                            -> dashboard (index.html)
//
// Telegram missed-call alert: per-workspace bot token + chat id live only in
// data.json on the server. Unconfigured = skip silently. Set
// TELEGRAM_DRY_RUN=1 to log the would-send message instead of sending.
// Only fresh (deduped) missed calls from the last 24h alert, so a first
// history sync does not flood the manager.
//
// Run: node server.js   (port 8787, override with PORT; data file override
// with DATA_FILE). Pilot hosting must add HTTPS in front of this server.
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { dedupeBatch } = require("./tests/logic.js");

const INDEX = path.join(__dirname, "index.html");
const ALERT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ALERT_MAX_PER_BATCH = 10;

const sha256 = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const newToken = prefix => prefix + crypto.randomBytes(24).toString("hex");
const newId = prefix => prefix + crypto.randomBytes(8).toString("hex");

function newInviteCode() {
  // 8 chars, no look-alikes (0/O, 1/I/L) — staff type this by hand.
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  let code = "";
  for (const b of bytes) code += alphabet[b % alphabet.length];
  return code.slice(0, 4) + "-" + code.slice(4);
}
const normalizeCode = c => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

function telegramMessage(staffName, call) {
  const when = new Date(Number(call.timestamp) || Date.now()).toLocaleString("en-GB", {
    timeZone: "Asia/Dhaka", day: "2-digit", month: "short",
    hour: "2-digit", minute: "2-digit", hour12: true
  });
  return "🔴 Missed call — CallProof BD\n"
    + "Staff: " + staffName + "\n"
    + "Number: " + (call.number || "unknown") + (call.name ? " (" + call.name + ")" : "") + "\n"
    + "Time: " + when + " (Dhaka)\n"
    + "Callback korun / please call back.";
}

function emptyDb() { return { workspaces: {} }; }

function createServer(opts = {}) {
  const dataFile = opts.dataFile || process.env.DATA_FILE || path.join(__dirname, "data.json");
  const dryRun = opts.telegramDryRun != null
    ? !!opts.telegramDryRun : process.env.TELEGRAM_DRY_RUN === "1";
  const log = opts.log || console.log;

  function load() {
    try {
      const db = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      if (db && db.workspaces) return db;
      return emptyDb(); // v0 data.json ({keys, calls}) has no workspaces: start fresh
    } catch { return emptyDb(); }
  }
  function save(db) { fs.writeFileSync(dataFile, JSON.stringify(db, null, 2)); }

  // Bearer token -> {workspace, role: "admin"|"staff", staff?} or null.
  function authenticate(db, req) {
    const header = req.headers.authorization || "";
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m) return null;
    const hash = sha256(m[1].trim());
    for (const ws of Object.values(db.workspaces)) {
      if (ws.adminTokenHash === hash) return { workspace: ws, role: "admin" };
      for (const staff of Object.values(ws.staff || {})) {
        if (staff.tokenHash === hash) return { workspace: ws, role: "staff", staff };
      }
    }
    return null;
  }

  function sendTelegram(ws, staffName, call) {
    const settings = ws.settings || {};
    if (!settings.telegramBotToken || !settings.telegramChatId) return; // unconfigured: silent
    const text = telegramMessage(staffName, call);
    if (dryRun) {
      log(`[telegram dry-run] would send to chat ${settings.telegramChatId}: `
        + text.replace(/\n/g, " | "));
      return;
    }
    const body = JSON.stringify({ chat_id: settings.telegramChatId, text });
    const req = https.request({
      hostname: "api.telegram.org",
      path: "/bot" + settings.telegramBotToken + "/sendMessage",
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      timeout: 8000
    }, res => {
      res.resume();
      if (res.statusCode < 200 || res.statusCode >= 300)
        log(`telegram send failed: HTTP ${res.statusCode} (workspace ${ws.id})`);
    });
    req.on("error", e => log(`telegram send failed: ${e.message} (workspace ${ws.id})`));
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(body);
  }

  const server = http.createServer((req, res) => {
    const send = (code, type, body) => {
      res.writeHead(code, {
        "Content-Type": type,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
      });
      res.end(body);
    };
    const sendJson = (code, obj) => send(code, "application/json", JSON.stringify(obj));
    if (req.method === "OPTIONS") return send(204, "text/plain", "");

    const url = (req.url || "/").split("?")[0];

    if (req.method === "GET" && (url === "/" || url === "/index.html")) {
      try { return send(200, "text/html; charset=utf-8", fs.readFileSync(INDEX)); }
      catch { return send(500, "text/plain", "index.html missing"); }
    }

    const readBody = cb => {
      let body = "";
      req.on("data", chunk => { body += chunk; if (body.length > 5e6) req.destroy(); });
      req.on("end", () => {
        if (!body) return cb({});
        try { cb(JSON.parse(body)); }
        catch { sendJson(400, { error: "JSON parse hoy nai / invalid JSON" }); }
      });
    };

    if (req.method === "POST" && url === "/api/workspaces") {
      return readBody(data => {
        const name = String(data.name || "").trim();
        if (!name) return sendJson(400, { error: "name lagbe / workspace name required" });
        const db = load();
        const adminToken = newToken("adm_");
        const ws = {
          id: newId("ws_"), name, createdAt: Date.now(),
          adminTokenHash: sha256(adminToken),
          settings: {}, staff: {}, invites: {}, keys: [], calls: []
        };
        db.workspaces[ws.id] = ws;
        save(db);
        log(`workspace created id=${ws.id} name=${name}`);
        sendJson(201, { workspaceId: ws.id, adminToken, name });
      });
    }

    if (req.method === "POST" && url === "/api/join") {
      return readBody(data => {
        const code = normalizeCode(data.code);
        if (!code) return sendJson(400, { error: "code lagbe / invite code required" });
        const db = load();
        const hash = sha256(code);
        for (const ws of Object.values(db.workspaces)) {
          const invite = (ws.invites || {})[hash];
          if (!invite) continue;
          if (invite.usedAt) return sendJson(410, { error: "code already used / code ta agei use hoyeche" });
          invite.usedAt = Date.now();
          const staffToken = newToken("stf_");
          const staff = {
            id: newId("st_"), name: invite.staffName,
            tokenHash: sha256(staffToken), createdAt: Date.now()
          };
          ws.staff[staff.id] = staff;
          save(db);
          log(`staff joined workspace=${ws.id} staff=${staff.name}`);
          return sendJson(200, { staffToken, workspaceId: ws.id, staffName: staff.name });
        }
        sendJson(404, { error: "code pawa jay nai / invite code not found" });
      });
    }

    // Everything below needs a valid token.
    const db = load();
    const auth = authenticate(db, req);
    const needAuth = roles => {
      if (!auth) { sendJson(401, { error: "token nai ba bhul / missing or invalid token" }); return false; }
      if (roles && !roles.includes(auth.role)) {
        sendJson(403, { error: "ei token diye hobe na / this token cannot do that" }); return false;
      }
      return true;
    };

    if (req.method === "POST" && url === "/api/invites") {
      if (!needAuth(["admin"])) return;
      return readBody(data => {
        const staffName = String(data.staffName || "").trim();
        if (!staffName) return sendJson(400, { error: "staffName lagbe / staff name required" });
        const code = newInviteCode();
        auth.workspace.invites[sha256(normalizeCode(code))] =
          { staffName, createdAt: Date.now(), usedAt: null };
        save(db);
        sendJson(201, { code, staffName });
      });
    }

    if (req.method === "GET" && url === "/api/me") {
      if (!needAuth()) return;
      return sendJson(200, {
        role: auth.role, workspaceId: auth.workspace.id,
        workspaceName: auth.workspace.name,
        staffName: auth.staff ? auth.staff.name : null
      });
    }

    if (req.method === "GET" && url === "/api/calls") {
      if (!needAuth()) return;
      const calls = [...auth.workspace.calls].sort((a, b) => b.timestamp - a.timestamp);
      return sendJson(200, calls);
    }

    if (req.method === "GET" && url === "/api/staff") {
      if (!needAuth()) return;
      const ws = auth.workspace;
      const list = Object.values(ws.staff).map(s => {
        const mine = ws.calls.filter(c => c.staffId === s.id);
        return {
          id: s.id, name: s.name, createdAt: s.createdAt,
          callCount: mine.length,
          missed: mine.filter(c => c.type === "missed").length,
          lastCallAt: mine.length ? Math.max(...mine.map(c => c.timestamp)) : null
        };
      }).sort((a, b) => a.name.localeCompare(b.name));
      return sendJson(200, list);
    }

    if (req.method === "GET" && url === "/api/settings") {
      if (!needAuth(["admin"])) return;
      const s = auth.workspace.settings || {};
      return sendJson(200, { telegramConfigured: !!(s.telegramBotToken && s.telegramChatId) });
    }

    if (req.method === "POST" && url === "/api/settings") {
      if (!needAuth(["admin"])) return;
      return readBody(data => {
        const ws = auth.workspace;
        ws.settings = ws.settings || {};
        if (data.telegramBotToken != null)
          ws.settings.telegramBotToken = String(data.telegramBotToken).trim();
        if (data.telegramChatId != null)
          ws.settings.telegramChatId = String(data.telegramChatId).trim();
        save(db);
        // Never echo the bot token back.
        sendJson(200, {
          ok: true,
          telegramConfigured: !!(ws.settings.telegramBotToken && ws.settings.telegramChatId)
        });
      });
    }

    if (req.method === "POST" && url === "/api/calls") {
      if (!needAuth(["staff"])) return;
      return readBody(data => {
        const calls = Array.isArray(data) ? data : data.calls;
        if (!Array.isArray(calls))
          return sendJson(400, { error: "calls array lagbe / calls array required" });
        const ws = auth.workspace;
        const device = String(data.device || "unknown");
        const keys = new Set(ws.keys);
        // Dedupe is per workspace: key includes the staff id, and keys live
        // inside this workspace only, so another business never collides.
        const fresh = dedupeBatch(keys, auth.staff.id, calls);
        const stored = fresh.map(c => ({
          number: String(c.number || ""), name: c.name || "",
          type: c.type || "other", timestamp: Number(c.timestamp) || 0,
          durationSec: Number(c.durationSec) || 0, account: c.account || "",
          staff: auth.staff.name, staffId: auth.staff.id, device
        }));
        for (const c of stored) ws.calls.push(c);
        ws.keys = [...keys];
        save(db);
        log(`POST /api/calls workspace=${ws.id} staff=${auth.staff.name} `
          + `received=${calls.length} new=${stored.length} total=${ws.calls.length}`);
        const now = Date.now();
        stored
          .filter(c => c.type === "missed" && now - c.timestamp <= ALERT_MAX_AGE_MS)
          .slice(0, ALERT_MAX_PER_BATCH)
          .forEach(c => sendTelegram(ws, auth.staff.name, c));
        sendJson(200, { received: calls.length, added: stored.length, total: ws.calls.length });
      });
    }

    send(404, "text/plain", "not found");
  });

  return server;
}

if (require.main === module) {
  const PORT = process.env.PORT || 8787;
  createServer().listen(PORT, () => console.log(`CallProof BD server: http://localhost:${PORT}`));
}

module.exports = { createServer, sha256, normalizeCode, telegramMessage };
