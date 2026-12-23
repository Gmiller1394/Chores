// Chore Champs: all the rules (logins, permissions, chores, stars, rewards).
//
// Everything is decided here, never in the page: the page only draws what viewFor() returns and sends ops.
// makeServer() gets a SQLite handle shaped like a Durable Object's (sql.exec(query, ...values).toArray()).
// index.js runs each request in one transaction, so an op that throws saves nothing.

import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

export const VERSION = "2026-12-22-first"; // must match VERSION in index.html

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
const iconKey = (v) => (/^[a-z]{1,12}$/.test(String(v)) ? String(v) : "star");

const STARTER_KIDS = [["Make your bed", "bed", 2, ""], ["Clear your dishes", "plate", 2, ""], ["Feed the pet", "bowl", 3, ""],
  ["Water the plants", "plant", 3, ""], ["Tidy your room", "trash", 5, ""]];
const STARTER_PARENTS = [["Pack lunches", "lunch", "By 7:30 AM"], ["Take out trash", "trash", "By 8 AM"], ["Buy groceries", "cart", "After work"],
  ["Cook dinner", "pot", "By 6 PM"], ["Fold laundry", "shirt", "Tonight"]];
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
    `settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`
  ]) run(`CREATE TABLE IF NOT EXISTS ${t}`);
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
    const row = (c, who) => {
      const d = doneBy.get(`${c.id}|${who}|${t}`);
      return { id: c.id, name: c.name, icon: c.icon, stars: c.stars, due: c.due, status: d ? d.status : "todo" };
    };
    const summary = (p, grp) => {
      const mine = week.filter(d => d.person === p.id), list = chores.filter(c => c.grp === grp);
      return days.map(day => {
        const n = mine.filter(d => d.day === day).length;
        return { day, done: n, total: Math.max(n, list.filter(c => due(c, p.id, day)).length) };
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
        asks: own ? all("SELECT id, name, icon, cost, status, at FROM asks WHERE person = ? ORDER BY at DESC LIMIT 5", p.id) : []
      };
    });
    const view = {
      version: VERSION, rev: Number((one("SELECT value FROM settings WHERE key = 'rev'") || {}).value || 0), tz, today: t, week: days, me: { id: me.id, name: me.name, role: me.role, color: me.color, admin: me.admin },
      settings: { approve: setting("approve"), kidsSeeParents: setting("kidsSeeParents") },
      kids, rewards: all("SELECT id, name, icon, note, cost FROM rewards ORDER BY cost, created"), parents: null
    };
    if (parent || view.settings.kidsSeeParents) {
      const list = people("parent").map(({ id, name, color }) => ({ id, name, color }));
      view.parents = { people: list, today: list.flatMap(p => chores.filter(c => c.grp === "parent" && due(c, p.id, t)).map(c => ({ ...row(c, p.id), who: p.id, at: c.created })))
        .sort((a, b) => a.at - b.at) };
    }
    if (parent) {
      view.waiting = {
        chores: all("SELECT d.id, d.person, d.day, d.stars, c.name, c.icon FROM done d JOIN chores c ON c.id = d.chore WHERE d.status = 'waiting' ORDER BY d.at"),
        asks: all("SELECT id, person, name, icon, cost FROM asks WHERE status = 'asked' ORDER BY at")
      };
      view.chores = chores.filter(c => !c.ends).map(({ id, grp, name, icon, stars, due, who, days, once }) => ({ id, grp, name, icon, stars, due, who, days, once }));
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
        run("INSERT INTO done (id, chore, person, day, stars, status, ok_by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          newId("d"), c.id, p.id, t, c.stars, auto ? "ok" : "waiting", auto ? (me.role === "parent" ? me.id : "auto") : "", now());
        if (auto) pay(p.id, c.stars);
        return;
      }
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
      const once = a.once ? String(a.once) : null;
      if (once && (!/^\d{4}-\d\d-\d\d$/.test(once) || isNaN(Date.parse(once)))) no("Pick a day for this chore.");
      const days = once ? "" : [...new Set(String(a.days ?? "").replace(/[^0-6]/g, ""))].sort().join("");
      if (!once && !days) no("Pick at least one day.");
      if (old) run("UPDATE chores SET name = ?, icon = ?, stars = ?, due = ?, who = ?, days = ?, once = ? WHERE id = ?", name, iconKey(a.icon), stars, due, JSON.stringify(who), days, once, old.id);
      else addChore(grp, name, iconKey(a.icon), stars, due, who, days, once);
    },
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
      if (kids.length) for (const [name, icon, stars, due] of STARTER_KIDS) addChore("kid", name, icon, stars, due, kids, "0123456", null);
      if (par.length) STARTER_PARENTS.forEach(([name, icon, due], i) => addChore("parent", name, icon, 0, due, [par[i % par.length]], "0123456", null));
      if (!one("SELECT id FROM rewards")) for (const [name, icon, note, cost] of STARTER_REWARDS) ops.saveReward(me, { name, icon, note, cost });
    }
  };
  function addChore(grp, name, icon, stars, due, who, days, once) {
    run("INSERT INTO chores (id, grp, name, icon, stars, due, who, days, once, starts, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      newId("c"), grp, name, icon, stars, due, JSON.stringify(who), days, once, today(), nextStamp("chores"));
  }
  function setPin(p, pin, keepHash) { // and log them out everywhere else
    const salt = randomBytes(16).toString("hex");
    run("UPDATE people SET salt = ?, pin = ? WHERE id = ?", salt, pinHash(checkPin(pin, p.role), salt), p.id);
    run("DELETE FROM sessions WHERE who = ? AND hash <> ?", p.id, keepHash);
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
