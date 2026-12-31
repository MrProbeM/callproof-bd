// CallProof BD pilot — zero-dependency Node server.
//
// Workspaces + staff invites (tokens stored sha256-hashed, shown once):
//   POST /api/workspaces  {name}                      -> {workspaceId, adminToken, name}
//   POST /api/invites     (admin token) {staffName}   -> {code, staffName}   (single-use)
//   POST /api/join        {code}                      -> {staffToken, workspaceId, staffName}
//   POST /api/calls       (staff token) {device, officeAccount, calls:[...]}
//                         -> {received, added, total, blacklisted:[numbers], blacklistedCount}
//   GET  /api/calls       (admin or staff token)      -> this workspace's calls only
//   GET  /api/staff       (admin or staff token)      -> this workspace's staff only
//   GET  /api/me          (admin or staff token)      -> {role, workspaceId, workspaceName, staffName?}
//   POST /api/settings    (admin token) {telegramBotToken, telegramChatId, whatsappAutoReplyEnabled?}
//   GET  /api/settings    (admin token)               -> {telegramConfigured, ...} (token never echoed)
//   GET  /                                            -> dashboard (index.html)
//
// Workspace-scoped business APIs (admin or staff token unless noted; an API
// key acts like staff for reads/writes but can never do admin-only actions):
//   Contacts:   POST/GET /api/contacts (?q= search), GET/PUT/PATCH/DELETE /api/contacts/:id
//               GET /api/contacts/lookup?phone=  (also /api/caller-id?phone=)
//   Deals:      POST/GET /api/deals (?stage=), GET/PUT/PATCH/DELETE /api/deals/:id,
//               POST /api/deals/:id/move {stage}
//   Finance:    POST/GET /api/finance (?type=expense|income), GET /api/finance/summary,
//               GET/PUT/PATCH/DELETE /api/finance/:id
//   Reminders:  POST/GET /api/reminders (?status=pending|done), GET/PUT/PATCH/DELETE /api/reminders/:id,
//               POST /api/reminders/:id/done | /undone
//   Field:      POST/GET /api/field-updates (note, optional photoBase64 <=300KB decoded,
//               optional lat/lng; list omits photo), GET/DELETE /api/field-updates/:id
//   Blacklist:  POST/GET /api/blacklist, DELETE /api/blacklist/:id | ?phone=
//   Campaigns:  POST /api/campaigns (admin), GET list/detail, POST /api/campaigns/:id/queue
//               (admin), DELETE (admin). SIMULATED only — no real SMS/WhatsApp is sent.
//   WhatsApp:   GET/POST /api/whatsapp/conversations, GET /api/whatsapp/conversations/:id,
//               POST /api/whatsapp/conversations/:id/messages {text, direction?}
//               GET/POST /api/whatsapp/settings {autoReplyEnabled} (admin write).
//               SIMULATOR only — replies are stored, never sent to WhatsApp;
//               rule-based auto-reply answers inbound messages when enabled.
//   Audit:      GET /api/audit (admin), GET /api/deletions (admin, deleted-record log)
//   Org:        GET /api/org, POST/DELETE /api/org/:kind[/:id] (admin write;
//               kind=departments|branches|assignments|holidays),
//               PUT /api/org/office-hours (admin), GET/PUT /api/org/settings (admin write)
//   API keys:   POST/GET /api/api-keys (admin; key shown once, sha256 at rest),
//               DELETE /api/api-keys/:id (admin)
//   Webhooks:   POST/GET/DELETE /api/webhooks (admin; {url, secret?}, secret never echoed),
//               POST /api/webhooks/test (admin). Fires best-effort on fresh missed
//               calls, HMAC-signed when a secret is set. WEBHOOK_DRY_RUN=1 logs only.
//
// Telegram missed-call alert: per-workspace bot token + chat id live only in
// data.json on the server. Unconfigured = skip silently. Set
// TELEGRAM_DRY_RUN=1 to log the would-send message instead of sending.
// Only fresh (deduped) missed calls from the last 24h alert, so a first
// history sync does not flood the manager. Webhooks follow the same rule.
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
const PHOTO_MAX_BYTES = 300 * 1024;
const DEAL_STAGES = ["lead", "qualified", "proposal", "negotiation", "won", "lost"];
const ORG_KINDS = {
  departments: "dept_", branches: "br_", assignments: "asg_", holidays: "hol_"
};

const sha256 = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const newToken = prefix => prefix + crypto.randomBytes(24).toString("hex");
const newId = prefix => prefix + crypto.randomBytes(8).toString("hex");
const str = (v, max = 500) => String(v == null ? "" : v).trim().slice(0, max);

// BD-friendly phone normalisation: +8801XXXXXXXXX / 8801XXXXXXXXX / 01XXXXXXXXX
// all collapse to 01XXXXXXXXX so caller-ID and blacklist matching just work.
function normalizePhone(p) {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("880")) d = "0" + d.slice(3);
  return d;
}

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

// Rule-based WhatsApp simulator auto-reply (honest label: keyword rules,
// no trained ML/LLM). Returns a reply string for an inbound message.
function autoReplyText(text) {
  const t = String(text || "").toLowerCase();
  if (/\b(price|dam|daam|koto|cost|rate)\b/.test(t))
    return "Dhonnobad! Price jante chaile product-er naam likhun, amra janiye dibo. / "
      + "Thanks! Tell us the product name and we will share the price.";
  if (/\b(delivery|deliver|pathaben|pathao|shipping)\b/.test(t))
    return "Delivery Dhaka-te 1-2 din, Dhakar baire 2-4 din lage. / "
      + "Delivery takes 1-2 days in Dhaka, 2-4 days outside.";
  if (/\b(order|kinbo|kinte|buy|book)\b/.test(t))
    return "Order korte apnar naam, thikana ar phone number pathan. / "
      + "To order, please send your name, address and phone number.";
  if (/\b(hi|hello|assalamu|salam|hey)\b/.test(t))
    return "Assalamu alaikum! Ki bhabe sahajjo korte pari? / How can we help you?";
  return "Message peyechi, dhonnobad. Amader team shigroi reply dibe. / "
    + "Got your message, thanks. Our team will reply soon.";
}

