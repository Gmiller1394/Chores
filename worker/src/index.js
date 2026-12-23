// Chore Champs: Cloudflare server.
//
// The rules live in server.js. This file runs them inside one Durable Object ("main") that holds the family's
// data in its own SQLite database. It handles one request at a time and saves each one all or nothing. Every open
// page also keeps a live connection (WebSocket), so a checked-off chore shows up on everyone's screen right away.
//
// The one secret lives in Cloudflare, never in this repo:  npx wrangler secret put ADMIN_PASSCODE

import { DurableObject } from "cloudflare:workers";
import { makeServer, Oops, VERSION } from "./server.js";

const PER_MIN = 240, LOGINS_PER_MIN = 15; // requests a minute from one address
const MAX_BODY = 20000;

// ---------- The front door ----------
export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const local = /^(localhost|127\.0\.0\.1)$/.test(new URL(request.url).hostname); // npx wrangler dev on your PC
    if (!local && !originOk(origin, env)) return new Response("This server only answers the Chore Champs site.", { status: 403 });
    if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }), origin);
    const res = await env.HOME.get(env.HOME.idFromName("main")).fetch(request);
    return res.webSocket ? res : withCors(res, origin);
  }
};
function originOk(origin, env) {
  if (!origin) return true; // not a browser (a browser always sends its site's address); it still has to log in
  return String(env.ALLOWED_ORIGINS || "").toLowerCase().split(",").map(s => s.trim().replace(/\/$/, "")).includes(origin.toLowerCase());
}
function withCors(res, origin) {
  const h = new Headers(res.headers);
  h.set("Access-Control-Allow-Origin", origin || "*");
  h.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  h.set("Access-Control-Allow-Headers", "Content-Type");
  h.set("Vary", "Origin");
  return new Response(res.body, { status: res.status, headers: h });
}
const json = (obj) => new Response(JSON.stringify(obj), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const send = (ws, obj) => { try { ws.send(JSON.stringify(obj)); } catch (e) { /* it's closing */ } };

// ---------- The family's one Durable Object ----------
export class Home extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rates = new Map();
    this.code = makeServer({ sql: ctx.storage.sql, tz: env.TIMEZONE || "America/New_York", adminPasscode: env.ADMIN_PASSCODE || "" });
    // A page's "ping" is answered without waking this object up (keeps connections alive for free).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  limited(key, max) {
    const now = Date.now(), r = this.rates.get(key);
    if (!r || now - r.start > 60000) { if (this.rates.size > 2000) this.rates.clear(); this.rates.set(key, { start: now, n: 1 }); return false; }
    return ++r.n > max;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (request.method !== "POST") return json({ error: "login", version: VERSION });
    const ip = request.headers.get("CF-Connecting-IP") || "?";
    if (this.limited("ip:" + ip, PER_MIN)) return json({ error: "no", message: "Slow down a little and try again in a minute." });
    const raw = await request.text();
    let body = null;
    try { if (raw.length <= MAX_BODY) body = JSON.parse(raw); } catch (e) { /* answered below */ }
    if (!body || typeof body !== "object") return json({ error: "bad request" });
    if (body.type === "login" && this.limited("login:" + ip, LOGINS_PER_MIN)) return json({ error: "no", message: "Too many tries. Wait a minute and try again." });
    let out;
    try { out = this.ctx.storage.transactionSync(() => this.code.handle(body)); }
    catch (e) {
      if (e instanceof Oops) return json({ error: "no", message: e.message });
      console.error(e);
      return json({ error: "no", message: "Something went wrong on the server. Nothing was saved." });
    }
    if (out.changed) { delete out.changed; this.tellOthers(); }
    return json(out);
  }

  // ---------- Live connections ----------
  webSocketMessage(ws, msg) {
    let m;
    try { m = JSON.parse(String(msg).slice(0, 1000)); } catch (e) { return; }
    if (!m || m.t !== "auth") return;
    if (!this.code.session(m.token)) { send(ws, { t: "login" }); ws.close(1000, "login"); return; }
    ws.serializeAttachment({ token: String(m.token) });
    this.pushTo(ws, m.token);
  }
  webSocketClose(ws) { try { ws.close(1000, "bye"); } catch (e) { /* already closed */ } }
  tellOthers() {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.token) this.pushTo(ws, a.token);
    }
  }
  pushTo(ws, token) {
    const me = this.code.session(token);
    if (!me) { send(ws, { t: "login" }); try { ws.close(1000, "login"); } catch (e) { /* already closed */ } return; }
    send(ws, { t: "state", state: this.code.viewFor(me) });
  }
}
