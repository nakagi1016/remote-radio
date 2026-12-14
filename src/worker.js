// リモート生放送卓のバックエンド（Cloudflare Workers）
// - /            … 卓のページ（public/ の静的ファイル）
// - /peerjs      … 接続用（シグナリング）サーバー。PeerJS互換。Durable Objectで動く
// - /peerjs/id   … PeerJSが使う一時IDの発行
// - /turn        … Cloudflare Realtime TURN の一時認証情報を発行
import { DurableObject } from "cloudflare:workers";

const STUN_ONLY = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export class Signal extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // 生存確認（HEARTBEAT）はDurable Objectを起こさずに自動で返す
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"HEARTBEAT"}', '{"type":"HEARTBEAT-ACK"}')
    );
  }

  async fetch(request) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id") || "";
    const token = url.searchParams.get("token") || "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return new Response("bad id", { status: 400 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // 同じIDがすでに接続中か（同じtokenなら本人の再接続とみなして古い方を閉じる）
    // 返事のない古い接続（相手のブラウザが落ちた等）は、15秒以上生存確認が来ていなければ外して譲る
    let taken = false;
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets(id)) {
      const a = ws.deserializeAttachment() || {};
      if (a.taken) continue;
      let last = a.at || 0;
      try { const t = this.ctx.getWebSocketAutoResponseTimestamp(ws); if (t) last = Math.max(last, t.getTime()); } catch (e) {}
      if (a.token === token) {
        try { ws.close(1000, "replaced"); } catch (e) {}
      } else if (now - last > 15000) {
        try { ws.close(1001, "stale"); } catch (e) {}
      } else taken = true;
    }

    this.ctx.acceptWebSocket(server, taken ? ["taken"] : [id]);
    server.serializeAttachment({ id, token, taken, at: now });
    if (taken) {
      server.send(JSON.stringify({ type: "ID-TAKEN", payload: { msg: "ID is taken" } }));
      server.close(1008, "ID is taken");
    } else {
      server.send(JSON.stringify({ type: "OPEN" }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    const me = ws.deserializeAttachment() || {};
    if (!m || !m.type || m.type === "HEARTBEAT" || !me.id || me.taken || !m.dst) return;

    const out = JSON.stringify({ type: m.type, src: me.id, dst: m.dst, payload: m.payload });
    const targets = this.ctx.getWebSockets(String(m.dst)).filter((t) => !(t.deserializeAttachment() || {}).taken);
    if (targets.length) {
      for (const t of targets) { try { t.send(out); } catch (e) {} }
    } else if (m.type === "OFFER") {
      // 相手がいない → すぐ「相手不在」を返す（出演者側は自動で再試行する）
      try { ws.send(JSON.stringify({ type: "EXPIRE", src: m.dst })); } catch (e) {}
    }
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch (e) {}
  }

  async webSocketError(ws) {
    try { ws.close(1011, "error"); } catch (e) {}
  }
}


// ---------- はがき（リスナー投稿） ----------
const DEFAULT_CONFIG = {
  title: "番組名",
  corners: [{ id: "free", name: "ふつうのおたより", desc: "番組の感想や近況、なんでも", open: true }],
};
const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS posts(
      id INTEGER PRIMARY KEY AUTOINCREMENT, corner TEXT, rn TEXT, body TEXT, area TEXT DEFAULT '', age TEXT DEFAULT '',
      created INTEGER, updated INTEGER, status TEXT DEFAULT 'new', ord REAL DEFAULT 0,
      by TEXT DEFAULT '', reading TEXT DEFAULT '', read_at INTEGER, ip TEXT)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS posts_upd ON posts(updated)`);
    // 表示用に運営が改行などを直した本文（元の本文はそのまま残す）
    try { this.sql.exec(`ALTER TABLE posts ADD COLUMN disp TEXT DEFAULT ''`); } catch (e) {}
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)`);
    this.hits = new Map();
  }
  kvGet(k) { const r = [...this.sql.exec("SELECT v FROM kv WHERE k=?", k)]; return r.length ? r[0].v : null; }
  kvSet(k, v) { this.sql.exec("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v); }
  config() { try { const c = JSON.parse(this.kvGet("config") || "null"); if (c && Array.isArray(c.corners)) return c; } catch (e) {} return DEFAULT_CONFIG; }

  // 合言葉（スタジオ）＝全部できる／出演者用の札＝投稿を見て状態を変えるだけ
  async role(request) {
    let key = request.headers.get("x-key") || "";
    try { key = decodeURIComponent(key); } catch (e) {}
    const hash = this.kvGet("adminHash");
    if (key && hash && (await sha256("rr:" + key)) === hash) return "admin";
    const cast = this.kvGet("castToken");
    const ct = request.headers.get("x-cast") || "";
    if (ct && cast && ct === cast) return "cast";
    return null;
  }

  async webSocketMessage(ws, msg) {
    const a = ws.deserializeAttachment() || {};
    if (a.role !== "tx" || typeof msg !== "string" || msg.length > 2000) return;
    if (!a.ok) {
      // 送信側は最初に {"auth":"合言葉"} を送る（URLに合言葉を載せないため）
      let m = null; try { m = JSON.parse(msg); } catch (e) {}
      const hash = this.kvGet("adminHash");
      if (m && m.auth && hash && (await sha256("rr:" + String(m.auth))) === hash) {
        a.ok = true; ws.serializeAttachment(a); ws.send('{"ok":true}');
      } else { try { ws.close(1008, "auth"); } catch (e) {} }
      return;
    }
    for (const r of this.ctx.getWebSockets("rx")) { try { r.send(msg); } catch (e) {} }
  }
  async webSocketClose(ws, code, reason) { try { ws.close(code, reason); } catch (e) {} }
  async webSocketError(ws) { try { ws.close(1011, "error"); } catch (e) {} }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\//, "");

    // 音量（波形）の中継：卓（送信）→ 会場画面（受信）。保存しない
    if (path === "level") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("level: websocket only", { status: 426 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const role = url.searchParams.get("role") === "tx" ? "tx" : "rx";
      this.ctx.acceptWebSocket(server, [role]);
      server.serializeAttachment({ role, ok: false });
      return new Response(null, { status: 101, webSocket: client });
    }

    const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
    const ok = (o) => json(o);
    const err = (m, st) => json({ error: m }, st);

    // 会場画面用（だれでも読める・書き込みはスタジオだけ）
    if (path === "venue") {
      const c = this.config();
      const v = JSON.parse(this.kvGet("venue") || "{}");
      const seg = JSON.parse(this.kvGet("seg") || "null");
      let letter = null;
      if (v.id && (v.phase === "name" || v.phase === "body")) {
        const r = [...this.sql.exec("SELECT id,corner,rn,area,age,body,disp FROM posts WHERE id=?", Number(v.id))][0];
        if (r) letter = { id: r.id, rn: r.rn, area: r.area || "", age: r.age || "", corner: (c.corners.find((x) => x.id === r.corner) || {}).name || "", body: v.phase === "body" ? (r.disp || r.body) : null };
      }
      const ranking = [...this.sql.exec("SELECT rn, COUNT(*) AS n FROM posts WHERE status='done' GROUP BY rn ORDER BY n DESC, MIN(read_at) ASC LIMIT 20")].map((x) => ({ rn: x.rn, count: x.n }));
      const total = [...this.sql.exec("SELECT COUNT(*) AS n FROM posts")][0].n;
      return new Response(JSON.stringify({
        title: c.title, phase: letter ? v.phase : (v.phase === "ranking" ? "ranking" : "none"), at: v.at || 0,
        letter, ranking, seg, total,
        corners: c.corners.filter((x) => x.open).map(({ name, desc }) => ({ name, desc })),
        formUrl: new URL("/post", request.url).toString(),
      }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } });
    }

    if (path === "public") {
      const c = this.config();
      return ok({ v: 3, title: c.title, corners: c.corners.filter((x) => x.open).map(({ id, name, desc }) => ({ id, name, desc })) });
    }

    if (path === "post" && request.method === "POST") {
      if (body.hp) return ok({ ok: true }); // ロボット対策のおとり欄
      const c = this.config();
      const corner = c.corners.find((x) => x.id === body.corner && x.open);
      const rn = clip(body.rn, 30).trim(), text = clip(body.body, 2000).trim();
      if (!corner) return err("このコーナーは今受け付けていません", 400);
      if (!rn || !text) return err("ラジオネームと本文を入れてください", 400);
      const ip = request.headers.get("CF-Connecting-IP") || "";
      const now = Date.now(), list = (this.hits.get(ip) || []).filter((t) => now - t < 600000);
      const rk = "rn:" + rn, rl = (this.hits.get(rk) || []).filter((t) => now - t < 600000);
      if (list.length >= 300 || rl.length >= 8) return err("送信が多すぎます。少し時間をおいてください", 429);
      list.push(now); this.hits.set(ip, list); rl.push(now); this.hits.set(rk, rl);
      this.sql.exec("INSERT INTO posts(corner,rn,body,area,age,created,updated,ip) VALUES(?,?,?,?,?,?,?,?)", corner.id, rn, text, clip(body.area, 20).trim(), clip(body.age, 10).trim(), now, now, (await sha256(ip)).slice(0, 12));
      return ok({ ok: true });
    }

    if (path === "admin/setup" && request.method === "POST") {
      if (this.kvGet("adminHash")) return err("already", 409);
      const key = clip(body.key, 100);
      if (key.length < 4) return err("合言葉は4文字以上にしてください", 400);
      this.kvSet("adminHash", await sha256("rr:" + key));
      return ok({ ok: true });
    }

    const role = await this.role(request);
    if (!role) return json({ error: "unauthorized", needSetup: !this.kvGet("adminHash") }, 401);

    if (path === "admin/check") return ok({ ok: true, role });

    if (path === "admin/cast" && role === "admin") {
      let t = this.kvGet("castToken");
      if (!t || body.renew) { t = crypto.randomUUID().replace(/-/g, ""); this.kvSet("castToken", t); }
      return ok({ token: t });
    }

    if (path === "admin/posts") {
      const since = Number(url.searchParams.get("since") || 0);
      const now = Date.now();
      const rows = [...this.sql.exec("SELECT id,corner,rn,body,disp,area,age,created,updated,status,ord,by,reading,read_at FROM posts WHERE updated>? ORDER BY id LIMIT 3000", since)];
      return ok({ now, posts: rows, config: this.config(), resetAt: Number(this.kvGet("resetAt") || 0) });
    }

    if (path === "admin/venue" && request.method === "POST" && role === "admin") {
      const phase = ["name", "body", "ranking", "none"].includes(body.phase) ? body.phase : "none";
      this.kvSet("venue", JSON.stringify({ phase, id: Number(body.id) || 0, at: Date.now() }));
      return ok({ ok: true });
    }
    if (path === "admin/reset" && request.method === "POST" && role === "admin") {
      if (body.confirm !== "RESET") return err("confirm", 400);
      this.sql.exec("DELETE FROM posts");
      this.kvSet("venue", JSON.stringify({ phase: "none", id: 0, at: Date.now() }));
      this.kvSet("resetAt", String(Date.now()));
      return ok({ ok: true });
    }
    if (path === "admin/seg" && request.method === "POST" && role === "admin") {
      this.kvSet("seg", JSON.stringify(body.seg ? { title: clip(body.seg.title, 60), kind: clip(body.seg.kind, 10) } : null));
      return ok({ ok: true });
    }

    if (path === "admin/config" && request.method === "POST" && role === "admin") {
      const corners = (Array.isArray(body.corners) ? body.corners : []).slice(0, 30).map((c) => ({
        id: clip(c.id, 40) || "c" + Math.random().toString(36).slice(2, 8), name: clip(c.name, 40) || "コーナー", desc: clip(c.desc, 200), open: !!c.open,
      }));
      this.kvSet("config", JSON.stringify({ title: clip(body.title, 60) || "番組名", corners: corners.length ? corners : DEFAULT_CONFIG.corners }));
      return ok({ ok: true, config: this.config() });
    }

    if (path === "admin/update" && request.method === "POST") {
      const id = Number(body.id); if (!id) return err("id", 400);
      const sets = [], args = [];
      if (["new", "pick", "adopt", "done", "ng"].includes(body.status)) { sets.push("status=?"); args.push(body.status); sets.push("by=?"); args.push(clip(body.by, 30)); }
      if (typeof body.ord === "number") { sets.push("ord=?"); args.push(body.ord); }
      if (typeof body.reading === "string") { sets.push("reading=?"); args.push(clip(body.reading, 30)); }
      if (typeof body.disp === "string" && role === "admin") { sets.push("disp=?"); args.push(clip(body.disp, 3000)); }
      if (body.status === "done") { sets.push("read_at=?"); args.push(Date.now()); }
      if (!sets.length) return err("nothing", 400);
      sets.push("updated=?"); args.push(Date.now());
      this.sql.exec(`UPDATE posts SET ${sets.join(",")} WHERE id=?`, ...args, id);
      return ok({ ok: true });
    }

    return err("not found", 404);
  }
}

