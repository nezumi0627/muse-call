# トラブルシューティング

## 音声サーバーに繋がらない

1. ローカルで確認する:
   ```bash
   curl -s http://127.0.0.1:8787/healthz
   # {"ok":true,"ready":true,"worker":"warm"} が返ればサーバーは生きている
   ```
2. `ready: false` / `worker: "cold"` の場合: 認証付きhealthzでウォームアップを
   キックし、readyになるまで待つ（初回モデルロードは数秒〜3分）。
   ```bash
   curl -s -H "Authorization: Bearer $(cat server/token.txt)" http://127.0.0.1:8787/healthz
   ```
3. `worker: "down"` の場合: サーバーを再起動する（`server/run.sh`）。
   workerの再起動はサーバーが自動で行う。

## VM入れ替え後に全部死んだ

VM入れ替えでは全プロセス（音声サーバー・mitm・トンネルホスト）が消える。
systemdのunitも `/etc` ごと消えるため、watchdogによる復旧が永続化の仕組み。

手動復旧:

```bash
bash server/ensure-call-stack.sh
curl -s https://<tunnel-host>-8787.<region>.devtunnels.ms/healthz
```

自動復旧の構成（本番環境で使っているもの。repoにはスクリプト本体は含めない）:

- **hook（60秒間隔）**: ローカルhealthz（ready含む）・mitm・tunnel-host生存を
  チェックし、落ちていたら `ensure-call-stack.sh` を実行して公開URL healthz
  の ready:true まで確認する。worker未warm単独は3回連続（約3分）で初めて
  動く（通常のwarmupで誤発火しない）。同じ障害の通知は1回だけ。
- **cron（毎時）**: hookが死んだ場合のバックストップ。正常なら無言。
- **cron（毎朝8:53ごろ）**: ホストトークン（約24時間期限）の更新専用。
- 検証例: 3プロセス全kill → 約70秒で公開URL healthz が ready:true に自動復旧。

## トンネルが切れた・公開URLが死んだ

ホストトークンの有効期限は **発行から約24時間**。期限が切れるとホスト接続が
落ちて公開URLが死ぬ。

```bash
pkill -f tunnel-host.js   # 古いホストを止める
bash server/ensure-call-stack.sh
curl -s https://<tunnel-host>-8787.<region>.devtunnels.ms/healthz
```

トンネル自体の期限（作成から約30日）が切れた場合は、トンネルを作り直し、
Space側の `setVoiceConfig` に新しい公開URLを設定し直すこと
（サブドメインが変わるため）。

## devtunnelのログインが切れた

`devtunnel user show` が Not logged in の場合、自動復旧はできない。
デバイスコードによる再ログインが必要:

```bash
devtunnel user login -g -d
# 表示されたコードを https://github.com/login/device で承認（期限約15分）
```

承認後、上記の復旧手順でホストを再起動する。

## 通話が始まらない（音声サーバー未接続と出る）

Spaceの `getVoiceConfig` が `configured: false` を返している。
`setVoiceConfig` に公開URLとトークンを設定し直す。トークンは
`server/gen_token.py --show` で表示したものと一致していること。
トークンを再生成した場合はサーバー再起動が必要。

## 声が出ない・途中で止まる

- 診断シートで `TTS初音` のmsとエラー表示を確認する。
- 高負荷時（VMのload avgが高い時）はTTS合成に数秒〜数十秒かかることがある
  （外れ値の実測あり）。`MUSE_CALL_NICE` を下げる（例: 5）か、負荷の低い
  時間帯に試す。
- 長い返答で往復が極端に遅い場合、1MB近いWAVのダウンロードがトンネル中継で
  停滞している可能性がある。チャンクは最大約45字に保たれているが、
  それでも遅い場合は返答を短くする。

## 文字起こしがおかしい・途中で切れる

- VADの無音待ちは400ms。trailing silence 200/400/600ms での文字起こしは
  同一になることが確認済みで、200msでも切れは出ていない。
- 長い発話は文中ポーズで複数セグメントに分割される（仕様）。
