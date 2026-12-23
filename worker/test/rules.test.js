// The rules, run against a throwaway in-memory database:  npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { makeServer } from "../src/server.js";

function setup() {
  const db = new DatabaseSync(":memory:"), clock = { t: Date.parse("2026-12-16T15:00:00Z") }; // a Wednesday, 10 AM Eastern
  const sql = { exec: (q, ...v) => { const rows = db.prepare(q).all(...v); return { toArray: () => rows }; } };
  const server = makeServer({ sql, adminPasscode: "open sesame", now: () => clock.t });
  const call = (body) => {
    db.exec("BEGIN");
    try { const r = server.handle(body); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
  };
  const login = (name, pin) => {
    const r = call({ type: "login", name, pin });
    assert.ok(r.token, r.message);
    return { op: (op, a = {}) => call({ type: "op", token: r.token, action: { op, ...a } }).state, sync: () => call({ type: "sync", token: r.token }), token: r.token };
  };
  const admin = login("admin", "open sesame");
  admin.op("savePerson", { name: "Mom", role: "parent", color: 1, pin: "111111" });
  admin.op("savePerson", { name: "Dad", role: "parent", color: 2, pin: "222222" });
  admin.op("savePerson", { name: "Ann", role: "kid", color: 3, pin: "3333" });
  admin.op("savePerson", { name: "Bob", role: "kid", color: 4, pin: "4444" });
  const s = admin.op("starter");
  return { clock, call, login, admin, mom: login("mom", "111111"), ann: login("Ann", "3333"), annId: s.kids[0].id, bobId: s.kids[1].id };
}

test("stars count once a parent says OK", () => {
  const { mom, ann, annId } = setup();
  const bed = ann.sync().state.kids[0].today[0];
  let s = ann.op("check", { chore: bed.id, person: annId, on: true });
  assert.equal(s.kids[0].today[0].status, "waiting");
  assert.equal(s.kids[0].stars, 0);
  assert.equal(s.waiting, undefined);
  const w = mom.sync().state.waiting.chores;
  assert.equal(w.length, 1);
  s = mom.op("approve", { id: w[0].id, ok: true });
  assert.equal(s.kids[0].stars, 2);
  mom.op("approve", { id: w[0].id, ok: true }); // twice pays once
  assert.equal(mom.sync().state.kids[0].stars, 2);
  assert.throws(() => ann.op("check", { chore: bed.id, person: annId, on: false }), /already checked/);
});

test("sent back means do it again", () => {
  const { mom, ann, annId } = setup();
  ann.op("check", { chore: ann.sync().state.kids[0].today[0].id, person: annId, on: true });
  const s = mom.op("approve", { id: mom.sync().state.waiting.chores[0].id, ok: false });
  assert.equal(s.kids[0].today[0].status, "todo");
  assert.equal(s.kids[0].stars, 0);
});

test("without the approval step stars count at once, but spent ones can't be undone", () => {
  const { mom, ann, annId } = setup();
  mom.op("setting", { key: "approve", on: false });
  const room = ann.sync().state.kids[0].today[4];
  assert.equal(ann.op("check", { chore: room.id, person: annId, on: true }).kids[0].stars, 5);
  assert.equal(ann.op("check", { chore: room.id, person: annId, on: false }).kids[0].stars, 0);
  ann.op("check", { chore: room.id, person: annId, on: true });
  mom.op("saveReward", { name: "Gum", icon: "star", note: "", cost: 5 });
  ann.op("ask", { person: annId, reward: ann.sync().state.rewards[0].id });
  assert.throws(() => ann.op("check", { chore: room.id, person: annId, on: false }), /already spent/);
});

test("kids can't act for others or as parents", () => {
  const { ann, annId, bobId, mom } = setup();
  const chore = ann.sync().state.kids[0].today[0].id, parentChore = mom.sync().state.parents.today[0];
  assert.throws(() => ann.op("check", { chore, person: bobId, on: true }), /your own/);
  assert.throws(() => ann.op("check", { chore: parentChore.id, person: parentChore.who, on: true }), /Only a parent/);
  for (const op of ["approve", "approveAll", "bonus", "saveChore", "removeChore", "handOver", "saveReward", "removeReward", "savePerson", "removePerson", "setting", "starter"])
    assert.throws(() => ann.op(op, { person: annId, stars: 50 }), /Only a parent/, op);
  assert.throws(() => ann.op("constructor"), /out of date/);
  const s = ann.sync().state;
  assert.equal(s.kids[1].stars, null);
  assert.equal(s.chores, undefined);
  mom.op("setting", { key: "kidsSeeParents", on: false });
  assert.equal(ann.sync().state.parents, null);
});

test("rewards take stars, and a no gives them back", () => {
  const { mom, ann, annId } = setup();
  mom.op("bonus", { person: annId, stars: 20 });
  const [dessert, screen] = ann.sync().state.rewards;
  assert.equal(ann.op("ask", { person: annId, reward: dessert.id }).kids[0].stars, 5);
  assert.throws(() => ann.op("ask", { person: annId, reward: screen.id }), /Not enough/);
  const id = mom.sync().state.waiting.asks[0].id;
  assert.throws(() => ann.op("answer", { id, ok: true }), /Only a parent/);
  assert.equal(mom.op("answer", { id, ok: false }).kids[0].stars, 20);
  mom.op("answer", { id, ok: false });
  assert.equal(mom.sync().state.kids[0].stars, 20);
});

test("handing a parent chore over moves today's checkmark too", () => {
  const { mom } = setup();
  const c = mom.sync().state.parents.today[0];
  mom.op("check", { chore: c.id, person: c.who, on: true });
  const s = mom.op("handOver", { chore: c.id, from: c.who }), after = s.parents.today.find(x => x.id === c.id);
  assert.notEqual(after.who, c.who);
  assert.equal(after.status, "ok");
  assert.equal(s.parents.today.length, 5);
});

test("a new day starts at midnight Eastern, and the week adds up", () => {
  const { clock, ann, annId } = setup();
  for (const c of ann.sync().state.kids[0].today) ann.op("check", { chore: c.id, person: annId, on: true });
  clock.t = Date.parse("2026-12-17T04:59:00Z");
  assert.equal(ann.sync().state.today, "2026-12-16");
  clock.t = Date.parse("2026-12-17T05:00:00Z");
  const s = ann.sync().state;
  assert.equal(s.today, "2026-12-17");
  assert.ok(s.kids[0].today.every(c => c.status === "todo"));
  assert.deepEqual(s.kids[0].week.map(d => [d.done, d.total]), [[0, 0], [0, 0], [5, 5], [0, 5], [0, 5], [0, 5], [0, 5]]);
  assert.equal(s.week[0], "2026-12-14");
});

test("a one-time chore waits until it's done, then goes away", () => {
  const { clock, mom, annId } = setup();
  mom.op("saveChore", { grp: "kid", name: "Rake leaves", icon: "tree", stars: 8, who: [annId], once: "2026-12-16" });
  const find = () => mom.sync().state.kids[0].today.find(c => c.name === "Rake leaves");
  clock.t += 2 * 864e5;
  assert.equal(find().status, "todo");
  mom.op("check", { chore: find().id, person: annId, on: true });
  assert.equal(find().status, "ok");
  clock.t += 864e5;
  assert.equal(find(), undefined);
  clock.t += 7 * 864e5;
  assert.equal(find(), undefined);
});

test("logins: wrong PINs pause the name, and a new PIN logs other devices out", () => {
  const { call, clock, ann, mom, annId } = setup();
  for (let i = 0; i < 5; i++) assert.match(call({ type: "login", name: "ann", pin: "0000" }).message, /don't match/);
  assert.match(call({ type: "login", name: "ann", pin: "3333" }).message, /Too many/);
  assert.match(call({ type: "login", name: "nobody", pin: "3333" }).message, /don't match/);
  clock.t += 5 * 60000 + 1;
  assert.ok(call({ type: "login", name: "ann", pin: "3333" }).token);
  mom.op("savePerson", { id: annId, name: "Ann", color: 3, pin: "9999" });
  assert.deepEqual(ann.sync(), { error: "login" });
  assert.throws(() => mom.op("savePerson", { name: "ANN", role: "kid", color: 1, pin: "1234" }), /already has/);
  assert.throws(() => mom.op("savePerson", { name: "Gran", role: "parent", color: 1, pin: "1234" }), /6 to 12/);
});

test("removing people keeps the chores tidy", () => {
  const { mom, annId, bobId, ann } = setup();
  const dad = mom.sync().state.parents.people[1].id;
  let s = mom.op("removePerson", { id: dad });
  assert.equal(s.parents.today.length, 5);
  mom.op("removePerson", { id: annId });
  assert.deepEqual(ann.sync(), { error: "login" });
  s = mom.op("removePerson", { id: bobId });
  assert.equal(s.chores.filter(c => c.grp === "kid").length, 0);
});

test("payday: gross minus taxes goes to the bank, taxes to the family fund, once", () => {
  const { mom, ann, annId, clock } = setup();
  const room = ann.sync().state.kids[0].today[4], bed = ann.sync().state.kids[0].today[0]; // $1.50 and $0.50
  ann.op("check", { chore: room.id, person: annId, on: true });
  assert.throws(() => mom.op("payday"), /No approved/);
  mom.op("approveAll", { ids: mom.sync().state.waiting.chores.map(d => d.id) });
  ann.op("check", { chore: bed.id, person: annId, on: true }); // still waiting: it's for the next paycheck
  let m = ann.sync().state.kids[0].money;
  assert.deepEqual([m.next.gross, m.next.lines.map(l => l.cents), m.next.net, m.waiting], [150, [15, 9, 2], 124, 50]);
  const s = mom.op("payday");
  assert.throws(() => mom.op("payday"), /No approved/);
  assert.throws(() => mom.op("check", { chore: room.id, person: annId, on: false }), /already on a paycheck/);
  m = ann.sync().state.kids[0].money;
  assert.equal(m.cash, 124);
  assert.equal(m.next.gross, 0);
  assert.deepEqual([m.stubs[0].gross, m.stubs[0].net, m.stubs[0].items[0].name], [150, 124, "Tidy your room"]);
  assert.equal(s.fund.cents, 26);
  mom.op("removeTax", { id: s.taxes[0].id }); // changing taxes never rewrites an old paycheck
  assert.equal(ann.sync().state.kids[0].money.stubs[0].lines.length, 3);
  assert.equal(ann.sync().state.kids[1].money, null);
  clock.t += 864e5;
});

test("money can't go below zero, and only parents move it", () => {
  const { mom, ann, annId, bobId } = setup();
  mom.op("cash", { person: annId, cents: 1000, note: "Birthday" });
  assert.throws(() => mom.op("cash", { person: annId, cents: -1001 }), /only has \$10\.00/);
  assert.equal(mom.op("cash", { person: annId, cents: -400 }).kids[0].money.cash, 600);
  assert.throws(() => mom.op("cash", { person: annId, cents: 1.5 }), /must be from/);
  assert.throws(() => mom.op("spendFund", { cents: 1, note: "Pizza" }), /only has/);
  assert.throws(() => mom.op("saveTax", { name: "Greed", rate: 8000, why: "" }), /90%/);
  for (const op of ["payday", "cash", "spendFund", "saveTax", "removeTax", "setPay"]) assert.throws(() => ann.op(op, { person: annId, cents: 500 }), /Only a parent/, op);
  assert.equal(ann.op("goal", { person: annId, name: "Skateboard", cents: 4500 }).kids[0].money.goal.cents, 4500);
  assert.throws(() => ann.op("goal", { person: bobId, name: "x", cents: 1 }), /your own/);
});

test("the week lists each day's chores, for parents too", () => {
  const { ann, annId } = setup();
  ann.op("check", { chore: ann.sync().state.kids[0].today[0].id, person: annId, on: true });
  const s = ann.sync().state;
  assert.deepEqual(s.kids[0].week[2].items.map(i => i.status), ["waiting", "todo", "todo", "todo", "todo"]);
  assert.equal(s.parents.people[0].week[2].total, 3);
});

test("a once-a-week chore is kept, and shows up on its day", () => {
  const { clock, mom, annId } = setup(); // it's Wednesday
  mom.op("saveChore", { grp: "kid", name: "Wash the car", icon: "car", stars: 4, who: [annId], days: "6" });
  const due = () => mom.sync().state.kids[0].today.some(c => c.name === "Wash the car");
  assert.equal(due(), false);
  assert.ok(mom.sync().state.chores.some(c => c.name === "Wash the car" && c.days === "6"));
  clock.t += 3 * 864e5;
  assert.equal(due(), true);
  clock.t += 864e5;
  assert.equal(due(), false);
  clock.t += 6 * 864e5;
  assert.equal(due(), true);
});