async function turnCredentials(env) {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return { rr: 1, turn: false, iceServers: STUN_ONLY };
  try {
    const r = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 86400 }),
      }
    );
    if (!r.ok) return { rr: 1, turn: false, error: r.status, iceServers: STUN_ONLY };
    const d = await r.json();
    const list = Array.isArray(d.iceServers) ? d.iceServers : [d.iceServers];
    // ブラウザはポート53を使えないので外す
    const iceServers = list.filter(Boolean).map((s) => ({
      ...s,
      urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)),
    }));
    return { rr: 1, turn: true, iceServers };
  } catch (e) {
    return { rr: 1, turn: false, error: "fetch", iceServers: STUN_ONLY };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/peerjs/id") {
      return new Response(crypto.randomUUID(), { headers: { "cache-control": "no-store" } });
    }

    if (url.pathname === "/peerjs") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("signaling ok");
      const stub = env.SIGNAL.get(env.SIGNAL.idFromName("global"));
      return stub.fetch(request);
    }

    if (url.pathname === "/api/ver") return new Response("w3", { headers: { "cache-control": "no-store" } });
    if (url.pathname.startsWith("/api/")) {
      const stub = env.BOARD.get(env.BOARD.idFromName("main"));
      return stub.fetch(request);
    }

    if (url.pathname === "/turn") {
      // 他のサイトからTURNの無料枠を使われないよう、同じサイトからの呼び出しだけ受ける
      const site = request.headers.get("Sec-Fetch-Site");
      if (site && site !== "same-origin") return json({ error: "forbidden" }, 403);
      return json(await turnCredentials(env));
    }

    // 投稿フォーム専用の短いアドレス（FORM_HOSTS に書いたホスト）では、トップがそのまま投稿フォームになる
    const formHosts = String(env.FORM_HOSTS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    const h = url.hostname.toLowerCase();
    // 独自ドメイン（workers.dev 以外）で開いたときは、トップがそのまま投稿フォームになる
    const isCustom = !h.endsWith(".workers.dev") && h !== "localhost" && h !== "127.0.0.1";
    if ((isCustom || formHosts.includes(h)) && !url.search) {
      if (url.pathname === "/" ) return env.ASSETS.fetch(new Request(new URL("/post", url), request));
      if (url.pathname === "/studio") return env.ASSETS.fetch(new Request(new URL("/", url), request));
    }

    return env.ASSETS.fetch(request);
  },
};
