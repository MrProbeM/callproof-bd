// CallProof BD pilot — server tests: workspaces, invites, auth scoping,
// per-workspace dedupe, Telegram alert format + dry-run.
// Run: node tests/server.test.js   (no network beyond localhost, no real bot)
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createServer, sha256, normalizeCode, telegramMessage } = require("../server.js");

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
