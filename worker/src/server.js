// Chore Champs: all the rules (logins, permissions, chores, stars, rewards, pay and taxes).
//
// Everything is decided here, never in the page: the page only draws what viewFor() returns and sends ops.
// makeServer() gets a SQLite handle shaped like a Durable Object's (sql.exec(query, ...values).toArray()).
// index.js runs each request in one transaction, so an op that throws saves nothing.

import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

export const VERSION = "2026-12-23-paychecks"; // must match VERSION in index.html

const PIN_ROUNDS = 100000;
const SESSION_DAYS = 90;
const TRIES = 5;                 // wrong PINs before a pause; each further miss doubles the pause
const PAUSE_MS = 5 * 60000, PAUSE_MAX = 24 * 3600000;
const COLORS = 8;                // how many avatar colors the page has
const DEFAULTS = { approve: true, kidsSeeParents: true };

/** A refusal the person should see. */
class Oops extends Error {}
const no = (message) => { throw new Oops(message); };

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const same = (a, b) => timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
const newId = (p) => p + randomBytes(8).toString("hex");
const pinHash = (pin, salt) => pbkdf2Sync(String(pin), salt, PIN_ROUNDS, 32, "sha256").toString("hex");

// ---------- Days are "YYYY-MM-DD" in the family's time zone ----------
const addDays = (day, n) => new Date(Date.parse(day + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const weekday = (day) => new Date(day + "T12:00:00Z").getUTCDay(); // 0 = Sunday
const monday = (day) => addDays(day, -((weekday(day) + 6) % 7));

// ---------- Checking what people type ----------
const text = (v, max, what) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (what && !s) no(`${what} can't be empty.`);
  if (s.length > max) no(`${what || "That"} is too long.`);
  return s;
};
const whole = (v, lo, hi, what) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) no(`${what} must be a whole number from ${lo} to ${hi}.`);
  return n;
};
const longText = (v, max, what) => { // keeps line breaks
  const s = String(v ?? "").replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (s.length > max) no(`${what} is too long.`);
  return s;
};
// Money is always whole cents. Tax rates are hundredths of a percent, so 6.2% is 620.
const MAX_PAY = 10000, MAX_CASH = 1000000, MAX_RATE = 9000;
const usd = (c) => (c < 0 ? "-" : "") + "$" + (Math.abs(c) / 100).toFixed(2);
const cents = (v, lo, hi, what) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) no(`${what} must be from ${usd(lo)} to ${usd(hi)}.`);
  return n;
};
/** Splits gross pay into each tax and what's left to take home. */
function withhold(gross, taxes) {
  let left = gross;
  const lines = taxes.map(t => { const c = Math.min(left, Math.round(gross * t.rate / 10000)); left -= c; return { name: t.name, rate: t.rate, cents: c }; });
  return { gross, lines, tax: gross - left, net: left };
}
const iconKey = (v) => (/^[a-z]{1,12}$/.test(String(v)) ? String(v) : "star");

// name, picture, stars, pay in cents, steps
const STARTER_KIDS = [
  ["Make your bed", "bed", 2, 50, "Pull up the sheets and blanket\nPut the pillow at the top\nNo toys or clothes left on it"],
  ["Clear your dishes", "plate", 2, 50, "Scrape food into the trash\nRinse your plate and cup\nPut them in the dishwasher"],
  ["Feed the pet", "bowl", 3, 75, "One scoop of food\nFresh water in the bowl\nPut the food bag away"],
  ["Water the plants", "plant", 3, 75, "Feel the soil first\nWater until the soil is damp\nWipe up any drips"],
  ["Tidy your room", "trash", 5, 150, "Dirty clothes in the hamper\nToys and books put away\nTrash in the trash can\nFloor clear"]];
const STARTER_PARENTS = [["Pack lunches", "lunch", "By 7:30 AM", "Check for school trips\nRefill water bottles"], ["Take out trash", "trash", "By 8 AM", "Kitchen and bathrooms\nNew bags in every can"],
  ["Buy groceries", "cart", "After work", "Check the fridge first\nBring the list"], ["Cook dinner", "pot", "By 6 PM", ""], ["Fold laundry", "shirt", "Tonight", "Fold it, then put it away"]];
const STARTER_TAXES = [
  ["Income tax", 1000, "Pays for things everyone shares: roads, schools, parks and firefighters."],
  ["Social Security", 620, "Sends money to grandparents who have retired. One day it can help you too."],
  ["Medicare", 145, "Helps older people pay for doctors and hospitals."]];
const STARTER_REWARDS = [["Pick tonight's dessert", "icecream", "Anytime", 15], ["30 min extra screen time", "screen", "Weekends only", 20],
  ["Choose family movie", "movie", "Friday night", 30], ["Stay up 30 min late", "moon", "Needs a parent OK", 40], ["Trip to the park", "tree", "Weekends only", 60]];

