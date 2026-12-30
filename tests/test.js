const assert = require("assert");
const L = require("./logic.js");
let n = 0;
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, msg); n++; };

const T = 1767000000000;
const calls = [
  { staff: "Rahim", number: "01712345678", type: "missed",   timestamp: T,        durationSec: 0 },
  { staff: "Rahim", number: "+8801712345678", type: "outgoing", timestamp: T + 60000, durationSec: 120 },
  { staff: "Karim", number: "01898765432", type: "missed",   timestamp: T + 1000, durationSec: 0 },
  { staff: "Karim", number: "01911112222", type: "incoming", timestamp: T + 2000, durationSec: 300 },
  { staff: "Rahim", number: "01633334444", type: "incoming", timestamp: T + 3000, durationSec: 60 },
];

// normalize
eq(L.normalizeNumber("+880 1712-345678"), "01712345678");
eq(L.normalizeNumber("8801712345678"), "01712345678");

// callback board: Rahim's missed was called back (+880 form matches), Karim's still pending
const pending = L.pendingCallbacks(calls);
eq(pending.length, 1);
eq(pending[0].number, "01898765432");

// outgoing BEFORE the missed call does not clear it
eq(L.pendingCallbacks([
  { staff: "A", number: "01700000000", type: "outgoing", timestamp: T, durationSec: 10 },
  { staff: "A", number: "01700000000", type: "missed", timestamp: T + 5000, durationSec: 0 },
]).length, 1);

// stats
const s = L.stats(calls);
eq(s.total, 5); eq(s.missed, 2); eq(s.incoming, 2); eq(s.outgoing, 1);
eq(s.talkSec, 480); eq(s.answerRate, 50);
eq(L.stats([]).answerRate, 100);

// leaderboard sorted by talk time
const lb = L.leaderboard(calls);
eq(lb[0].staff, "Karim"); eq(lb[0].talkSec, 300); eq(lb[1].staff, "Rahim");

// dedupe: same batch twice adds nothing the second time
const keys = new Set();
eq(L.dedupeBatch(keys, "dev1", calls).length, 5);
eq(L.dedupeBatch(keys, "dev1", calls).length, 0);
eq(L.dedupeBatch(keys, "dev2", calls).length, 5); // other device = separate

// import: app export format
const imported = L.parseImport(JSON.stringify({
  device: "Samsung SM-A155F (abc123)", officeAccount: "sim1",
  calls: [{ number: "01712345678", name: "Customer", type: "missed", timestamp: T, durationSec: 0 }]
}));
eq(imported.length, 1);
eq(imported[0].staff, "Samsung SM-A155F (abc123)");
eq(imported[0].type, "missed");
assert.throws(() => L.parseImport('{"nope":1}')); n++;

console.log(`PASS ${n} assertions`);
