# リモート生放送卓

大阪などの出演者がスマホでしゃべり、スタジオのPCでBGM・SE・エコー・カンペ・返し・録音を操作するための、ブラウザだけで使えるリモート生放送システムです。

## 仕組み

- 音声は出演者のスマホとスタジオのPCを**直接**つないで送ります（WebRTC）。サーバーを通らないので遅延が最小です。
- Cloudflareの仕事は次の3つだけです。どれも東京・大阪を含む世界中の拠点のうち、いちばん近い場所で動きます。
  - **ページの配信**（`public/`）
  - **接続用サーバー**（`/peerjs`）：つなぐ瞬間の相手探しだけを担当。Durable Objectで動く
  - **中継（TURN）**（`/turn`）：携帯回線などで直接つながらないときだけ、Cloudflare Realtime TURN が音声を中継
- 料金：普段の使い方なら無料枠に収まります。TURNは月1,000GBまで無料です。

## 初回セットアップ（1回だけ）

1. **GitHub**：このフォルダの中身を、リポジトリ `remote-radio` に入れる
2. **Cloudflare**：無料アカウントを作り、「Workers & Pages」→「作成」→「リポジトリをインポート」で `remote-radio` を選んでデプロイする。設定は `wrangler.jsonc` から自動で読まれます
3. **TURN**：Cloudflareのダッシュボードで「Realtime」→「TURN」→ キーを作成する。表示された「Turn Token ID」と「API Token」を、作ったWorkerの「設定」→「変数とシークレット」に次の名前で登録する（種類は「シークレット」）
   - `TURN_KEY_ID`
   - `TURN_KEY_API_TOKEN`
4. 発行されたURL（`https://remote-radio.〇〇.workers.dev`）を開いて「スタジオ卓を開く」を押す。上の状態表示が「自前サーバー・中継あり」になっていれば完了です

その後は、GitHubに変更を入れるたびに自動で更新されます。URLは変わりません。

## 手元で試す

```
npm install
npx wrangler dev
```
