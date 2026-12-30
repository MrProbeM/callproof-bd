// CallProof BD v0 — pure logic shared by dashboard (inlined) and tests.
// A call: {staff, number, name, type: incoming|outgoing|missed|rejected, timestamp, durationSec}

function normalizeNumber(n) {
  return String(n || "").replace(/[^\d+]/g, "").replace(/^\+880/, "0").replace(/^880(?=1)/, "0");
}

// Missed calls with NO later outgoing call to the same number (by anyone) = pending callback.
function pendingCallbacks(calls) {
  const sorted = [...calls].sort((a, b) => a.timestamp - b.timestamp);
  const pending = [];
  for (const c of sorted) {
    if (c.type !== "missed") continue;
    const num = normalizeNumber(c.number);
    const calledBack = sorted.some(o =>
      o.type === "outgoing" && normalizeNumber(o.number) === num && o.timestamp > c.timestamp);
    if (!calledBack) pending.push(c);
  }
  return pending.sort((a, b) => b.timestamp - a.timestamp);
}

function stats(calls) {
  const incoming = calls.filter(c => c.type === "incoming").length;
  const missed = calls.filter(c => c.type === "missed").length;
  const outgoing = calls.filter(c => c.type === "outgoing").length;
  const talkSec = calls.reduce((s, c) => s + (c.durationSec || 0), 0);
  const answerRate = incoming + missed > 0 ? Math.round(100 * incoming / (incoming + missed)) : 100;
  return { total: calls.length, incoming, missed, outgoing, talkSec, answerRate };
}

function leaderboard(calls) {
  const by = {};
  for (const c of calls) {
    const s = c.staff || "Unknown";
    by[s] = by[s] || { staff: s, total: 0, missed: 0, outgoing: 0, talkSec: 0 };
    by[s].total++;
    if (c.type === "missed") by[s].missed++;
    if (c.type === "outgoing") by[s].outgoing++;
    by[s].talkSec += c.durationSec || 0;
  }
  return Object.values(by).sort((a, b) => b.talkSec - a.talkSec || b.total - a.total);
}

// Dedupe key used by server: device + number + timestamp.
function dedupeKey(device, call) {
  return [device || "", normalizeNumber(call.number), call.timestamp].join("|");
}
function dedupeBatch(existingKeys, device, calls) {
  const fresh = [];
  for (const c of calls) {
    const k = dedupeKey(device, c);
    if (!existingKeys.has(k)) { existingKeys.add(k); fresh.push(c); }
  }
  return fresh;
}

// Accept the app export format {device, officeAccount, calls:[...]} or a bare array.
function parseImport(text) {
  const data = JSON.parse(text);
  const calls = Array.isArray(data) ? data : data.calls;
  if (!Array.isArray(calls)) throw new Error("JSON e calls array nai / no calls array");
  const staff = (!Array.isArray(data) && data.device) ? data.device : "Imported";
  return calls.map(c => ({
    staff: c.staff || staff,
    number: String(c.number || ""),
    name: c.name || "",
    type: c.type || "other",
    timestamp: Number(c.timestamp) || 0,
    durationSec: Number(c.durationSec) || 0
  }));
}

if (typeof module !== "undefined") {
  module.exports = { normalizeNumber, pendingCallbacks, stats, leaderboard, dedupeKey, dedupeBatch, parseImport };
}
