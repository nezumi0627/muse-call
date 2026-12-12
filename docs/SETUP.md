# セットアップ

## 前提

- Python 3（音声サーバー本体は標準ライブラリのみ）
- sherpa-onnx + supertonic が入った別venv（worker用。`MUSE_CALL_WORKER_PYTHON` で指定）
- Node.js（トンネルホスト用）
- devtunnel CLI（ログイン済み）
- Muse Spaceの実行環境（`space/` をSpaceとして動かす場合）

## 1. モデルを用意する

モデルファイル自体はrepoに含めない（重いため）。取得方法:

- **STT**: sherpa-onnx の ReazonSpeech 日本語モデル
  `sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01`（int8、約154MB）。
  置き場所は `~/workspace/voice-call-models/`、または環境変数
  `NEZUBOT_VOICE_STT_MODEL` で指定（`server/voice_worker.py` 参照）。
- **TTS**: Supertonic 3。`supertonic` パッケージ経由でモデルを取得し、
  声は F1 を使う（`MUSE_CALL_TTS_VOICE`、デフォルト F1）。
  Supertonic 2は日本語非対応のため使えない。Supertonic 3の上流は
  アーカイブ済みで、今後の公式アップデートは期待しにくい。

## 2. 音声サーバーを起動する

```bash
cd server
./run.sh
# token.txt が無ければ自動生成される（mode 600、値は表示されない）
# 起動しない場合は MUSE_CALL_TOKEN / MUSE_CALL_TOKEN_FILE を確認
```

環境変数（`server/README.md` に一覧あり）:

| 変数 | 既定値 | 意味 |
|---|---|---|
| `MUSE_CALL_PORT` | 8787 | リッスンポート |
| `MUSE_CALL_HOST` | 127.0.0.1 | リッスンアドレス |
| `MUSE_CALL_TOKEN_FILE` | `server/token.txt` | Bearerトークン |
| `MUSE_CALL_WORKER` | `server/voice_worker.py` | workerスクリプト |
| `MUSE_CALL_WORKER_PYTHON` | `~/workspace/tts-fast-test/super_try/venv/bin/python` | worker用Python |
| `MUSE_CALL_NICE` | 10 | サーバー＋workerのnice値 |
| `MUSE_CALL_TTS_VOICE` | F1 | TTSの声 |
| `MUSE_CALL_TTS_STEPS` | 5（フロントは4を指定） | TTSのsteps |

トークンの確認・ローテーション:

```bash
python3 gen_token.py            # 再生成（値は表示しない）
python3 gen_token.py --show     # フロント設定へ貼る時だけ表示
```

systemdで回す場合は `server/muse-call-server.service` を
`/etc/systemd/system/` にコピーし、パスを自分の環境に合わせてから
`systemctl enable --now muse-call-server`。ただしVM入れ替えでは
`/etc` のunitは消える（正本はrepo内のファイル）。

## 3. 公開する（dev tunnel）

Spaceフロントはlocalhostに届かないため、音声サーバーをdev tunnelで公開する。

```bash
# 1回だけ: トンネル作成（初回は devtunnel CLI のログインが必要）
devtunnel create <tunnel-name> --allow-anonymous-access
devtunnel port create <tunnel-name> -p 8787

# ホスト起動（server/tunnel-host.js がCLIからhostトークンを取得する）
MUSE_CALL_TUNNEL=<tunnel-name> node server/tunnel-host.js
```

公開URLは `https://<tunnel-host>-8787.<region>.devtunnels.ms/` の形になる。
トンネルを作り直すとサブドメインが変わるので、Space側の設定も更新すること。

注意: このVMでは egress がHTTP CONNECTプロキシ経由のため、トンネルホストは
mitmのヘッダ修正レイヤ（127.0.0.1:8080）経由で動かす必要がある場合がある。
詳細は `server/tunnel-host.js` のコメントと `docs/TROUBLESHOOTING.md`。

## 4. Space側を設定する

1. `space/` をMuse Spaceとして動かす（`space.json` のslugは `muse-call`）。
   **公開しないこと。** 公開コピーでは `ctx.inference` が使えず、頭脳が動かない。
2. Spaceの `setVoiceConfig` アクションで、公開URL（baseUrl）と
   `gen_token.py --show` で表示したトークンを設定する。
3. Spaceを開き直し、発信ボタンを押してマイク許可を出す。
   `getVoiceConfig` が `configured: true` を返せば通話可能。

## 5. 動作確認

```bash
cd server
python3 test_client.py    # サーバー起動中に実行、JSONで実測値を出す
```

確認項目: 不良トークン拒否 / auth→ready / ping RTT / 実音声2発話の
VAD区切り＋文字起こし / 150msの短音破棄 / TTS 2文ストリーミング /
interrupt。
