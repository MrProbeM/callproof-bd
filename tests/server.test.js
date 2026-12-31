// CallProof BD pilot — server tests: workspaces, invites, auth scoping,
// per-workspace dedupe, Telegram alert format + dry-run.
// Run: node tests/server.test.js   (no network beyond localhost, no real bot)
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createServer, sha256, normalizeCode, telegramMessage,
  normalizePhone, autoReplyText } = require("../server.js");

let n = 0;
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, msg); n++; };
const ok = (v, msg) => { assert.ok(v, msg); n++; };

async function main() {
  // ---- pure helpers ----
  eq(normalizeCode("abcd-2345"), "ABCD2345");
  eq(normalizeCode(" ab cd 2345 "), "ABCD2345");
  ok(/^[0-9a-f]{64}$/.test(sha256("x")), "sha256 hex");

  const T = Date.now() - 60 * 1000;
  const msg = telegramMessage("Rahim Uddin",
    { number: "01712345678", name: "Dhaka Traders", timestamp: T });
  ok(msg.includes("Missed call"), "telegram subject");
  ok(msg.includes("Staff: Rahim Uddin"), "telegram staff name");
  ok(msg.includes("01712345678"), "telegram number");
  ok(msg.includes("Dhaka Traders"), "telegram caller name");
  ok(msg.includes("(Dhaka)"), "telegram timezone label");

  // ---- live server on an ephemeral port, temp data file, dry-run alerts ----
  const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "callproof-")), "data.json");
  const logs = [];
  const server = createServer({ dataFile, telegramDryRun: true, log: s => logs.push(s) });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, p, body, token) {
    const res = await fetch(base + p, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch { /* text */ }
    return { status: res.status, data };
  }

  try {
    // workspace creation
    eq((await call("POST", "/api/workspaces", {})).status, 400);
    const ws1 = await call("POST", "/api/workspaces", { name: "Dhaka Traders Ltd" });
    eq(ws1.status, 201);
    ok(ws1.data.workspaceId.startsWith("ws_"), "workspace id");
    ok(ws1.data.adminToken.startsWith("adm_"), "admin token");
    const admin1 = ws1.data.adminToken;

    // tokens are hashed at rest, never stored raw
    const raw = fs.readFileSync(dataFile, "utf8");
    ok(!raw.includes(admin1), "admin token not in data.json");
    ok(raw.includes(sha256(admin1)), "admin token hash in data.json");

    // invites need the admin token
    eq((await call("POST", "/api/invites", { staffName: "Rahim" })).status, 401);
    eq((await call("POST", "/api/invites", { staffName: "Rahim" }, "adm_wrong")).status, 401);
    const inv = await call("POST", "/api/invites", { staffName: "Rahim Uddin" }, admin1);
    eq(inv.status, 201);
    ok(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(inv.data.code), "invite code shape");
    ok(!fs.readFileSync(dataFile, "utf8").includes(normalizeCode(inv.data.code)),
      "invite code not stored raw");

    // join: wrong code, then right code (case/dash-insensitive), then reuse
    eq((await call("POST", "/api/join", { code: "XXXX-XXXX" })).status, 404);
    const joined = await call("POST", "/api/join",
      { code: inv.data.code.toLowerCase().replace("-", " ") });
    eq(joined.status, 200);
    eq(joined.data.staffName, "Rahim Uddin");
    eq(joined.data.workspaceId, ws1.data.workspaceId);
    ok(joined.data.staffToken.startsWith("stf_"), "staff token");
    const staff1 = joined.data.staffToken;
    eq((await call("POST", "/api/join", { code: inv.data.code })).status, 410);

    // staff token cannot do admin things; admin token cannot post calls
    eq((await call("POST", "/api/invites", { staffName: "X" }, staff1)).status, 403);
    eq((await call("POST", "/api/settings", { telegramChatId: "1" }, staff1)).status, 403);
    eq((await call("POST", "/api/calls", { calls: [] }, admin1)).status, 403);
    eq((await call("POST", "/api/calls", { calls: [] })).status, 401);
    eq((await call("GET", "/api/calls", undefined, "stf_wrong")).status, 401);
    eq((await call("GET", "/api/staff")).status, 401);

    // telegram settings: dummy values only, token never echoed back
    const set = await call("POST", "/api/settings",
      { telegramBotToken: "dummy-bot-token-for-tests", telegramChatId: "424242" }, admin1);
    eq(set.status, 200);
    eq(set.data.telegramConfigured, true);
    ok(!JSON.stringify(set.data).includes("dummy-bot-token"), "bot token not echoed");
    const got = await call("GET", "/api/settings", undefined, admin1);
    eq(got.data.telegramConfigured, true);
    ok(!JSON.stringify(got.data).includes("dummy-bot-token"), "bot token not in GET");

    // post a batch incl. a fresh missed call -> dry-run alert logged
    const batch = { device: "TestPhone", officeAccount: "sim1", calls: [
      { number: "01712345678", name: "Dhaka Traders", type: "missed", timestamp: T, durationSec: 0 },
      { number: "01898765432", name: "", type: "incoming", timestamp: T + 1000, durationSec: 120 },
      { number: "01911112222", name: "", type: "missed", timestamp: T - 48 * 3600 * 1000, durationSec: 0 }
    ]};
    const posted = await call("POST", "/api/calls", batch, staff1);
    eq(posted.status, 200);
    eq(posted.data.received, 3);
    eq(posted.data.added, 3);
    const alerts = logs.filter(l => l.includes("[telegram dry-run]"));
    eq(alerts.length, 1); // fresh missed alerts; 48h-old missed does not flood
    ok(alerts[0].includes("Rahim Uddin") && alerts[0].includes("01712345678"),
      "dry-run alert has staff + number");
    ok(alerts[0].includes("chat 424242"), "dry-run alert chat id");

    // dedupe: same batch again adds nothing and does not re-alert
    const again = await call("POST", "/api/calls", batch, staff1);
    eq(again.data.added, 0);
    eq(logs.filter(l => l.includes("[telegram dry-run]")).length, 1);

    // staff name comes from the token, not from a spoofed payload field
    await call("POST", "/api/calls", { device: "TestPhone", calls: [
      { staff: "Someone Else", number: "01633334444", type: "outgoing", timestamp: T + 2000, durationSec: 30 }
    ]}, staff1);
    const calls1 = await call("GET", "/api/calls", undefined, admin1);
    eq(calls1.data.length, 4);
    ok(calls1.data.every(c => c.staff === "Rahim Uddin"), "staff from token");
    eq((await call("GET", "/api/calls", undefined, staff1)).data.length, 4);

    const staffList = await call("GET", "/api/staff", undefined, admin1);
    eq(staffList.data.length, 1);
    eq(staffList.data[0].name, "Rahim Uddin");
    eq(staffList.data[0].callCount, 4);
    eq(staffList.data[0].missed, 2);
    ok(!JSON.stringify(staffList.data).includes("tokenHash"), "no hashes in staff list");

    const me = await call("GET", "/api/me", undefined, staff1);
    eq(me.data.role, "staff");
    eq(me.data.workspaceName, "Dhaka Traders Ltd");

    // ---- second workspace: fully isolated, dedupe does not collide ----
    const ws2 = await call("POST", "/api/workspaces", { name: "Other Business" });
    const admin2 = ws2.data.adminToken;
    eq((await call("GET", "/api/calls", undefined, admin2)).data.length, 0);
    eq((await call("GET", "/api/staff", undefined, admin2)).data.length, 0);
    eq((await call("GET", "/api/settings", undefined, admin2)).data.telegramConfigured, false);

    const inv2 = await call("POST", "/api/invites", { staffName: "Karim Sheikh" }, admin2);
    const joined2 = await call("POST", "/api/join", { code: inv2.data.code });
    const staff2 = joined2.data.staffToken;
    // identical numbers/timestamps as workspace 1: still fresh here
    const posted2 = await call("POST", "/api/calls", batch, staff2);
    eq(posted2.data.added, 3);
    eq((await call("GET", "/api/calls", undefined, admin2)).data.length, 3);
    eq((await call("GET", "/api/calls", undefined, admin1)).data.length, 4);
    // workspace 2 has no telegram configured: no new alert, no error
    eq(logs.filter(l => l.includes("[telegram dry-run]")).length, 1);
    ok((await call("GET", "/api/calls", undefined, admin2)).data
      .every(c => c.staff === "Karim Sheikh"), "workspace 2 staff only");

    // ================= extended business APIs =================
    // pure helpers for the new areas
    eq(normalizePhone("+8801712345678"), "01712345678");
    eq(normalizePhone("880 1712-345678"), "01712345678");
    ok(autoReplyText("dam koto?").includes("Price"), "auto-reply price rule");
    ok(autoReplyText("assalamu alaikum").includes("Assalamu"), "auto-reply greeting rule");

    // ---- CRM contacts: CRUD + search + caller-ID lookup ----
    eq((await call("GET", "/api/contacts")).status, 401);
    eq((await call("POST", "/api/contacts", {}, admin1)).status, 400);
    const contact = await call("POST", "/api/contacts",
      { name: "Dhaka Traders", phone: "+8801712345678", company: "DT Ltd", tags: ["vip"] }, staff1);
    eq(contact.status, 201);
    eq(contact.data.phoneNormalized, "01712345678");
    const contactId = contact.data.id;
    await call("POST", "/api/contacts", { name: "Karim Store", phone: "01898765432" }, admin1);
    eq((await call("GET", "/api/contacts", undefined, admin1)).data.length, 2);
    eq((await call("GET", "/api/contacts?q=karim", undefined, admin1)).data.length, 1);
    eq((await call("GET", "/api/contacts?q=0171234", undefined, staff1)).data.length, 1);
    eq((await call("GET", "/api/contacts?q=nomatch", undefined, admin1)).data.length, 0);
    const lookup = await call("GET", "/api/contacts/lookup?phone=01712345678", undefined, staff1);
    eq(lookup.data.found, true);
    eq(lookup.data.contact.name, "Dhaka Traders");
    eq(lookup.data.blacklisted, false);
    eq((await call("GET", "/api/caller-id?phone=01999999999", undefined, admin1)).data.found, false);
    eq((await call("GET", "/api/contacts/lookup", undefined, admin1)).status, 400);
    const upd = await call("PATCH", "/api/contacts/" + contactId, { notes: "regular buyer" }, staff1);
    eq(upd.data.notes, "regular buyer");
    eq(upd.data.name, "Dhaka Traders"); // untouched fields survive a patch
    // workspace isolation: ws2 sees none of ws1's contacts, cannot fetch by id
    eq((await call("GET", "/api/contacts", undefined, admin2)).data.length, 0);
    eq((await call("GET", "/api/contacts/" + contactId, undefined, admin2)).status, 404);
    eq((await call("DELETE", "/api/contacts/" + contactId, undefined, admin2)).status, 404);

    // ---- Pipeline deals: CRUD + stage move ----
    eq((await call("POST", "/api/deals", { title: "Bulk order", stage: "bogus" }, admin1)).status, 400);
    const deal = await call("POST", "/api/deals",
      { title: "Bulk order", contactId, value: 50000 }, staff1);
    eq(deal.status, 201);
    eq(deal.data.stage, "lead");
    eq(deal.data.currency, "BDT");
    const moved = await call("POST", `/api/deals/${deal.data.id}/move`, { stage: "proposal" }, staff1);
    eq(moved.data.stage, "proposal");
    eq(moved.data.stageHistory.length, 2);
    eq((await call("POST", `/api/deals/${deal.data.id}/move`, { stage: "nope" }, admin1)).status, 400);
    eq((await call("GET", "/api/deals?stage=proposal", undefined, admin1)).data.length, 1);
    eq((await call("GET", "/api/deals?stage=won", undefined, admin1)).data.length, 0);
    eq((await call("GET", "/api/deals", undefined, admin2)).data.length, 0);
    eq((await call("POST", `/api/deals/${deal.data.id}/move`, { stage: "won" }, admin2)).status, 404);
    eq((await call("PATCH", "/api/deals/" + deal.data.id, { value: 60000 }, admin1)).data.value, 60000);

    // ---- Expenses / income + summary ----
    eq((await call("POST", "/api/finance", { type: "expense", amount: 0 }, admin1)).status, 400);
    eq((await call("POST", "/api/finance", { type: "other", amount: 5 }, admin1)).status, 400);
    await call("POST", "/api/finance", { type: "income", amount: 10000, category: "sales" }, staff1);
    await call("POST", "/api/finance", { type: "expense", amount: 3000, category: "fuel" }, staff1);
    const fin = await call("POST", "/api/finance", { type: "expense", amount: 500, category: "fuel" }, admin1);
    eq(fin.status, 201);
    const summary = await call("GET", "/api/finance/summary", undefined, admin1);
    eq(summary.data.income, 10000);
    eq(summary.data.expense, 3500);
    eq(summary.data.net, 6500);
    eq(summary.data.byCategory.fuel.expense, 3500);
    eq((await call("GET", "/api/finance?type=income", undefined, admin1)).data.length, 1);
    eq((await call("GET", "/api/finance/summary", undefined, admin2)).data.net, 0);
    eq((await call("DELETE", "/api/finance/" + fin.data.id, undefined, admin2)).status, 404);
    eq((await call("GET", "/api/finance/summary", undefined, admin1)).data.expense, 3500);

    // ---- Reminders + done ----
    eq((await call("POST", "/api/reminders", {}, admin1)).status, 400);
    const rem = await call("POST", "/api/reminders",
      { title: "Call Dhaka Traders", contactId, dueAt: T + 3600000 }, staff1);
    eq(rem.status, 201);
    eq(rem.data.status, "pending");
    eq((await call("GET", "/api/reminders?status=pending", undefined, admin1)).data.length, 1);
    const doneRem = await call("POST", `/api/reminders/${rem.data.id}/done`, {}, staff1);
    eq(doneRem.data.done, true);
    ok(doneRem.data.doneAt > 0, "reminder doneAt set");
    eq((await call("GET", "/api/reminders?status=pending", undefined, admin1)).data.length, 0);
    eq((await call("GET", "/api/reminders?status=done", undefined, admin1)).data.length, 1);
    eq((await call("POST", `/api/reminders/${rem.data.id}/undone`, {}, admin1)).data.status, "pending");
    eq((await call("GET", "/api/reminders", undefined, admin2)).data.length, 0);

    // ---- Field updates: note, small photo, lat/lng, size cap ----
    eq((await call("POST", "/api/field-updates", {}, staff1)).status, 400);
    const smallPhoto = Buffer.from("fake-jpeg-bytes").toString("base64");
    const fu = await call("POST", "/api/field-updates",
      { note: "Shop visited, stock ok", photoBase64: smallPhoto, lat: 23.81, lng: 90.41, contactId }, staff1);
    eq(fu.status, 201);
    eq(fu.data.hasPhoto, true);
    ok(!("photoBase64" in fu.data), "create response omits photo body");
    const fuList = await call("GET", "/api/field-updates", undefined, admin1);
    eq(fuList.data.length, 1);
    ok(!("photoBase64" in fuList.data[0]), "list omits photo body");
    const fuFull = await call("GET", "/api/field-updates/" + fu.data.id, undefined, admin1);
    eq(fuFull.data.photoBase64, smallPhoto);
    eq(fuFull.data.lat, 23.81);
    const bigPhoto = Buffer.alloc(300 * 1024 + 1).toString("base64");
    eq((await call("POST", "/api/field-updates", { note: "big", photoBase64: bigPhoto }, staff1)).status, 413);
    eq((await call("POST", "/api/field-updates", { note: "x", lat: 999, lng: 0 }, staff1)).status, 400);
    eq((await call("GET", "/api/field-updates", undefined, admin2)).data.length, 0);

    // ---- Blacklist + flag in call batch response ----
    eq((await call("POST", "/api/blacklist", {}, admin1)).status, 400);
    const bl = await call("POST", "/api/blacklist", { phone: "+8801555500011", reason: "spam" }, admin1);
    eq(bl.status, 201);
    eq(bl.data.phoneNormalized, "01555500011");
    const blAgain = await call("POST", "/api/blacklist", { phone: "01555500011" }, admin1);
    eq(blAgain.status, 200);
    eq(blAgain.data.alreadyBlacklisted, true);
    eq((await call("GET", "/api/blacklist", undefined, staff1)).data.length, 1);
    eq((await call("GET", "/api/blacklist", undefined, admin2)).data.length, 0);
    const blBatch = await call("POST", "/api/calls", { device: "TestPhone", calls: [
      { number: "01555500011", name: "", type: "incoming", timestamp: T + 5000, durationSec: 5 },
      { number: "01712345678", name: "", type: "incoming", timestamp: T + 6000, durationSec: 5 }
    ]}, staff1);
    eq(blBatch.data.added, 2);
    eq(blBatch.data.blacklisted, ["01555500011"]);
    eq(blBatch.data.blacklistedCount, 1);
    const flagged = (await call("GET", "/api/calls", undefined, admin1)).data
      .find(c => c.number === "01555500011");
    eq(flagged.blacklisted, true);
    eq((await call("GET", "/api/caller-id?phone=01555500011", undefined, admin1)).data.blacklisted, true);
    eq((await call("DELETE", "/api/blacklist?phone=01555500011", undefined, admin2)).status, 404);
    eq((await call("DELETE", "/api/blacklist/" + bl.data.id, undefined, admin1)).status, 200);
    eq((await call("GET", "/api/blacklist", undefined, admin1)).data.length, 0);

    // ---- Campaigns: simulated only ----
    eq((await call("POST", "/api/campaigns", { name: "Eid offer", message: "10% off" }, staff1)).status, 403);
    const camp = await call("POST", "/api/campaigns",
      { name: "Eid offer", message: "10% off", channel: "sms",
        recipients: ["01712345678", { phone: "01898765432", name: "Karim" }, "bad"] }, admin1);
    eq(camp.status, 201);
    eq(camp.data.status, "simulated");
    eq(camp.data.simulated, true);
    ok(camp.data.note.includes("no real"), "campaign labelled simulated");
    eq(camp.data.queuedCount, 2); // invalid recipient dropped
    eq(camp.data.recipients[0].status, "simulated_queued");
    const queued = await call("POST", `/api/campaigns/${camp.data.id}/queue`,
      { recipients: ["01911112222"] }, admin1);
    eq(queued.data.queuedCount, 3);
    eq((await call("GET", "/api/campaigns", undefined, staff1)).data.length, 1);
    eq((await call("GET", "/api/campaigns", undefined, admin2)).data.length, 0);
    eq((await call("DELETE", "/api/campaigns/" + camp.data.id, undefined, staff1)).status, 403);

    // ---- WhatsApp simulator + rule-based auto-reply ----
    eq((await call("POST", "/api/whatsapp/settings", { autoReplyEnabled: true }, staff1)).status, 403);
    eq((await call("POST", "/api/whatsapp/settings", { autoReplyEnabled: true }, admin1))
      .data.autoReplyEnabled, true);
    const conv = await call("POST", "/api/whatsapp/conversations",
      { phone: "01712345678", name: "Dhaka Traders" }, staff1);
    eq(conv.status, 201);
    eq(conv.data.meta.simulator, true);
    const convId = conv.data.conversation.id;
    const inbound = await call("POST", `/api/whatsapp/conversations/${convId}/messages`,
      { text: "price koto?", direction: "inbound" }, staff1);
    eq(inbound.status, 201);
    eq(inbound.data.meta.simulator, true);
    ok(inbound.data.autoReply && inbound.data.autoReply.auto, "auto-reply fired");
    ok(inbound.data.autoReply.text.includes("Price"), "auto-reply is the price rule");
    const reply = await call("POST", `/api/whatsapp/conversations/${convId}/messages`,
      { text: "Sir, 500 taka" }, staff1);
    eq(reply.data.message.direction, "outbound");
    eq(reply.data.autoReply, null); // outbound never auto-replies
    const convFull = await call("GET", "/api/whatsapp/conversations/" + convId, undefined, admin1);
    eq(convFull.data.conversation.messages.length, 3);
    eq((await call("GET", "/api/whatsapp/conversations", undefined, admin1))
      .data.conversations.length, 1);
    eq((await call("GET", "/api/whatsapp/conversations", undefined, admin2))
      .data.conversations.length, 0);
    eq((await call("GET", "/api/whatsapp/conversations/" + convId, undefined, admin2)).status, 404);
    // auto-reply off: inbound stored, no auto answer
    await call("POST", "/api/whatsapp/settings", { autoReplyEnabled: false }, admin1);
    const quiet = await call("POST", `/api/whatsapp/conversations/${convId}/messages`,
      { text: "hello", direction: "inbound" }, staff1);
    eq(quiet.data.autoReply, null);

    // ---- Org: departments/branches/assignments/office-hours/holidays ----
    eq((await call("POST", "/api/org/departments", { name: "Sales" }, staff1)).status, 403);
    const dept = await call("POST", "/api/org/departments", { name: "Sales" }, admin1);
    eq(dept.status, 201);
    const branch = await call("POST", "/api/org/branches", { name: "Wari", address: "Dhaka" }, admin1);
    eq(branch.status, 201);
    const asg = await call("POST", "/api/org/assignments",
      { staffName: "Rahim Uddin", departmentId: dept.data.id, branchId: branch.data.id, role: "rep" }, admin1);
    eq(asg.status, 201);
    eq((await call("POST", "/api/org/assignments", {}, admin1)).status, 400);
    eq((await call("POST", "/api/org/holidays", { name: "Eid" }, admin1)).status, 400);
    eq((await call("POST", "/api/org/holidays", { name: "Eid", date: "2027-03-20" }, admin1)).status, 201);
    const oh = await call("PUT", "/api/org/office-hours",
      { open: "09:00", close: "18:00", timezone: "Asia/Dhaka" }, admin1);
    eq(oh.data.officeHours.open, "09:00");
    eq((await call("PUT", "/api/org/settings", { weeklyOff: "Friday" }, staff1)).status, 403);
    eq((await call("PUT", "/api/org/settings", { weeklyOff: "Friday" }, admin1))
      .data.settings.weeklyOff, "Friday");
    const org = await call("GET", "/api/org", undefined, staff1);
    eq(org.data.departments.length, 1);
    eq(org.data.branches.length, 1);
    eq(org.data.assignments.length, 1);
    eq(org.data.holidays.length, 1);
    eq(org.data.officeHours.close, "18:00");
    eq((await call("GET", "/api/org", undefined, admin2)).data.departments.length, 0);
    eq((await call("DELETE", "/api/org/departments/" + dept.data.id, undefined, admin2)).status, 404);
    eq((await call("DELETE", "/api/org/holidays/" + org.data.holidays[0].id, undefined, admin1)).status, 200);

    // ---- API keys: hashed at rest, staff-like, never admin ----
    eq((await call("POST", "/api/api-keys", { name: "website" }, staff1)).status, 403);
    const keyRes = await call("POST", "/api/api-keys", { name: "website" }, admin1);
    eq(keyRes.status, 201);
    ok(keyRes.data.apiKey.startsWith("cpk_"), "api key shape");
    const apiKey = keyRes.data.apiKey;
    ok(!fs.readFileSync(dataFile, "utf8").includes(apiKey), "api key not stored raw");
    ok(fs.readFileSync(dataFile, "utf8").includes(sha256(apiKey)), "api key hash stored");
    const keyList = await call("GET", "/api/api-keys", undefined, admin1);
    eq(keyList.data.length, 1);
    ok(!JSON.stringify(keyList.data).includes("keyHash"), "no key hash in list");
    eq((await call("GET", "/api/contacts", undefined, apiKey)).status, 200);
    eq((await call("GET", "/api/contacts/lookup?phone=01712345678", undefined, apiKey)).data.found, true);
    eq((await call("POST", "/api/api-keys", { name: "x" }, apiKey)).status, 403);
    eq((await call("GET", "/api/audit", undefined, apiKey)).status, 403);
    eq((await call("POST", "/api/calls", { calls: [] }, apiKey)).status, 403);
    eq((await call("GET", "/api/contacts", undefined, "cpk_wrong")).status, 401);

    // ---- Webhooks: config, secret never echoed, fires on missed call ----
    const hookHits = [];
    const receiver = require("http").createServer((rq, rs) => {
      let b = "";
      rq.on("data", c => { b += c; });
      rq.on("end", () => {
        hookHits.push({ headers: rq.headers, body: JSON.parse(b || "{}") });
        rs.writeHead(200); rs.end("ok");
      });
    });
    await new Promise(r => receiver.listen(0, "127.0.0.1", r));
    try {
      eq((await call("POST", "/api/webhooks", { url: "not-a-url" }, admin1)).status, 400);
      eq((await call("POST", "/api/webhooks", { url: "ftp://x.example" }, admin1)).status, 400);
      eq((await call("POST", "/api/webhooks", { url: "http://127.0.0.1/x" }, staff1)).status, 403);
      const hookUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
      const hookSet = await call("POST", "/api/webhooks",
        { url: hookUrl, secret: "test-webhook-secret" }, admin1);
      eq(hookSet.data.configured, true);
      eq(hookSet.data.hasSecret, true);
      ok(!JSON.stringify(hookSet.data).includes("test-webhook-secret"), "webhook secret not echoed");
      ok(!(await call("GET", "/api/webhooks", undefined, admin1)).data.url.includes("secret"),
        "webhook GET has no secret");
      // fresh missed call -> webhook fires (best-effort, async)
      await call("POST", "/api/calls", { device: "TestPhone", calls: [
        { number: "01677778888", name: "", type: "missed", timestamp: Date.now() - 1000, durationSec: 0 }
      ]}, staff1);
      for (let i = 0; i < 50 && hookHits.length < 1; i++)
        await new Promise(r => setTimeout(r, 20));
      eq(hookHits.length, 1);
      eq(hookHits[0].body.event, "missed_call");
      eq(hookHits[0].body.call.number, "01677778888");
      eq(hookHits[0].body.staff, "Rahim Uddin");
      ok(/^sha256=[0-9a-f]{64}$/.test(hookHits[0].headers["x-callproof-signature"] || ""),
        "webhook HMAC signature header");
      // workspace 2 has no webhook: its missed call fires nothing here
      await call("POST", "/api/calls", { device: "TestPhone", calls: [
        { number: "01677779999", name: "", type: "missed", timestamp: Date.now() - 1000, durationSec: 0 }
      ]}, staff2);
      await new Promise(r => setTimeout(r, 100));
      eq(hookHits.length, 1);
      eq((await call("DELETE", "/api/webhooks", undefined, admin1)).data.configured, false);
    } finally {
      await new Promise(r => receiver.close(r));
    }

    // ---- Audit + deletion log (admin only, workspace-scoped) ----
    eq((await call("GET", "/api/audit", undefined, staff1)).status, 403);
    eq((await call("GET", "/api/deletions", undefined, staff1)).status, 403);
    const auditLog = await call("GET", "/api/audit?limit=200", undefined, admin1);
    const actions = auditLog.data.map(a => a.action);
    for (const expected of ["contact.created", "deal.moved", "finance.created",
      "reminder.done", "fieldUpdate.created", "blacklist.added", "campaign.created",
      "whatsapp.message", "org.departments.created", "apiKey.created",
      "webhook.configured", "calls.posted"])
      ok(actions.includes(expected), "audit has " + expected);
    ok(auditLog.data.every(a => a.actor && a.at > 0), "audit entries have actor + time");
    const audit2 = await call("GET", "/api/audit?limit=200", undefined, admin2);
    ok(!JSON.stringify(audit2.data).includes(contactId), "ws2 audit has no ws1 records");
    // deleting a contact lands in the deletion log with a snapshot
    const tempContact = await call("POST", "/api/contacts", { name: "Temp", phone: "01300000000" }, admin1);
    eq((await call("DELETE", "/api/contacts/" + tempContact.data.id, undefined, admin1)).status, 200);
    eq((await call("GET", "/api/contacts/" + tempContact.data.id, undefined, admin1)).status, 404);
    const deletions = await call("GET", "/api/deletions", undefined, admin1);
    const delEntry = deletions.data.find(d => d.entityId === tempContact.data.id);
    ok(delEntry, "deletion log has deleted contact");
    eq(delEntry.entity, "contact");
    eq(delEntry.snapshot.name, "Temp");
    ok(deletions.data.some(d => d.entity === "blacklist"), "deletion log has blacklist removal");
    eq((await call("GET", "/api/deletions", undefined, admin2)).data.length, 0);
    // revoke the API key: it stops working at once
    eq((await call("DELETE", "/api/api-keys/" + keyRes.data.id, undefined, admin1)).status, 200);
    eq((await call("GET", "/api/contacts", undefined, apiKey)).status, 401);

    // dashboard is served
    const home = await fetch(base + "/");
    eq(home.status, 200);
    ok((await home.text()).includes("CallProof BD"), "dashboard served");
  } finally {
    await new Promise(r => server.close(r));
    fs.rmSync(path.dirname(dataFile), { recursive: true, force: true });
  }

  console.log(`PASS ${n} assertions (server.test.js)`);
}

main().catch(e => { console.error(e); process.exit(1); });