function emptyDb() { return { workspaces: {} }; }

// Lazily add every collection so workspaces saved by older versions keep working.
function ensureWorkspace(ws) {
  ws.settings = ws.settings || {};
  ws.staff = ws.staff || {};
  ws.invites = ws.invites || {};
  ws.keys = ws.keys || [];
  ws.calls = ws.calls || [];
  for (const k of ["contacts", "deals", "finance", "reminders", "fieldUpdates",
    "blacklist", "campaigns", "conversations", "auditLog", "deletionLog", "apiKeys"])
    if (!Array.isArray(ws[k])) ws[k] = [];
  ws.org = ws.org || {};
  for (const k of Object.keys(ORG_KINDS)) if (!Array.isArray(ws.org[k])) ws.org[k] = [];
  ws.org.officeHours = ws.org.officeHours || {};
  ws.org.settings = ws.org.settings || {};
  ws.webhook = ws.webhook || null;
  return ws;
}

function createServer(opts = {}) {
  const dataFile = opts.dataFile || process.env.DATA_FILE || path.join(__dirname, "data.json");
  const dryRun = opts.telegramDryRun != null
    ? !!opts.telegramDryRun : process.env.TELEGRAM_DRY_RUN === "1";
  const webhookDryRun = opts.webhookDryRun != null
    ? !!opts.webhookDryRun : process.env.WEBHOOK_DRY_RUN === "1";
  const log = opts.log || console.log;

  function load() {
    try {
      const db = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      if (db && db.workspaces) {
        for (const ws of Object.values(db.workspaces)) ensureWorkspace(ws);
        return db;
      }
      return emptyDb(); // v0 data.json ({keys, calls}) has no workspaces: start fresh
    } catch { return emptyDb(); }
  }
  function save(db) { fs.writeFileSync(dataFile, JSON.stringify(db, null, 2)); }

  // Bearer token -> {workspace, role: "admin"|"staff"|"api", staff?, apiKey?} or null.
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
      for (const key of ws.apiKeys || []) {
        if (key.keyHash === hash) return { workspace: ws, role: "api", apiKey: key };
      }
    }
    return null;
  }

  function actorName(auth) {
    if (!auth) return "system";
    if (auth.staff) return auth.staff.name;
    if (auth.apiKey) return "api-key:" + auth.apiKey.name;
    return "admin";
  }

  // Audit/access log: key actions per workspace, admin-readable, capped.
  function audit(ws, auth, action, entity, entityId, detail) {
    ws.auditLog.push({
      id: newId("aud_"), at: Date.now(), actor: actorName(auth),
      role: auth ? auth.role : "system", action,
      entity: entity || null, entityId: entityId || null,
      detail: detail ? str(detail, 300) : null
    });
    if (ws.auditLog.length > 1000) ws.auditLog = ws.auditLog.slice(-1000);
  }

  function recordDeletion(ws, auth, entity, record) {
    const snapshot = { ...record };
    if (snapshot.photoBase64) { snapshot.hasPhoto = true; delete snapshot.photoBase64; }
    ws.deletionLog.push({
      id: newId("del_"), at: Date.now(), actor: actorName(auth),
      entity, entityId: record.id, snapshot
    });
    if (ws.deletionLog.length > 1000) ws.deletionLog = ws.deletionLog.slice(-1000);
    audit(ws, auth, entity + ".deleted", entity, record.id);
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

  // Best-effort webhook POST (missed calls + test ping). Never throws,
  // never blocks the API response; HMAC-signed when a secret is configured.
  function fireWebhook(ws, event, payload) {
    const hook = ws.webhook;
    if (!hook || !hook.url) return;
    try {
      const body = JSON.stringify({ event, workspaceId: ws.id, at: Date.now(), ...payload });
      if (webhookDryRun) {
        log(`[webhook dry-run] would POST ${event} to ${hook.url}: ${body}`);
        return;
      }
      const u = new URL(hook.url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return;
      const headers = {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        "X-CallProof-Event": event
      };
      if (hook.secret)
        headers["X-CallProof-Signature"] = "sha256="
          + crypto.createHmac("sha256", hook.secret).update(body).digest("hex");
      const lib = u.protocol === "https:" ? https : http;
      const req = lib.request(u, { method: "POST", headers, timeout: 5000 }, res => {
        res.resume();
        if (res.statusCode < 200 || res.statusCode >= 300)
          log(`webhook ${event} failed: HTTP ${res.statusCode} (workspace ${ws.id})`);
      });
      req.on("error", e => log(`webhook ${event} failed: ${e.message} (workspace ${ws.id})`));
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.end(body);
    } catch (e) {
      log(`webhook ${event} failed: ${e.message} (workspace ${ws.id})`);
    }
  }

  const server = http.createServer((req, res) => {
    const send = (code, type, body) => {
      res.writeHead(code, {
        "Content-Type": type,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS"
      });
      res.end(body);
    };
    const sendJson = (code, obj) => send(code, "application/json", JSON.stringify(obj));
    if (req.method === "OPTIONS") return send(204, "text/plain", "");

    const urlObj = new URL(req.url || "/", "http://localhost");
    const url = urlObj.pathname;
    const query = urlObj.searchParams;
    const seg = url.split("/").filter(Boolean); // ["api","contacts",":id",...]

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
        const ws = ensureWorkspace({
          id: newId("ws_"), name, createdAt: Date.now(),
          adminTokenHash: sha256(adminToken),
          settings: {}, staff: {}, invites: {}, keys: [], calls: []
        });
        audit(ws, { role: "admin" }, "workspace.created", "workspace", ws.id, name);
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
          audit(ws, { role: "staff", staff }, "staff.joined", "staff", staff.id, staff.name);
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
    const ws = auth ? auth.workspace : null;
    const needAuth = roles => {
      if (!auth) { sendJson(401, { error: "token nai ba bhul / missing or invalid token" }); return false; }
      // An API key acts like staff, but never as admin.
      const effective = auth.role === "api" ? "staff" : auth.role;
      if (roles && !roles.includes(effective)) {
        sendJson(403, { error: "ei token diye hobe na / this token cannot do that" }); return false;
      }
      return true;
    };
    const notFound = what => sendJson(404, { error: (what || "record") + " pawa jay nai / not found" });
    const bad = msg => sendJson(400, { error: msg });

    // Whitelist field application: spec maps field -> "str"|"num"|"bool"|"arr".
    function applyFields(target, data, spec) {
      for (const [field, kind] of Object.entries(spec)) {
        if (data[field] === undefined) continue;
        if (kind === "str") target[field] = str(data[field]);
        else if (kind === "num") target[field] = Number(data[field]) || 0;
        else if (kind === "bool") target[field] = !!data[field];
        else if (kind === "arr")
          target[field] = Array.isArray(data[field])
            ? data[field].map(v => str(v, 100)).filter(Boolean).slice(0, 50) : [];
      }
      return target;
    }
    function newRecord(prefix, data, spec) {
      const rec = applyFields({}, data, spec);
      rec.id = newId(prefix);
      rec.createdAt = Date.now();
      rec.updatedAt = rec.createdAt;
      rec.createdBy = actorName(auth);
      return rec;
    }
    // Generic PUT/PATCH + DELETE for a collection; returns true if handled.
    function updateOrDelete(list, entity, id, data, spec, validate) {
      const rec = list.find(r => r.id === id);
      if (!rec) { notFound(entity); return true; }
      if (req.method === "DELETE") {
        list.splice(list.indexOf(rec), 1);
        recordDeletion(ws, auth, entity, rec);
        save(db);
        sendJson(200, { ok: true, deleted: id });
        return true;
      }
      const before = { ...rec };
      applyFields(rec, data, spec);
      const err = validate ? validate(rec) : null;
      if (err) { Object.assign(rec, before); bad(err); return true; }
      rec.updatedAt = Date.now();
      audit(ws, auth, entity + ".updated", entity, rec.id);
      save(db);
      sendJson(200, rec);
      return true;
    }

    if (req.method === "POST" && url === "/api/invites") {
      if (!needAuth(["admin"])) return;
      return readBody(data => {
        const staffName = String(data.staffName || "").trim();
        if (!staffName) return sendJson(400, { error: "staffName lagbe / staff name required" });
        const code = newInviteCode();
        ws.invites[sha256(normalizeCode(code))] =
          { staffName, createdAt: Date.now(), usedAt: null };
        audit(ws, auth, "invite.created", "invite", null, staffName);
        save(db);
        sendJson(201, { code, staffName });
      });
    }

    if (req.method === "GET" && url === "/api/me") {
      if (!needAuth()) return;
      return sendJson(200, {
        role: auth.role, workspaceId: ws.id,
        workspaceName: ws.name,
        staffName: auth.staff ? auth.staff.name : null
      });
    }

    if (req.method === "GET" && url === "/api/calls") {
      if (!needAuth()) return;
      const calls = [...ws.calls].sort((a, b) => b.timestamp - a.timestamp);
      return sendJson(200, calls);
    }

    if (req.method === "GET" && url === "/api/staff") {
      if (!needAuth()) return;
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
      const s = ws.settings || {};
      return sendJson(200, {
        telegramConfigured: !!(s.telegramBotToken && s.telegramChatId),
        whatsappAutoReplyEnabled: !!s.whatsappAutoReplyEnabled,
        webhookConfigured: !!(ws.webhook && ws.webhook.url)
      });
    }

    if (req.method === "POST" && url === "/api/settings") {
      if (!needAuth(["admin"])) return;
      return readBody(data => {
        ws.settings = ws.settings || {};
        if (data.telegramBotToken != null)
          ws.settings.telegramBotToken = String(data.telegramBotToken).trim();
        if (data.telegramChatId != null)
          ws.settings.telegramChatId = String(data.telegramChatId).trim();
        if (data.whatsappAutoReplyEnabled != null)
          ws.settings.whatsappAutoReplyEnabled = !!data.whatsappAutoReplyEnabled;
        audit(ws, auth, "settings.updated", "settings", null);
        save(db);
        // Never echo the bot token back.
        sendJson(200, {
          ok: true,
          telegramConfigured: !!(ws.settings.telegramBotToken && ws.settings.telegramChatId),
          whatsappAutoReplyEnabled: !!ws.settings.whatsappAutoReplyEnabled
        });
      });
    }

    if (req.method === "POST" && url === "/api/calls") {
      if (!needAuth(["staff"])) return;
      if (auth.role !== "staff") // API keys have no staff identity to attribute calls to
        return sendJson(403, { error: "ei token diye hobe na / this token cannot do that" });
      return readBody(data => {
        const calls = Array.isArray(data) ? data : data.calls;
        if (!Array.isArray(calls))
          return sendJson(400, { error: "calls array lagbe / calls array required" });
        const device = String(data.device || "unknown");
        const keys = new Set(ws.keys);
        // Dedupe is per workspace: key includes the staff id, and keys live
        // inside this workspace only, so another business never collides.
        const fresh = dedupeBatch(keys, auth.staff.id, calls);
        const blocked = new Set(ws.blacklist.map(b => b.phoneNormalized));
        const stored = fresh.map(c => ({
          number: String(c.number || ""), name: c.name || "",
          type: c.type || "other", timestamp: Number(c.timestamp) || 0,
          durationSec: Number(c.durationSec) || 0, account: c.account || "",
          staff: auth.staff.name, staffId: auth.staff.id, device,
          blacklisted: blocked.has(normalizePhone(c.number))
        }));
        for (const c of stored) ws.calls.push(c);
        ws.keys = [...keys];
        audit(ws, auth, "calls.posted", "calls", null,
          `received=${calls.length} new=${stored.length}`);
        save(db);
        log(`POST /api/calls workspace=${ws.id} staff=${auth.staff.name} `
          + `received=${calls.length} new=${stored.length} total=${ws.calls.length}`);
        const now = Date.now();
        const alertable = stored
          .filter(c => c.type === "missed" && now - c.timestamp <= ALERT_MAX_AGE_MS)
          .slice(0, ALERT_MAX_PER_BATCH);
        alertable.forEach(c => {
          sendTelegram(ws, auth.staff.name, c);
          fireWebhook(ws, "missed_call", { staff: auth.staff.name, call: c });
        });
        const blacklisted = [...new Set(stored.filter(c => c.blacklisted).map(c => c.number))];
        sendJson(200, {
          received: calls.length, added: stored.length, total: ws.calls.length,
          blacklisted, blacklistedCount: stored.filter(c => c.blacklisted).length
        });
      });
    }

    // ---------------- CRM contacts ----------------
    const CONTACT_SPEC = {
      name: "str", phone: "str", email: "str", company: "str",
      notes: "str", tags: "arr"
    };
    const contactView = c => ({ ...c, phoneNormalized: normalizePhone(c.phone) });
    if (seg[0] === "api" && (seg[1] === "contacts" || seg[1] === "caller-id")) {
      if (!needAuth()) return;
      // Caller-ID lookup: GET /api/contacts/lookup?phone= or /api/caller-id?phone=
      if (req.method === "GET" && (seg[1] === "caller-id" || seg[2] === "lookup")) {
        const phone = query.get("phone") || "";
        if (!normalizePhone(phone)) return bad("phone lagbe / phone query required");
        const norm = normalizePhone(phone);
        const contact = ws.contacts.find(c => normalizePhone(c.phone) === norm) || null;
        const blocked = ws.blacklist.find(b => b.phoneNormalized === norm) || null;
        return sendJson(200, {
          found: !!contact,
          contact: contact ? contactView(contact) : null,
          blacklisted: !!blocked,
          blacklistReason: blocked ? blocked.reason : null
        });
      }
      if (seg.length === 2 && req.method === "GET") {
        const q = str(query.get("q") || "", 100).toLowerCase();
        const qDigits = normalizePhone(q);
        let list = ws.contacts;
        if (q) list = list.filter(c =>
          [c.name, c.email, c.company, c.notes, ...(c.tags || [])]
            .join(" ").toLowerCase().includes(q)
          || (qDigits && normalizePhone(c.phone).includes(qDigits)));
        return sendJson(200, list.map(contactView));
      }
      if (seg.length === 2 && req.method === "POST") {
        return readBody(data => {
          if (!str(data.name) && !str(data.phone))
            return bad("name ba phone lagbe / name or phone required");
          const rec = newRecord("ct_", data, CONTACT_SPEC);
          ws.contacts.push(rec);
          audit(ws, auth, "contact.created", "contact", rec.id, rec.name || rec.phone);
          save(db);
          sendJson(201, contactView(rec));
        });
      }
      if (seg.length === 3) {
        const rec = ws.contacts.find(c => c.id === seg[2]);
        if (req.method === "GET")
          return rec ? sendJson(200, contactView(rec)) : notFound("contact");
        if (["PUT", "PATCH", "DELETE"].includes(req.method))
          return readBody(data => updateOrDelete(ws.contacts, "contact", seg[2], data, CONTACT_SPEC));
      }
      return notFound("contact");
    }

    // ---------------- Pipeline deals ----------------
    const DEAL_SPEC = {
      title: "str", contactId: "str", contactName: "str", stage: "str",
      value: "num", currency: "str", notes: "str", expectedCloseAt: "num"
    };
    const validateDeal = d => DEAL_STAGES.includes(d.stage)
      ? null : "stage hobe: " + DEAL_STAGES.join("|");
    if (seg[0] === "api" && seg[1] === "deals") {
      if (!needAuth()) return;
      if (seg.length === 2 && req.method === "GET") {
        const stage = query.get("stage");
        return sendJson(200, stage ? ws.deals.filter(d => d.stage === stage) : ws.deals);
      }
      if (seg.length === 2 && req.method === "POST") {
        return readBody(data => {
          if (!str(data.title)) return bad("title lagbe / deal title required");
          const rec = newRecord("deal_", { stage: "lead", currency: "BDT", ...data }, DEAL_SPEC);
          const err = validateDeal(rec);
          if (err) return bad(err);
          rec.stageHistory = [{ stage: rec.stage, at: rec.createdAt, by: actorName(auth) }];
          ws.deals.push(rec);
          audit(ws, auth, "deal.created", "deal", rec.id, rec.title);
          save(db);
          sendJson(201, rec);
        });
      }
      if (seg.length === 4 && seg[3] === "move" && req.method === "POST") {
        return readBody(data => {
          const rec = ws.deals.find(d => d.id === seg[2]);
          if (!rec) return notFound("deal");
          const stage = str(data.stage);
          if (!DEAL_STAGES.includes(stage)) return bad("stage hobe: " + DEAL_STAGES.join("|"));
          rec.stage = stage;
          rec.updatedAt = Date.now();
          rec.stageHistory = rec.stageHistory || [];
          rec.stageHistory.push({ stage, at: rec.updatedAt, by: actorName(auth) });
          audit(ws, auth, "deal.moved", "deal", rec.id, stage);
          save(db);
          sendJson(200, rec);
        });
      }
      if (seg.length === 3) {
        const rec = ws.deals.find(d => d.id === seg[2]);
        if (req.method === "GET") return rec ? sendJson(200, rec) : notFound("deal");
        if (["PUT", "PATCH", "DELETE"].includes(req.method))
          return readBody(data => updateOrDelete(ws.deals, "deal", seg[2], data, DEAL_SPEC, validateDeal));
      }
      return notFound("deal");
    }

    // ---------------- Expenses / income ----------------
    const FIN_SPEC = {
      type: "str", amount: "num", category: "str", note: "str",
      date: "num", contactId: "str"
    };
    const validateFin = f =>
      !["expense", "income"].includes(f.type) ? "type hobe expense ba income"
        : !(f.amount > 0) ? "amount 0 er beshi hote hobe / amount must be > 0" : null;
    if (seg[0] === "api" && seg[1] === "finance") {
      if (!needAuth()) return;
      if (seg.length === 3 && seg[2] === "summary" && req.method === "GET") {
        const sum = { income: 0, expense: 0, net: 0, count: ws.finance.length, byCategory: {} };
        for (const f of ws.finance) {
          sum[f.type] += f.amount;
          const cat = f.category || "uncategorized";
          sum.byCategory[cat] = sum.byCategory[cat] || { income: 0, expense: 0, net: 0 };
          sum.byCategory[cat][f.type] += f.amount;
        }
        sum.net = sum.income - sum.expense;
        for (const c of Object.values(sum.byCategory)) c.net = c.income - c.expense;
        return sendJson(200, sum);
      }
      if (seg.length === 2 && req.method === "GET") {
        let list = ws.finance;
        if (query.get("type")) list = list.filter(f => f.type === query.get("type"));
        if (query.get("category")) list = list.filter(f => f.category === query.get("category"));
        return sendJson(200, list);
      }
      if (seg.length === 2 && req.method === "POST") {
        return readBody(data => {
          const rec = newRecord("fin_", { date: Date.now(), category: "general", ...data }, FIN_SPEC);
          const err = validateFin(rec);
          if (err) return bad(err);
          ws.finance.push(rec);
          audit(ws, auth, "finance.created", "finance", rec.id, `${rec.type} ${rec.amount}`);
          save(db);
          sendJson(201, rec);
        });
      }
      if (seg.length === 3) {
        const rec = ws.finance.find(f => f.id === seg[2]);
        if (req.method === "GET") return rec ? sendJson(200, rec) : notFound("finance record");
        if (["PUT", "PATCH", "DELETE"].includes(req.method))
          return readBody(data => updateOrDelete(ws.finance, "finance", seg[2], data, FIN_SPEC, validateFin));
      }
      return notFound("finance record");
    }

    // ---------------- Reminders ----------------
    const REM_SPEC = { title: "str", note: "str", contactId: "str", dueAt: "num" };
    if (seg[0] === "api" && seg[1] === "reminders") {
      if (!needAuth()) return;
      if (seg.length === 2 && req.method === "GET") {
        let list = ws.reminders;
        const status = query.get("status");
        if (status) list = list.filter(r => r.status === status);
        return sendJson(200, [...list].sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0)));
      }
      if (seg.length === 2 && req.method === "POST") {
        return readBody(data => {
          if (!str(data.title)) return bad("title lagbe / reminder title required");
          const rec = newRecord("rem_", data, REM_SPEC);
          rec.status = "pending";
          rec.done = false;
          rec.doneAt = null;
          ws.reminders.push(rec);
          audit(ws, auth, "reminder.created", "reminder", rec.id, rec.title);
          save(db);
          sendJson(201, rec);
        });
      }
      if (seg.length === 4 && ["done", "undone"].includes(seg[3]) && req.method === "POST") {
        const rec = ws.reminders.find(r => r.id === seg[2]);
        if (!rec) return notFound("reminder");
        rec.done = seg[3] === "done";
        rec.status = rec.done ? "done" : "pending";
        rec.doneAt = rec.done ? Date.now() : null;
        rec.updatedAt = Date.now();
        audit(ws, auth, "reminder." + seg[3], "reminder", rec.id, rec.title);
        save(db);
        return sendJson(200, rec);
      }
      if (seg.length === 3) {
        const rec = ws.reminders.find(r => r.id === seg[2]);
        if (req.method === "GET") return rec ? sendJson(200, rec) : notFound("reminder");
        if (["PUT", "PATCH", "DELETE"].includes(req.method))
          return readBody(data => updateOrDelete(ws.reminders, "reminder", seg[2], data, REM_SPEC));
      }
      return notFound("reminder");
    }

    // ---------------- Field updates ----------------
    if (seg[0] === "api" && seg[1] === "field-updates") {
      if (!needAuth()) return;
      const listView = f => {
        const { photoBase64, ...rest } = f;
        return { ...rest, hasPhoto: !!photoBase64 };
      };
      if (seg.length === 2 && req.method === "GET")
        return sendJson(200, [...ws.fieldUpdates]
          .sort((a, b) => b.createdAt - a.createdAt).map(listView));
      if (seg.length === 2 && req.method === "POST") {
        return readBody(data => {
          const note = str(data.note, 2000);
          if (!note) return bad("note lagbe / field note required");
          let photoBase64 = null, photoBytes = 0;
          const rawPhoto = data.photoBase64 != null ? data.photoBase64 : data.photo;
          if (rawPhoto != null && String(rawPhoto) !== "") {
            photoBase64 = String(rawPhoto).replace(/^data:[^;]+;base64,/, "").trim();
            if (!/^[A-Za-z0-9+/=\s]+$/.test(photoBase64))
              return bad("photo base64 thik nai / invalid base64 photo");
            photoBytes = Buffer.from(photoBase64, "base64").length;
            if (photoBytes > PHOTO_MAX_BYTES)
              return sendJson(413, {
                error: `photo ${PHOTO_MAX_BYTES / 1024}KB er beshi / photo exceeds 300KB cap`,
                photoBytes, maxBytes: PHOTO_MAX_BYTES
              });
          }
          let lat = null, lng = null;
          // Accept both {lat,lng} and app payload {location:{lat,lng,...}}
          const locIn = (data.location && typeof data.location === "object") ? data.location : data;
          if (locIn.lat != null || locIn.lng != null) {
            lat = Number(locIn.lat); lng = Number(locIn.lng);
            if (!Number.isFinite(lat) || lat < -90 || lat > 90
              || !Number.isFinite(lng) || lng < -180 || lng > 180)
              return bad("lat/lng thik nai / invalid lat/lng");
          }
          const rec = newRecord("fu_", data, { contactId: "str" });
          Object.assign(rec, { note, photoBase64, photoBytes, lat, lng });
          ws.fieldUpdates.push(rec);
          audit(ws, auth, "fieldUpdate.created", "fieldUpdate", rec.id);
          save(db);
          sendJson(201, listView(rec));
        });
      }
      if (seg.length === 3) {
        const rec = ws.fieldUpdates.find(f => f.id === seg[2]);
        if (req.method === "GET") return rec ? sendJson(200, rec) : notFound("field update");
        if (req.method === "DELETE")
          return readBody(() => updateOrDelete(ws.fieldUpdates, "fieldUpdate", seg[2], {}, {}));
      }
      return notFound("field update");
    }

    // ---------------- Blacklist ----------------
    if (seg[0] === "api" && seg[1] === "blacklist") {
      if (!needAuth()) return;
      if (seg.length === 2 && req.method === "GET") return sendJson(200, ws.blacklist);
      if (seg.length === 2 && req.method === "POST") {
        return readBody(data => {
          const phoneNormalized = normalizePhone(data.phone);
          if (!phoneNormalized) return bad("phone lagbe / phone required");
          const existing = ws.blacklist.find(b => b.phoneNormalized === phoneNormalized);
          if (existing) return sendJson(200, { ...existing, alreadyBlacklisted: true });
          const rec = newRecord("bl_", data, { phone: "str", reason: "str" });
          rec.phoneNormalized = phoneNormalized;
          ws.blacklist.push(rec);
          audit(ws, auth, "blacklist.added", "blacklist", rec.id, rec.phone);
          save(db);
          sendJson(201, rec);
        });
      }
      if (req.method === "DELETE" && (seg.length === 3 || query.get("phone"))) {
        const norm = normalizePhone(query.get("phone") || "");
        const rec = ws.blacklist.find(b => b.id === seg[2] || b.phoneNormalized === norm);
        if (!rec) return notFound("blacklist entry");
        ws.blacklist.splice(ws.blacklist.indexOf(rec), 1);
        recordDeletion(ws, auth, "blacklist", rec);
        save(db);
        return sendJson(200, { ok: true, deleted: rec.id });
      }
      return notFound("blacklist entry");
    }

    // ---------------- Campaigns (simulated, no real sending) ----------------
    const normalizeRecipients = input => (Array.isArray(input) ? input : [])
      .map(r => typeof r === "string"
        ? { phone: str(r, 30), name: "" }
        : { phone: str(r && r.phone, 30), name: str(r && r.name, 100) })
      .filter(r => normalizePhone(r.phone))
      .map(r => ({ ...r, status: "simulated_queued" }));
    const campaignView = c => ({
      ...c, simulated: true,
      note: "Simulated only — no real SMS/WhatsApp was sent.",
      queuedCount: c.recipients.length
    });
    if (seg[0] === "api" && seg[1] === "campaigns") {
      if (!needAuth()) return;
      if (seg.length === 2 && req.method === "GET")
        return sendJson(200, ws.campaigns.map(campaignView));
      if (seg.length === 2 && req.method === "POST") {
        if (!needAuth(["admin"])) return;
        return readBody(data => {
          if (!str(data.name) || !str(data.message))
            return bad("name ar message lagbe / campaign name and message required");
          const channel = ["sms", "whatsapp"].includes(data.channel) ? data.channel : "sms";
          const rec = newRecord("camp_", data, { name: "str", message: "str" });
          rec.channel = channel;
          rec.status = "simulated";
          rec.recipients = normalizeRecipients(data.recipients);
          ws.campaigns.push(rec);
          audit(ws, auth, "campaign.created", "campaign", rec.id,
            `${rec.name} recipients=${rec.recipients.length} (simulated)`);
          save(db);
          sendJson(201, campaignView(rec));
        });
      }
      if (seg.length === 4 && seg[3] === "queue" && req.method === "POST") {
        if (!needAuth(["admin"])) return;
        return readBody(data => {
          const rec = ws.campaigns.find(c => c.id === seg[2]);
          if (!rec) return notFound("campaign");
          const added = normalizeRecipients(data.recipients);
          rec.recipients.push(...added);
          rec.updatedAt = Date.now();
          audit(ws, auth, "campaign.queued", "campaign", rec.id,
            `added=${added.length} (simulated)`);
          save(db);
          sendJson(200, campaignView(rec));
        });
      }
      if (seg.length === 3) {
        const rec = ws.campaigns.find(c => c.id === seg[2]);
        if (req.method === "GET") return rec ? sendJson(200, campaignView(rec)) : notFound("campaign");
        if (req.method === "DELETE") {
          if (!needAuth(["admin"])) return;
          return readBody(() => updateOrDelete(ws.campaigns, "campaign", seg[2], {}, {}));
        }
      }
      return notFound("campaign");
    }

    // ---------------- WhatsApp simulator ----------------
    const WA_META = {
      simulator: true,
      note: "Simulator only — messages are stored here, never sent to WhatsApp."
    };
    if (seg[0] === "api" && seg[1] === "whatsapp") {
      if (!needAuth()) return;
      const convSummary = c => ({
        id: c.id, phone: c.phone, name: c.name,
        createdAt: c.createdAt, updatedAt: c.updatedAt,
        messageCount: c.messages.length,
        lastMessage: c.messages.length ? c.messages[c.messages.length - 1] : null
      });
      if (seg[2] === "settings" && seg.length === 3) {
        if (req.method === "GET")
          return sendJson(200, { meta: WA_META, autoReplyEnabled: !!ws.settings.whatsappAutoReplyEnabled });
        if (req.method === "POST") {
          if (!needAuth(["admin"])) return;
          return readBody(data => {
            ws.settings.whatsappAutoReplyEnabled = !!data.autoReplyEnabled;
            audit(ws, auth, "whatsapp.settings", "whatsapp", null,
              "autoReply=" + ws.settings.whatsappAutoReplyEnabled);
            save(db);
            sendJson(200, { meta: WA_META, autoReplyEnabled: ws.settings.whatsappAutoReplyEnabled });
          });
        }
      }
      if (seg[2] === "conversations" && seg.length === 3) {
        if (req.method === "GET")
          return sendJson(200, { meta: WA_META, conversations: ws.conversations.map(convSummary) });
        if (req.method === "POST") {
          return readBody(data => {
            const norm = normalizePhone(data.phone);
            if (!norm) return bad("phone lagbe / phone required");
            let conv = ws.conversations.find(c => normalizePhone(c.phone) === norm);
            if (!conv) {
              conv = newRecord("conv_", data, { phone: "str", name: "str" });
              conv.messages = [];
              ws.conversations.push(conv);
              audit(ws, auth, "whatsapp.conversation.created", "conversation", conv.id, conv.phone);
              save(db);
            }
            sendJson(201, { meta: WA_META, conversation: { ...convSummary(conv), messages: conv.messages } });
          });
        }
      }
      if (seg[2] === "conversations" && seg.length === 4 && req.method === "GET") {
        const conv = ws.conversations.find(c => c.id === seg[3]);
        if (!conv) return notFound("conversation");
        return sendJson(200, { meta: WA_META, conversation: { ...convSummary(conv), messages: conv.messages } });
      }
      if (seg[2] === "conversations" && seg.length === 5 && seg[4] === "messages"
        && req.method === "POST") {
        return readBody(data => {
          const conv = ws.conversations.find(c => c.id === seg[3]);
          if (!conv) return notFound("conversation");
          const text = str(data.text, 2000);
          if (!text) return bad("text lagbe / message text required");
          const direction = data.direction === "inbound" ? "inbound" : "outbound";
          const message = {
            id: newId("msg_"), direction, text, at: Date.now(),
            by: direction === "inbound" ? "customer (simulated)" : actorName(auth),
            auto: false, simulated: true
          };
          conv.messages.push(message);
          let autoReply = null;
          if (direction === "inbound" && ws.settings.whatsappAutoReplyEnabled) {
            autoReply = {
              id: newId("msg_"), direction: "outbound", text: autoReplyText(text),
              at: Date.now(), by: "auto-reply (rule-based simulator)",
              auto: true, simulated: true
            };
            conv.messages.push(autoReply);
          }
          conv.updatedAt = Date.now();
          audit(ws, auth, "whatsapp.message", "conversation", conv.id, direction);
          save(db);
          sendJson(201, { meta: WA_META, message, autoReply, conversation: convSummary(conv) });
        });
      }
      return notFound("whatsapp resource");
    }

    // ---------------- Audit + deletion log (admin) ----------------
    if (seg[0] === "api" && (seg[1] === "audit" || seg[1] === "deletions")) {
      if (!needAuth(["admin"])) return;
      const limit = Math.min(500, Math.max(1, Number(query.get("limit")) || 100));
      const list = seg[1] === "audit" ? ws.auditLog : ws.deletionLog;
      return sendJson(200, [...list].reverse().slice(0, limit));
    }

    // ---------------- Org: departments/branches/assignments/holidays ----------------
    if (seg[0] === "api" && seg[1] === "org") {
      if (!needAuth()) return;
      const orgView = () => ({
        departments: ws.org.departments, branches: ws.org.branches,
        assignments: ws.org.assignments, holidays: ws.org.holidays,
        officeHours: ws.org.officeHours, settings: ws.org.settings
      });
      if (seg.length === 2 && req.method === "GET") return sendJson(200, orgView());
      if (seg[2] === "office-hours" && ["PUT", "PATCH", "POST"].includes(req.method)) {
        if (!needAuth(["admin"])) return;
        return readBody(data => {
          const oh = {};
          if (data.open != null) oh.open = str(data.open, 20);
          if (data.close != null) oh.close = str(data.close, 20);
          if (data.timezone != null) oh.timezone = str(data.timezone, 60);
          if (data.days && typeof data.days === "object") oh.days = data.days;
          ws.org.officeHours = { ...ws.org.officeHours, ...oh };
          audit(ws, auth, "org.officeHours.updated", "org", null);
          save(db);
          sendJson(200, { officeHours: ws.org.officeHours });
        });
      }
      if (seg[2] === "settings" && seg.length === 3) {
        if (req.method === "GET") return sendJson(200, { settings: ws.org.settings });
        if (["PUT", "PATCH", "POST"].includes(req.method)) {
          if (!needAuth(["admin"])) return;
          return readBody(data => {
            if (!data || typeof data !== "object" || Array.isArray(data))
              return bad("settings object lagbe / settings object required");
            ws.org.settings = { ...ws.org.settings, ...data };
            audit(ws, auth, "org.settings.updated", "org", null);
            save(db);
            sendJson(200, { settings: ws.org.settings });
          });
        }
      }
      const kind = seg[2];
      if (ORG_KINDS[kind]) {
        if (seg.length === 3 && req.method === "GET") return sendJson(200, ws.org[kind]);
        if (seg.length === 3 && req.method === "POST") {
          if (!needAuth(["admin"])) return;
          return readBody(data => {
            const spec = {
              name: "str", code: "str", address: "str", phone: "str",
              staffId: "str", staffName: "str", departmentId: "str",
              branchId: "str", role: "str", date: "str", note: "str"
            };
            const rec = newRecord(ORG_KINDS[kind], data, spec);
            if (kind === "assignments" && !rec.staffName && !rec.staffId)
              return bad("staffName ba staffId lagbe / staff required for assignment");
            if (kind === "holidays" && (!rec.name || !rec.date))
              return bad("holiday name ar date lagbe / holiday name and date required");
            if (kind !== "assignments" && kind !== "holidays" && !rec.name)
              return bad("name lagbe / name required");
            ws.org[kind].push(rec);
            audit(ws, auth, "org." + kind + ".created", kind, rec.id, rec.name || rec.staffName);
            save(db);
            sendJson(201, rec);
          });
        }
        if (seg.length === 4 && req.method === "DELETE") {
          if (!needAuth(["admin"])) return;
          return readBody(() => updateOrDelete(ws.org[kind], kind, seg[3], {}, {}));
        }
      }
      return notFound("org resource");
    }

    // ---------------- API keys (admin; hashed at rest, shown once) ----------------
    if (seg[0] === "api" && seg[1] === "api-keys") {
      if (!needAuth(["admin"])) return;
      const keyView = k => ({
        id: k.id, name: k.name, hint: "…" + k.hint,
        createdAt: k.createdAt, createdBy: k.createdBy
      });
      if (seg.length === 2 && req.method === "GET")
        return sendJson(200, ws.apiKeys.map(keyView));
      if (seg.length === 2 && req.method === "POST") {
        return readBody(data => {
          const name = str(data.name, 100) || "default";
          const apiKey = newToken("cpk_");
          const rec = {
            id: newId("key_"), name, keyHash: sha256(apiKey),
            hint: apiKey.slice(-4), createdAt: Date.now(), createdBy: actorName(auth)
          };
          ws.apiKeys.push(rec);
          audit(ws, auth, "apiKey.created", "apiKey", rec.id, name);
          save(db);
          sendJson(201, { ...keyView(rec), apiKey }); // shown once, never stored raw
        });
      }
      if (seg.length === 3 && req.method === "DELETE") {
        const rec = ws.apiKeys.find(k => k.id === seg[2]);
        if (!rec) return notFound("api key");
        ws.apiKeys.splice(ws.apiKeys.indexOf(rec), 1);
        const { keyHash, ...safe } = rec;
        recordDeletion(ws, auth, "apiKey", safe);
        save(db);
        return sendJson(200, { ok: true, deleted: rec.id });
      }
      return notFound("api key");
    }

    // ---------------- Webhook config (admin) ----------------
    if (seg[0] === "api" && seg[1] === "webhooks") {
      if (!needAuth(["admin"])) return;
      const hookView = () => ({
        configured: !!(ws.webhook && ws.webhook.url),
        url: ws.webhook ? ws.webhook.url : null,
        hasSecret: !!(ws.webhook && ws.webhook.secret),
        events: ["missed_call"]
      });
      if (seg.length === 2 && req.method === "GET") return sendJson(200, hookView());
      if (seg.length === 2 && ["POST", "PUT"].includes(req.method)) {
        return readBody(data => {
          let u;
          try { u = new URL(str(data.url, 500)); } catch { return bad("webhook url thik nai / invalid webhook URL"); }
          if (u.protocol !== "http:" && u.protocol !== "https:")
            return bad("webhook url http/https hote hobe / webhook URL must be http(s)");
          ws.webhook = {
            url: u.toString(),
            secret: data.secret != null ? str(data.secret, 200) : (ws.webhook && ws.webhook.secret) || null,
            updatedAt: Date.now()
          };
          audit(ws, auth, "webhook.configured", "webhook", null, ws.webhook.url);
          save(db);
          sendJson(200, hookView()); // secret never echoed
        });
      }
      if (seg.length === 3 && seg[2] === "test" && req.method === "POST") {
        if (!ws.webhook || !ws.webhook.url) return bad("webhook configured nai / no webhook configured");
        fireWebhook(ws, "test", { message: "CallProof BD webhook test" });
        audit(ws, auth, "webhook.test", "webhook", null, ws.webhook.url);
        save(db);
        return sendJson(200, { ok: true, ...hookView() });
      }
      if (seg.length === 2 && req.method === "DELETE") {
        ws.webhook = null;
        audit(ws, auth, "webhook.deleted", "webhook", null);
        save(db);
        return sendJson(200, { ok: true, configured: false });
      }
      return notFound("webhook");
    }

    send(404, "text/plain", "not found");
  });

  return server;
}

if (require.main === module) {
  const PORT = process.env.PORT || 8787;
  createServer().listen(PORT, () => console.log(`CallProof BD server: http://localhost:${PORT}`));
}

module.exports = {
  createServer, sha256, normalizeCode, telegramMessage,
  normalizePhone, autoReplyText, DEAL_STAGES, PHOTO_MAX_BYTES
};