export function makeServer({ sql, tz = "America/New_York", adminPasscode = "", now = () => Date.now() }) {
  const all = (q, ...v) => sql.exec(q, ...v).toArray();
  const one = (q, ...v) => all(q, ...v)[0] || null;
  const run = (q, ...v) => { sql.exec(q, ...v); };

  for (const t of [
    `people (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, color INTEGER NOT NULL, stars INTEGER NOT NULL DEFAULT 0, salt TEXT NOT NULL, pin TEXT NOT NULL, created INTEGER NOT NULL)`,
    `sessions (hash TEXT PRIMARY KEY, who TEXT NOT NULL, expires INTEGER NOT NULL)`,
    `fails (name TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL, at INTEGER NOT NULL)`,
    // grp: "kid" (each person in who does their own) or "parent" (who holds the one owner). days: "0123456" digits, or once: a day.
    `chores (id TEXT PRIMARY KEY, grp TEXT NOT NULL, name TEXT NOT NULL, icon TEXT NOT NULL, stars INTEGER NOT NULL, due TEXT NOT NULL, who TEXT NOT NULL, days TEXT NOT NULL, once TEXT, starts TEXT NOT NULL, ends TEXT, created INTEGER NOT NULL)`,
    // status: "waiting" (for a parent's OK) or "ok" (stars paid). ok_by: the parent, or "auto".
    `done (id TEXT PRIMARY KEY, chore TEXT NOT NULL, person TEXT NOT NULL, day TEXT NOT NULL, stars INTEGER NOT NULL, status TEXT NOT NULL, ok_by TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE (chore, person, day))`,
    `rewards (id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL, note TEXT NOT NULL, cost INTEGER NOT NULL, created INTEGER NOT NULL)`,
    // status: "asked" (stars already taken), "given", or "declined" (stars returned)
    `asks (id TEXT PRIMARY KEY, person TEXT NOT NULL, name TEXT NOT NULL, icon TEXT NOT NULL, cost INTEGER NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL)`,
    `settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `taxes (id TEXT PRIMARY KEY, name TEXT NOT NULL, rate INTEGER NOT NULL, why TEXT NOT NULL, created INTEGER NOT NULL)`,
    // A paycheck as it was on payday. lines: each tax taken; items: what was paid for.
    `stubs (id TEXT PRIMARY KEY, person TEXT NOT NULL, day TEXT NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL, gross INTEGER NOT NULL, net INTEGER NOT NULL, lines TEXT NOT NULL, items TEXT NOT NULL, at INTEGER NOT NULL)`,
    `cash (id TEXT PRIMARY KEY, person TEXT NOT NULL, cents INTEGER NOT NULL, note TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL)`,
    `fund (id TEXT PRIMARY KEY, cents INTEGER NOT NULL, note TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL)`
  ]) run(`CREATE TABLE IF NOT EXISTS ${t}`);
  // Added after the first version. A database that's already in use gains them the next time the server starts.
  for (const [table, col, def] of [["people", "cash", "INTEGER NOT NULL DEFAULT 0"], ["people", "goal", "TEXT NOT NULL DEFAULT ''"], ["people", "goal_cents", "INTEGER NOT NULL DEFAULT 0"],
    ["chores", "pay", "INTEGER NOT NULL DEFAULT 0"], ["chores", "steps", "TEXT NOT NULL DEFAULT ''"],
    ["done", "pay", "INTEGER NOT NULL DEFAULT 0"], ["done", "stub", "TEXT"]]) // stub: the paycheck this chore was paid on
    if (!all(`SELECT name FROM pragma_table_info('${table}')`).some(c => c.name === col)) run(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  run("CREATE INDEX IF NOT EXISTS done_day ON done (day)");
  run("CREATE INDEX IF NOT EXISTS done_status ON done (status)");

  const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const today = () => dayFmt.format(now());
  const setting = (k) => { const r = one("SELECT value FROM settings WHERE key = ?", k); return r ? r.value === "1" : DEFAULTS[k]; };
  const people = (role) => all("SELECT id, name, role, color, stars FROM people WHERE role = ? ORDER BY created, id", role);
  const person = (id) => one("SELECT id, name, role, color, stars FROM people WHERE id = ?", String(id ?? ""));
  const chore = (id) => { const c = one("SELECT * FROM chores WHERE id = ? AND ends IS NULL", String(id ?? "")); return c && { ...c, who: JSON.parse(c.who) }; };
  const nextStamp = (table) => Math.max(now(), (one(`SELECT MAX(created) AS m FROM ${table}`).m || 0) + 1); // keeps things in the order they were added
  const pay = (id, n) => run("UPDATE people SET stars = stars + ? WHERE id = ?", n, id);

  // ---------- Money ----------
  const taxes = () => all("SELECT id, name, rate, why FROM taxes ORDER BY created");
  // Like stars: a balance on the person, changed only here, with a line in their history each time.
  function moveCash(id, n, note) {
    run("UPDATE people SET cash = cash + ? WHERE id = ?", n, id);
    run("INSERT INTO cash (id, person, cents, note, day, at) VALUES (?, ?, ?, ?, ?, ?)", newId("m"), id, n, note, today(), now());
  }
  const moveFund = (n, note) => run("INSERT INTO fund (id, cents, note, day, at) VALUES (?, ?, ?, ?, ?)", newId("f"), n, note, today(), now());
  const fundTotal = () => one("SELECT COALESCE(SUM(cents), 0) AS n FROM fund").n;
  // Approved chores that haven't been on a paycheck yet.
  const unpaid = (id) => all("SELECT d.id, d.day, d.pay, c.name, c.icon FROM done d JOIN chores c ON c.id = d.chore WHERE d.person = ? AND d.status = 'ok' AND d.stub IS NULL AND d.pay > 0 ORDER BY d.day, d.at", id);
  function itemize(list) {
    const by = new Map();
    for (const d of list) { const k = d.name + "|" + d.pay, x = by.get(k) || { name: d.name, icon: d.icon, pay: d.pay, n: 0 }; x.n++; by.set(k, x); }
    return [...by.values()];
  }
  function moneyOf(id, tx) {
    const list = unpaid(id), p = one("SELECT cash, goal, goal_cents FROM people WHERE id = ?", id);
    return {
      cash: p.cash, goal: p.goal ? { name: p.goal, cents: p.goal_cents } : null,
      next: { ...withhold(list.reduce((s, d) => s + d.pay, 0), tx), items: itemize(list) },
      waiting: one("SELECT COALESCE(SUM(pay), 0) AS n FROM done WHERE person = ? AND status = 'waiting'", id).n,
      stubs: all("SELECT id, day, first, last, gross, net, lines, items FROM stubs WHERE person = ? ORDER BY at DESC LIMIT 12", id).map(x => ({ ...x, lines: JSON.parse(x.lines), items: JSON.parse(x.items) })),
      log: all("SELECT cents, note, day FROM cash WHERE person = ? ORDER BY at DESC LIMIT 15", id),
      ever: one("SELECT COALESCE(SUM(gross), 0) AS gross, COALESCE(SUM(net), 0) AS net FROM stubs WHERE person = ?", id)
    };
  }

  // ---------- Logins ----------
  const adminWho = () => "admin:" + sha("admin|" + adminPasscode).slice(0, 24); // changing the passcode ends admin logins
  function session(token) {
    if (!token) return null;
    const hash = sha(token), s = one("SELECT who, expires FROM sessions WHERE hash = ?", hash);
    if (!s || s.expires < now()) return null;
    let me;
    if (s.who.startsWith("admin:")) me = adminPasscode && s.who === adminWho() ? { id: "admin", name: "Admin", role: "parent", color: 0, admin: true } : null;
    else { const p = person(s.who); me = p && { id: p.id, name: p.name, role: p.role, color: p.color, admin: false }; }
    if (!me) return null;
    if (s.expires < now() + (SESSION_DAYS - 1) * 864e5) run("UPDATE sessions SET expires = ? WHERE hash = ?", now() + SESSION_DAYS * 864e5, hash);
    return { ...me, hash };
  }
  function startSession(who) {
    const token = randomBytes(32).toString("base64url");
    run("DELETE FROM sessions WHERE expires < ?", now());
    run("INSERT INTO sessions (hash, who, expires) VALUES (?, ?, ?)", sha(token), who, now() + SESSION_DAYS * 864e5);
    return token;
  }
  // Counted for every name, real or not, and with the same work and wording, so guessing never reveals who's in the family.
  function login(body) {
    const name = String(body.name ?? "").trim().toLowerCase().slice(0, 40), pin = String(body.pin ?? "").slice(0, 200);
    const f = one("SELECT n, until FROM fails WHERE name = ?", name);
    if (f && f.until > now()) return { error: "no", message: `Too many tries. Wait ${wait(f.until - now())} and try again.` };
    if (name === "admin" && !adminPasscode) return { error: "no", message: "The server has no admin passcode yet. See the README." };
    const p = name === "admin" ? null : one("SELECT id, salt, pin FROM people WHERE lower(name) = ?", name);
    const ok = name === "admin" ? same(pin, adminPasscode) : same(pinHash(pin, p ? p.salt : "nobody"), p ? p.pin : "");
    if (!ok) {
      const n = (f ? f.n : 0) + 1, until = n >= TRIES ? now() + Math.min(PAUSE_MS * 2 ** (n - TRIES), PAUSE_MAX) : 0;
      run("DELETE FROM fails WHERE at < ?", now() - 7 * 864e5);
      run("INSERT INTO fails (name, n, until, at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET n = excluded.n, until = excluded.until, at = excluded.at", name, n, until, now());
      return { error: "no", message: "That name and PIN don't match." };
    }
    run("DELETE FROM fails WHERE name = ?", name);
    const token = startSession(p ? p.id : adminWho());
    return { token, state: viewFor(session(token)) };
  }
  const wait = (ms) => { const m = Math.ceil(ms / 60000); return m < 60 ? `${m} minute${m === 1 ? "" : "s"}` : `about ${Math.ceil(m / 60)} hour${m > 60 ? "s" : ""}`; };
  function checkPin(pin, role) {
    const min = role === "parent" ? 6 : 4;
    if (!new RegExp(`^\\d{${min},12}$`).test(String(pin ?? ""))) no(`A ${role === "parent" ? "parent" : "kid"}'s PIN is ${min} to 12 digits.`);
    return String(pin);
  }

  // ---------- What's due when ----------
  // once chores stay on the list until they're done; doneOn is the day this person did it (if they did).
  function isDue(c, who, day, doneOn) {
    if (!c.who.includes(who) || day < c.starts || (c.ends && day >= c.ends)) return false;
    if (!c.once) return c.days.includes(String(weekday(day)));
    if (doneOn) return day === doneOn;
    const t = today();
    return day === (c.once > t ? c.once : t);
  }

  // ---------- Everything one person's page shows ----------
  function viewFor(me) {
    const t = today(), from = monday(t), days = Array.from({ length: 7 }, (_, i) => addDays(from, i));
    const parent = me.role === "parent";
    const chores = all("SELECT * FROM chores WHERE ends IS NULL OR ends > ? ORDER BY created, id", from).map(c => ({ ...c, who: JSON.parse(c.who) }));
    const week = all("SELECT * FROM done WHERE day >= ?", from);
    const onceDone = all("SELECT d.* FROM done d JOIN chores c ON c.id = d.chore WHERE c.once IS NOT NULL AND c.ends IS NULL AND d.day < ?", from);
    const doneBy = new Map([...onceDone, ...week].map(d => [`${d.chore}|${d.person}|${d.day}`, d]));
    const onceOn = new Map([...onceDone, ...week].map(d => [`${d.chore}|${d.person}`, d.day]));
    const due = (c, who, day) => isDue(c, who, day, c.once ? onceOn.get(`${c.id}|${who}`) : null);
    const tx = taxes();
    const row = (c, who) => {
      const d = doneBy.get(`${c.id}|${who}|${t}`);
      return { id: c.id, name: c.name, icon: c.icon, stars: c.stars, due: c.due, pay: d ? d.pay : c.pay, net: withhold(d ? d.pay : c.pay, tx).net, steps: c.steps, days: c.days, once: c.once, status: d ? d.status : "todo" };
    };
    const summary = (p, grp) => {
      const mine = week.filter(d => d.person === p.id), list = chores.filter(c => c.grp === grp);
      return days.map(day => {
        const did = mine.filter(d => d.day === day), gone = did.filter(d => !list.some(c => c.id === d.chore && due(c, p.id, day)));
        // every chore that was on that day's list, plus any that were done and have since moved or been changed
        const items = list.filter(c => due(c, p.id, day)).map(c => { const d = did.find(x => x.chore === c.id); return { name: c.name, icon: c.icon, status: d ? d.status : "todo" }; })
          .concat(gone.map(d => { const c = one("SELECT name, icon FROM chores WHERE id = ?", d.chore); return { name: c.name, icon: c.icon, status: d.status }; }));
        return { day, done: did.length, total: items.length, items };
      });
    };
    const kids = people("kid").map(p => {
      const own = parent || p.id === me.id;
      return {
        id: p.id, name: p.name, color: p.color, week: summary(p, "kid"),
        earned: week.filter(d => d.person === p.id && d.status === "ok").reduce((s, d) => s + d.stars, 0),
        waiting: own ? one("SELECT COUNT(*) AS n FROM done WHERE person = ? AND status = 'waiting'", p.id).n : 0,
        stars: own ? p.stars : null, // brothers and sisters don't see each other's balance
        today: own ? chores.filter(c => c.grp === "kid" && due(c, p.id, t)).map(c => row(c, p.id)) : [],
        money: own ? moneyOf(p.id, tx) : null,
        asks: own ? all("SELECT id, name, icon, cost, status, at FROM asks WHERE person = ? ORDER BY at DESC LIMIT 5", p.id) : []
      };
    });
    const view = {
      version: VERSION, rev: Number((one("SELECT value FROM settings WHERE key = 'rev'") || {}).value || 0), tz, today: t, week: days, me: { id: me.id, name: me.name, role: me.role, color: me.color, admin: me.admin },
      settings: { approve: setting("approve"), kidsSeeParents: setting("kidsSeeParents") },
      kids, rewards: all("SELECT id, name, icon, note, cost FROM rewards ORDER BY cost, created"), parents: null,
      taxes: tx, fund: { cents: fundTotal(), log: all("SELECT cents, note, day FROM fund ORDER BY at DESC LIMIT 10") }
    };
    if (parent || view.settings.kidsSeeParents) {
      const list = people("parent").map(p => ({ id: p.id, name: p.name, color: p.color, week: summary(p, "parent") }));
      view.parents = { people: list, today: list.flatMap(p => chores.filter(c => c.grp === "parent" && due(c, p.id, t)).map(c => ({ ...row(c, p.id), who: p.id, at: c.created })))
        .sort((a, b) => a.at - b.at) };
    }
    if (parent) {
      view.waiting = {
        chores: all("SELECT d.id, d.person, d.day, d.stars, d.pay, c.name, c.icon FROM done d JOIN chores c ON c.id = d.chore WHERE d.status = 'waiting' ORDER BY d.at"),
        asks: all("SELECT id, person, name, icon, cost FROM asks WHERE status = 'asked' ORDER BY at")
      };
      view.chores = chores.filter(c => !c.ends).map(({ id, grp, name, icon, stars, due, who, days, once, pay, steps }) => ({ id, grp, name, icon, stars, due, who, days, once, pay, steps }));
    }
    return view;
  }

  // ---------- Ops ----------
  const needParent = (me) => { if (me.role !== "parent") no("Only a parent can do that."); };
  const someKid = (id) => { const p = person(id); if (!p || p.role !== "kid") no("That person isn't here anymore."); return p; };

  const ops = {
    // A chore's checkmark, for today.
    check(me, a) {
      const c = chore(a.chore), p = person(a.person), t = today();
      if (!c || !p || c.grp !== p.role) no("That chore isn't there anymore.");
      if (c.grp === "parent") needParent(me);
      else if (me.role !== "parent" && me.id !== p.id) no("You can only check off your own chores.");
      const d = one("SELECT * FROM done WHERE chore = ? AND person = ? AND day = ?", c.id, p.id, t);
      if (!!d === !!a.on) return; // already that way (a double tap, or someone else was first)
      if (a.on) {
        const last = c.once ? one("SELECT day FROM done WHERE chore = ? AND person = ?", c.id, p.id) : null;
        if (!isDue(c, p.id, t, last && last.day)) no("That chore isn't on today's list.");
        const auto = c.grp === "parent" || me.role === "parent" || !setting("approve");
        run("INSERT INTO done (id, chore, person, day, stars, pay, status, ok_by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          newId("d"), c.id, p.id, t, c.stars, c.pay, auto ? "ok" : "waiting", auto ? (me.role === "parent" ? me.id : "auto") : "", now());
        if (auto) pay(p.id, c.stars);
        return;
      }
      if (d.stub) no("That one was already on a paycheck.");
      if (d.status === "ok" && me.role !== "parent") {
        if (d.ok_by !== "auto") no("A parent already checked this one.");
        if (p.stars < d.stars) no("You already spent those stars.");
      }
      if (d.status === "ok") pay(p.id, -d.stars);
      run("DELETE FROM done WHERE id = ?", d.id);
    },
    approve(me, a) {
      needParent(me);
      const d = one("SELECT * FROM done WHERE id = ? AND status = 'waiting'", String(a.id));
      if (!d) return; // the other parent got to it first
      if (!a.ok) { run("DELETE FROM done WHERE id = ?", d.id); return; } // back on the to-do list
      run("UPDATE done SET status = 'ok', ok_by = ? WHERE id = ?", me.id, d.id);
      pay(d.person, d.stars);
    },
    approveAll(me, a) {
      needParent(me);
      // only the ones that were on the screen, not any that came in meanwhile
      for (const id of (Array.isArray(a.ids) ? a.ids : []).slice(0, 500)) ops.approve(me, { id, ok: true });
    },
    ask(me, a) {
      const p = someKid(a.person);
      if (me.role !== "parent" && me.id !== p.id) no("You can only spend your own stars.");
      const r = one("SELECT * FROM rewards WHERE id = ?", String(a.reward));
      if (!r) no("That reward isn't in the shop anymore.");
      if (r.cost > p.stars) no("Not enough stars yet.");
      pay(p.id, -r.cost);
      run("INSERT INTO asks (id, person, name, icon, cost, status, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        newId("a"), p.id, r.name, r.icon, r.cost, me.role === "parent" ? "given" : "asked", now());
    },
    // A parent says yes or no; a kid can take their own request back.
    answer(me, a) {
      const x = one("SELECT * FROM asks WHERE id = ? AND status = 'asked'", String(a.id));
      if (!x) return;
      if (me.role !== "parent" && (a.ok || x.person !== me.id)) no("Only a parent can do that.");
      run("UPDATE asks SET status = ? WHERE id = ?", a.ok ? "given" : "declined", x.id);
      if (!a.ok) pay(x.person, x.cost);
    },
    bonus(me, a) {
      needParent(me);
      const p = someKid(a.person), n = whole(a.stars, -500, 500, "Stars");
      if (p.stars + n < 0) no(`${p.name} only has ${p.stars} stars.`);
      pay(p.id, n);
    },
    saveChore(me, a) {
      needParent(me);
      const old = a.id ? chore(a.id) : null;
      if (a.id && !old) no("That chore isn't there anymore.");
      const grp = old ? old.grp : a.grp === "parent" ? "parent" : "kid";
      const allowed = new Set(people(grp).map(p => p.id)), who = [...new Set(Array.isArray(a.who) ? a.who.map(String) : [])].filter(id => allowed.has(id));
      if (!who.length) no("Pick who does this chore.");
      if (grp === "parent") who.length = 1;
      const name = text(a.name, 60, "The chore's name"), due = text(a.due, 30), stars = grp === "kid" ? whole(a.stars, 0, 100, "Stars") : 0;
      // a page from before pay existed doesn't send these: leave them as they were
      const pay = grp !== "kid" ? 0 : a.pay === undefined ? (old ? old.pay : 0) : cents(a.pay, 0, MAX_PAY, "Pay");
      const steps = a.steps === undefined ? (old ? old.steps : "") : longText(a.steps, 600, "The list of steps");
      const once = a.once ? String(a.once) : null;
      if (once && (!/^\d{4}-\d\d-\d\d$/.test(once) || isNaN(Date.parse(once)))) no("Pick a day for this chore.");
      const days = once ? "" : [...new Set(String(a.days ?? "").replace(/[^0-6]/g, ""))].sort().join("");
      if (!once && !days) no("Pick at least one day.");
      if (old) run("UPDATE chores SET name = ?, icon = ?, stars = ?, due = ?, who = ?, days = ?, once = ?, pay = ?, steps = ? WHERE id = ?", name, iconKey(a.icon), stars, due, JSON.stringify(who), days, once, pay, steps, old.id);
      else addChore({ grp, name, icon: iconKey(a.icon), stars, due, who, days, once, pay, steps });
    },
    // Pay for many chores at once: [{ id, pay }].
    setPay(me, a) {
      needParent(me);
      for (const x of (Array.isArray(a.list) ? a.list : []).slice(0, 300)) {
        const c = chore(x && x.id);
        if (c && c.grp === "kid") run("UPDATE chores SET pay = ? WHERE id = ?", cents(x.pay, 0, MAX_PAY, `Pay for ${c.name}`), c.id);
      }
    },
    // Every kid's approved chores become a paycheck: tax goes to the family fund, the rest to their bank.
    payday(me) {
      needParent(me);
      const tx = taxes();
      let paid = 0, tax = 0;
      for (const p of people("kid")) {
        const list = unpaid(p.id);
        if (!list.length) continue;
        const w = withhold(list.reduce((s, d) => s + d.pay, 0), tx), id = newId("s");
        run("INSERT INTO stubs (id, person, day, first, last, gross, net, lines, items, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          id, p.id, today(), list[0].day, list[list.length - 1].day, w.gross, w.net, JSON.stringify(w.lines), JSON.stringify(itemize(list)), now());
        for (const d of list) run("UPDATE done SET stub = ? WHERE id = ?", id, d.id);
        moveCash(p.id, w.net, "Paycheck");
        tax += w.tax; paid++;
      }
      if (!paid) no("No approved chores to pay for yet.");
      if (tax) moveFund(tax, "Taxes from payday"); // one line, so it doesn't show who earned what
    },
    // Real money handed over (minus), or birthday money and such put in (plus).
    cash(me, a) {
      needParent(me);
      const p = someKid(a.person), n = cents(a.cents, -MAX_CASH, MAX_CASH, "The amount"), has = one("SELECT cash FROM people WHERE id = ?", p.id).cash;
      if (!n) no("Enter an amount.");
      if (has + n < 0) no(`${p.name} only has ${usd(has)}.`);
      moveCash(p.id, n, text(a.note, 60) || (n < 0 ? "Cash paid out" : "Money added"));
    },
    // What a kid is saving for. An empty name clears it.
    goal(me, a) {
      const p = someKid(a.person);
      if (me.role !== "parent" && me.id !== p.id) no("You can only set your own goal.");
      const name = text(a.name, 40);
      run("UPDATE people SET goal = ?, goal_cents = ? WHERE id = ?", name, name ? cents(a.cents, 1, MAX_CASH, "The price") : 0, p.id);
    },
    spendFund(me, a) {
      needParent(me);
      const n = cents(a.cents, 1, MAX_CASH, "The amount"), has = fundTotal();
      if (n > has) no(`The family fund only has ${usd(has)}.`);
      moveFund(-n, text(a.note, 60, "What it's for"));
    },
    saveTax(me, a) {
      needParent(me);
      const v = [text(a.name, 30, "The tax's name"), whole(a.rate, 0, MAX_RATE, "The rate"), text(a.why, 160)];
      const others = taxes().filter(t => t.id !== a.id);
      if (others.reduce((s, t) => s + t.rate, v[1]) > MAX_RATE) no("All the taxes together can't be more than 90%.");
      if (!a.id) { if (others.length >= 8) no("That's plenty of taxes."); run("INSERT INTO taxes (name, rate, why, id, created) VALUES (?, ?, ?, ?, ?)", ...v, newId("t"), nextStamp("taxes")); return; }
      if (!one("SELECT id FROM taxes WHERE id = ?", String(a.id))) no("That tax isn't there anymore.");
      run("UPDATE taxes SET name = ?, rate = ?, why = ? WHERE id = ?", ...v, String(a.id));
    },
    removeTax(me, a) { needParent(me); run("DELETE FROM taxes WHERE id = ?", String(a.id)); },
    removeChore(me, a) {
      needParent(me);
      run("UPDATE chores SET ends = ? WHERE id = ? AND ends IS NULL", today(), String(a.id));
    },
    // Tap an initial: the chore goes to the next parent.
    handOver(me, a) {
      needParent(me);
      const c = chore(a.chore), list = people("parent");
      if (!c || c.grp !== "parent") no("That chore isn't there anymore.");
      if (list.length < 2) no("Add another parent first.");
      const from = c.who[0], to = list[(list.findIndex(p => p.id === from) + 1) % list.length].id;
      if (a.from !== from) return; // it already changed hands
      run("UPDATE chores SET who = ? WHERE id = ?", JSON.stringify([to]), c.id);
      run("UPDATE OR IGNORE done SET person = ? WHERE chore = ? AND person = ? AND day = ?", to, c.id, from, today());
    },
    saveReward(me, a) {
      needParent(me);
      const v = [text(a.name, 60, "The reward's name"), iconKey(a.icon), text(a.note, 40), whole(a.cost, 1, 10000, "The price")];
      if (!a.id) { run("INSERT INTO rewards (name, icon, note, cost, id, created) VALUES (?, ?, ?, ?, ?, ?)", ...v, newId("r"), nextStamp("rewards")); return; }
      if (!one("SELECT id FROM rewards WHERE id = ?", String(a.id))) no("That reward isn't there anymore.");
      run("UPDATE rewards SET name = ?, icon = ?, note = ?, cost = ? WHERE id = ?", ...v, String(a.id));
    },
    removeReward(me, a) { needParent(me); run("DELETE FROM rewards WHERE id = ?", String(a.id)); },
    savePerson(me, a) {
      needParent(me);
      const old = a.id ? person(a.id) : null;
      if (a.id && !old) no("That person isn't here anymore.");
      const role = old ? old.role : a.role === "parent" ? "parent" : "kid", name = text(a.name, 24, "The name"), color = whole(a.color, 0, COLORS - 1, "Color");
      if (name.toLowerCase() === "admin") no("That name is taken.");
      const twin = one("SELECT id FROM people WHERE lower(name) = ?", name.toLowerCase());
      if (twin && (!old || twin.id !== old.id)) no("Someone already has that name.");
      if (!old) {
        const salt = randomBytes(16).toString("hex");
        run("INSERT INTO people (id, name, role, color, salt, pin, created) VALUES (?, ?, ?, ?, ?, ?, ?)", newId("p"), name, role, color, salt, pinHash(checkPin(a.pin, role), salt), nextStamp("people"));
        return;
      }
      run("UPDATE people SET name = ?, color = ? WHERE id = ?", name, color, old.id);
      if (a.pin) { setPin(old, a.pin, me.id === old.id ? me.hash : ""); run("DELETE FROM fails WHERE name IN (?, ?)", name.toLowerCase(), old.name.toLowerCase()); }
    },
    removePerson(me, a) {
      needParent(me);
      const p = person(a.id);
      if (!p) return;
      if (p.id === me.id) no("You can't remove yourself.");
      const heir = p.role === "parent" ? people("parent").find(x => x.id !== p.id) : null;
      for (const c of all("SELECT id, who FROM chores WHERE ends IS NULL")) {
        const who = JSON.parse(c.who);
        if (!who.includes(p.id)) continue;
        const left = heir ? [heir.id] : who.filter(x => x !== p.id);
        if (left.length) run("UPDATE chores SET who = ? WHERE id = ?", JSON.stringify(left), c.id);
        else run("UPDATE chores SET ends = ? WHERE id = ?", today(), c.id);
      }
      run("DELETE FROM done WHERE person = ?", p.id);
      run("DELETE FROM asks WHERE person = ?", p.id);
      run("DELETE FROM stubs WHERE person = ?", p.id);
      run("DELETE FROM cash WHERE person = ?", p.id);
      run("DELETE FROM sessions WHERE who = ?", p.id);
      run("DELETE FROM people WHERE id = ?", p.id);
    },
    changePin(me, a) {
      if (me.admin) no("The admin passcode is changed on Cloudflare. See the README.");
      const p = one("SELECT id, name, role, salt, pin FROM people WHERE id = ?", me.id);
      if (!same(pinHash(String(a.old ?? "").slice(0, 200), p.salt), p.pin)) no("Your current PIN isn't right.");
      setPin(p, a.pin, me.hash);
    },
    setting(me, a) {
      needParent(me);
      if (!Object.hasOwn(DEFAULTS, a.key)) no("There's no such setting.");
      run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", a.key, a.on ? "1" : "0");
    },
    // The sample chores and rewards from the mockups, for a family that's just starting.
    starter(me) {
      needParent(me);
      if (one("SELECT id FROM chores WHERE ends IS NULL")) no("You already have chores.");
      const kids = people("kid").map(p => p.id), par = people("parent").map(p => p.id);
      if (!kids.length && !par.length) no("Add your family first.");
      if (kids.length) for (const [name, icon, stars, pay, steps] of STARTER_KIDS) addChore({ grp: "kid", name, icon, stars, pay, steps, who: kids });
      if (par.length) STARTER_PARENTS.forEach(([name, icon, due, steps], i) => addChore({ grp: "parent", name, icon, due, steps, who: [par[i % par.length]] }));
      if (!one("SELECT id FROM rewards")) for (const [name, icon, note, cost] of STARTER_REWARDS) ops.saveReward(me, { name, icon, note, cost });
    }
  };
  function addChore({ grp, name, icon, stars = 0, due = "", who, days = "0123456", once = null, pay = 0, steps = "" }) {
    run("INSERT INTO chores (id, grp, name, icon, stars, due, who, days, once, pay, steps, starts, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      newId("c"), grp, name, icon, stars, due, JSON.stringify(who), days, once, pay, steps, today(), nextStamp("chores"));
  }
  function setPin(p, pin, keepHash) { // and log them out everywhere else
    const salt = randomBytes(16).toString("hex");
    run("UPDATE people SET salt = ?, pin = ? WHERE id = ?", salt, pinHash(checkPin(pin, p.role), salt), p.id);
    run("DELETE FROM sessions WHERE who = ? AND hash <> ?", p.id, keepHash);
  }

  if (!one("SELECT key FROM settings WHERE key = 'taxes_added'")) { // once, so a family that removes them all stays tax-free
    for (const [name, rate, why] of STARTER_TAXES) run("INSERT INTO taxes (id, name, rate, why, created) VALUES (?, ?, ?, ?, ?)", newId("t"), name, rate, why, nextStamp("taxes"));
    // sample chores added before steps existed get them too, unless someone wrote their own
    for (const [name, , , , steps] of STARTER_KIDS) run("UPDATE chores SET steps = ? WHERE grp = 'kid' AND name = ? AND steps = ''", steps, name);
    for (const [name, , , steps] of STARTER_PARENTS) run("UPDATE chores SET steps = ? WHERE grp = 'parent' AND name = ? AND steps = ''", steps, name);
    run("INSERT INTO settings (key, value) VALUES ('taxes_added', '1')");
  }

  /** Answers one request. Throws on a bug (the caller rolls back); refusals throw Oops, also rolled back. */
  function handle(body) {
    if (body.type === "login") return login(body);
    const me = session(body.token);
    if (!me) return { error: "login" };
    if (body.type === "sync") return { state: viewFor(me) };
    if (body.type === "logout") { run("DELETE FROM sessions WHERE hash = ?", me.hash); return { ok: true }; }
    if (body.type === "op") {
      const a = body.action && typeof body.action === "object" ? body.action : {};
      if (!Object.hasOwn(ops, a.op)) no("This page is out of date. Refresh it and try again.");
      ops[a.op](me, a);
      // counts saves, so a page never swaps newer news for older
      run("INSERT INTO settings (key, value) VALUES ('rev', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1");
      return { state: viewFor(session(body.token)), changed: true };
    }
    return { error: "bad request" };
  }
  return { handle, session, viewFor };
}
export { Oops };
