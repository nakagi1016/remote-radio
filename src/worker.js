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
    let taken = false;
    for (const ws of this.ctx.getWebSockets(id)) {
      const a = ws.deserializeAttachment() || {};
      if (a.token === token) {
        try { ws.close(1000, "replaced"); } catch (e) {}
      } else taken = true;
    }

    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id, token, taken });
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

    if (url.pathname === "/turn") {
      // 他のサイトからTURNの無料枠を使われないよう、同じサイトからの呼び出しだけ受ける
      const site = request.headers.get("Sec-Fetch-Site");
      if (site && site !== "same-origin") return json({ error: "forbidden" }, 403);
      return json(await turnCredentials(env));
    }

    return env.ASSETS.fetch(request);
  },
};
